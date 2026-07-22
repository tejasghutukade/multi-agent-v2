import type { AgentId, ProjectId, RunId, TaskId } from "@contracts/ids";
import { parseRunId } from "@contracts/ids";
import type { ArtifactType } from "@contracts/artifacts";
import type { TaskManager } from "@contracts/ports/task-manager";
import type { AuditLogger } from "@contracts/ports/audit-logger";
import type { Clock } from "@contracts/ports/clock";
import type { IdGenerator } from "@contracts/ports/id-generator";
import type { SystemEvent } from "@contracts/events";
import { EventType } from "@contracts/events";
import type { ArtifactReuseDecider, ExpectedArtifact } from "./artifact-reuse-decider";
import { transitionTask } from "../domain/task-state-machine";

/**
 * §18 retry budget for a single task (M5-6, blueprint §24). The orchestrator
 * stops retrying a lost/orphaned task once it has consumed `maxRetries`
 * automatic retries and instead fails it, so a crashed run cannot loop forever.
 */
export interface RetryBudget {
  /** Maximum number of automatic retries before the task is failed. */
  maxRetries: number;
}

/** Per-task retry outcome reported back to the orchestrator (M5-4 step 9). */
export interface TaskRetryResult {
  taskId: TaskId;
  /** True when the task was re-queued for a fresh run (within budget). */
  retried: boolean;
  /** True when the budget was exhausted and the task was marked failed. */
  exhausted: boolean;
  /** True when the task was not orphaned (nothing to retry); not an error. */
  skipped: boolean;
  /** Artifact types reused from the prior run via M4-2 idempotent reuse. */
  reusedArtifactTypes: ArtifactType[];
  /** Artifact types that must be regenerated (missing/invalid in the prior run). */
  missingArtifactTypes: ArtifactType[];
  /** New run id minted for the retried task (when retried). */
  newRunId?: RunId;
  attempt?: number;
}

export interface RetryReport {
  projectId: ProjectId;
  scheduled: TaskRetryResult[];
  exhausted: TaskRetryResult[];
  skipped: TaskRetryResult[];
}

export interface RetryOrphanedOptions {
  /** §18 retry budget; defaults to {@link DEFAULT_RETRY_BUDGET}. */
  budget?: RetryBudget;
  /**
   * The set of artifact types a fresh run of each task is expected to (re)produce.
   * M4-2 reuse decides which of these can be reused from the prior run instead of
   * regenerating. When omitted, no reuse is attempted and every artifact is
   * regenerated. Keyed by task id; tasks absent from the map reuse nothing.
   */
  expectedArtifacts?: Map<TaskId, ExpectedArtifact[]>;
  /** Agent the retried run should be (re)assigned to, if known. Optional. */
  assignTo?: AgentId | null;
}

/** Default §18 retry budget when none is supplied. */
export const DEFAULT_RETRY_BUDGET: RetryBudget = { maxRetries: 3 };

/**
 * M5-6 — task retry after lost runs (blueprint §24, task lifecycle `orphaned` §7.2).
 *
 * When a run is lost (the agent died without settling, or M5-4 marked it
 * `lost`/`orphaned`), the orchestrator retries the owning task as a NEW run
 * rather than reporting it failed. Before re-running the producing step the
 * service consults M4-2 (idempotent reuse): any valid existing artifact (its
 * manifest record carries a content hash AND its file is still on disk) is
 * reused instead of regenerated. M4-4 partial-artifact preservation is honored
 * implicitly — retry never deletes prior partial outputs; the new attempt
 * coexists with them until a valid result supersedes them. The §18 retry budget
 * caps the number of automatic retries; once exhausted the task is failed.
 * Every transition emits a structured retry event (§22 observability).
 */
export class TaskRetryService {
  constructor(
    private readonly tasks: TaskManager,
    private readonly reuse: ArtifactReuseDecider,
    private readonly audit: AuditLogger,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  /**
   * Scan the project for `orphaned` tasks (M5-4 lost-run outcome) and retry
   * each within its §18 budget, reusing valid prior artifacts via M4-2 and
   * preserving partial outputs (M4-4). Returns a per-task report.
   */
  async retryOrphanedTasks(
    projectId: ProjectId,
    options: RetryOrphanedOptions = {},
  ): Promise<RetryReport> {
    const budget = options.budget ?? DEFAULT_RETRY_BUDGET;
    const expected = options.expectedArtifacts ?? new Map();
    const all = await this.tasks.list(projectId);
    const report: RetryReport = {
      projectId,
      scheduled: [],
      exhausted: [],
      skipped: [],
    };
    for (const task of all) {
      if (task.status !== "orphaned") {
        report.skipped.push({
          taskId: task.taskId,
          retried: false,
          exhausted: false,
          skipped: true,
          reusedArtifactTypes: [],
          missingArtifactTypes: [],
        });
        continue;
      }
      const result = await this.retryOne(
        task.taskId,
        budget,
        expected.get(task.taskId) ?? [],
        options.assignTo,
      );
      (result.exhausted
        ? report.exhausted
        : result.retried
          ? report.scheduled
          : report.skipped
      ).push(result);
    }
    return report;
  }

  /**
   * Retry a single task as a new run. Returns the outcome without throwing on
   * budget exhaustion (that is a normal terminal state, not an error).
   */
  async retryOne(
    taskId: TaskId,
    budget: RetryBudget = DEFAULT_RETRY_BUDGET,
    expected: ExpectedArtifact[] = [],
    assignTo: AgentId | null = null,
  ): Promise<TaskRetryResult> {
    const task = await this.tasks.get(taskId);
    if (!task || task.status !== "orphaned") {
      return {
        taskId,
        retried: false,
        exhausted: false,
        skipped: true,
        reusedArtifactTypes: [],
        missingArtifactTypes: [],
      };
    }

    const priorAttempts = task.retryCount ?? 0;

    // §18 budget enforcement: once the limit is reached, fail instead of retry.
    if (priorAttempts >= budget.maxRetries) {
      await this.failExhausted(task, priorAttempts);
      return {
        taskId,
        retried: false,
        exhausted: true,
        skipped: false,
        reusedArtifactTypes: [],
        missingArtifactTypes: [],
        attempt: priorAttempts,
      };
    }

    // M4-2 idempotent reuse: decide which expected artifacts are still valid on
    // disk (hash + file present) and can be reused instead of regenerated. This
    // reads only the manifest and never deletes prior partial outputs (M4-4).
    const plan = await this.reuse.planReuse(taskId, expected);
    const reusedArtifactTypes = plan.reusable.map((r) => r.record.type);
    const missingArtifactTypes = plan.missing.map((m) => m.type);

    // Mint a fresh run id for the retry. The orchestrator assigns the run when
    // it spawns the replacement agent; we record the intended run id so the new
    // attempt is traceable and distinct from the lost one.
    const newRunId = parseRunId(this.ids.generate("run"));

    // M5-6 transition: orphaned -> queued (a new run will be assigned). The
    // state-machine guard rejects any illegal transition, so an already-final
    // task can never be re-queued here.
    const now = this.clock.now();
    const nextStatus = transitionTask(task.status, "queued");
    await this.tasks.save({
      ...task,
      status: nextStatus,
      assignedAgentId: assignTo,
      retryCount: priorAttempts + 1,
      updatedAt: now,
    });

    // M4-4 confirmation: partial outputs from the lost run are preserved and the
    // new attempt coexists with them until a valid result supersedes them.
    this.record(task.projectId, taskId, EventType.TaskRetryPartialPreserved, {
      runId: newRunId,
      preserved: true,
    });

    // M4-2 reuse event: which artifacts were reused vs must be regenerated.
    if (reusedArtifactTypes.length > 0) {
      this.record(task.projectId, taskId, EventType.TaskRetryReused, {
        runId: newRunId,
        reusedArtifactTypes,
        missingArtifactTypes,
      });
    }

    // M5-6 scheduling event: the task is re-queued as a new run.
    this.record(task.projectId, taskId, EventType.TaskRetryScheduled, {
      runId: newRunId,
      attempt: priorAttempts + 1,
      maxRetries: budget.maxRetries,
      reusedArtifactTypes,
      missingArtifactTypes,
      assignedAgentId: assignTo,
    });

    return {
      taskId,
      retried: true,
      exhausted: false,
      skipped: false,
      reusedArtifactTypes,
      missingArtifactTypes,
      newRunId,
      attempt: priorAttempts + 1,
    };
  }

  /** Mark a budget-exhausted task failed (§18) and emit a structured event. */
  private async failExhausted(
    task: { taskId: TaskId; projectId: ProjectId; retryCount?: number },
    attempts: number,
  ): Promise<void> {
    const now = this.clock.now();
    const current = await this.tasks.get(task.taskId);
    if (!current) return;
    await this.tasks.save({
      ...current,
      status: "failed",
      retryCount: attempts,
      updatedAt: now,
    });
    this.record(task.projectId, task.taskId, EventType.TaskRetryExhausted, {
      attempts,
      reason: "retry_budget_exhausted",
    });
  }

  private record(
    projectId: ProjectId,
    taskId: TaskId,
    type: string,
    payload: Record<string, unknown>,
  ): void {
    const event: SystemEvent = {
      eventId: this.ids.generate("evt"),
      sequence: 0,
      projectId,
      taskId,
      type,
      payload,
      occurredAt: this.clock.now(),
    };
    void this.audit.record(event);
  }
}
