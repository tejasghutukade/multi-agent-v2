import { randomUUID } from "node:crypto";

import {
  parseRunId,
  parseTaskId,
  type AgentId,
  type ProjectId,
  type RunId,
  type TaskId,
} from "@contracts/ids";
import type { Clock } from "@contracts/ports/clock";
import type { TaskManager } from "@contracts/ports/task-manager";
import {
  ConflictingRunResultError,
  type RunResultRepository,
} from "@contracts/ports/run-result-repository";
import { RUN_OUTCOMES, type RunOutcome, type RunResult } from "@contracts/runs";
import type { TaskRecord } from "@contracts/tasks";
import { buildInitialTaskRecord } from "@broker-core/infrastructure/task/materialize-initial-task";

export type ActiveRun = { taskId: TaskId; runId: RunId };

export type PublishRunResultInput = {
  outcome: string;
  summary: string;
  artifactIds?: string[];
  warnings?: string[];
  nextActions?: string[];
  data?: Record<string, unknown>;
};

export type TaskStatusQuery = {
  taskId?: string;
  runId?: string;
  agentId?: string;
};

export type TaskStatusView = {
  task: TaskRecord | null;
  result: RunResult | null;
  results: RunResult[];
  active: ActiveRun | null;
};

export class PrototypeTaskService {
  private readonly activeByAgent = new Map<string, ActiveRun>();

  constructor(
    private readonly tasks: TaskManager,
    private readonly runResults: RunResultRepository,
    private readonly projectId: ProjectId,
    private readonly clock: Clock,
  ) {}

  async materialize(
    agentId: AgentId,
    title: string,
    description: string,
  ): Promise<ActiveRun> {
    const now = this.clock.now();
    const taskId = parseTaskId(`task-${randomUUID().slice(0, 8)}`);
    const runId = parseRunId(`run-${randomUUID().slice(0, 8)}`);
    const record = buildInitialTaskRecord({
      taskId,
      projectId: this.projectId,
      agentId,
      initialTask: { title, description },
      idempotencyKey: `idem-${randomUUID().slice(0, 8)}`,
      now,
    });
    await this.tasks.save(record);
    const active: ActiveRun = { taskId, runId };
    this.activeByAgent.set(String(agentId), active);
    return active;
  }

  getActive(agentId: AgentId): ActiveRun | undefined {
    return this.activeByAgent.get(String(agentId));
  }

  clearActive(agentId: AgentId): void {
    this.activeByAgent.delete(String(agentId));
  }

  async publish(agentId: AgentId, input: PublishRunResultInput): Promise<RunResult> {
    const active = this.activeByAgent.get(String(agentId));
    if (!active) {
      throw new Error("no active run for agent; spawn a task first");
    }
    const summary = input.summary?.trim() ?? "";
    if (!summary) {
      throw new Error("publish_run_result requires a non-empty summary");
    }
    if (!RUN_OUTCOMES.has(input.outcome as RunOutcome)) {
      throw new Error(
        `invalid outcome "${input.outcome}"; expected one of ${[...RUN_OUTCOMES].join(", ")}`,
      );
    }
    const existing = await this.runResults.getByRunId(active.runId);
    if (existing) {
      if (
        existing.outcome === input.outcome &&
        existing.summary === summary &&
        JSON.stringify(existing.artifactIds) === JSON.stringify(input.artifactIds ?? []) &&
        JSON.stringify(existing.warnings) === JSON.stringify(input.warnings ?? []) &&
        JSON.stringify(existing.nextActions) === JSON.stringify(input.nextActions ?? []) &&
        JSON.stringify(existing.data ?? null) === JSON.stringify(input.data ?? null)
      ) {
        return existing;
      }
      throw new ConflictingRunResultError(
        String(active.runId),
        "a different result was already published for this run",
      );
    }
    const result: RunResult = {
      runId: active.runId,
      taskId: active.taskId,
      agentId,
      outcome: input.outcome as RunOutcome,
      summary,
      artifactIds: input.artifactIds ?? [],
      warnings: input.warnings ?? [],
      nextActions: input.nextActions ?? [],
      ...(input.data ? { data: input.data } : {}),
      completedAt: this.clock.now(),
    };
    await this.runResults.save(result);
    return result;
  }

  async status(query: TaskStatusQuery): Promise<TaskStatusView> {
    if (query.runId) {
      const runId = parseRunId(query.runId);
      const result = await this.runResults.getByRunId(runId);
      const task = result ? await this.tasks.get(result.taskId) : null;
      return {
        task,
        result,
        results: result ? [result] : [],
        active: this.findActiveByRunId(runId),
      };
    }

    if (query.taskId) {
      const taskId = parseTaskId(query.taskId);
      const task = await this.tasks.get(taskId);
      const results = await this.runResults.listByTaskId(taskId);
      const result = results.length > 0 ? results[results.length - 1]! : null;
      return {
        task,
        result,
        results,
        active: this.findActiveByTaskId(taskId),
      };
    }

    if (query.agentId) {
      const agentId = String(query.agentId);
      const active = this.activeByAgent.get(agentId) ?? null;
      if (!active) {
        return { task: null, result: null, results: [], active: null };
      }
      const task = await this.tasks.get(active.taskId);
      const results = await this.runResults.listByTaskId(active.taskId);
      const result = results.length > 0 ? results[results.length - 1]! : null;
      return { task, result, results, active };
    }

    throw new Error("get_task_status requires taskId, runId, or agentId");
  }

  private findActiveByTaskId(taskId: TaskId): ActiveRun | null {
    for (const active of this.activeByAgent.values()) {
      if (active.taskId === taskId) return active;
    }
    return null;
  }

  private findActiveByRunId(runId: RunId): ActiveRun | null {
    for (const active of this.activeByAgent.values()) {
      if (active.runId === runId) return active;
    }
    return null;
  }
}

export function deriveTaskTitle(messageText: string): string {
  const trimmed = messageText.trim().replace(/\s+/g, " ");
  if (!trimmed) return "task";
  return trimmed.length > 80 ? `${trimmed.slice(0, 77)}...` : trimmed;
}

export function formatTaskDeliveryText(taskId: TaskId, messageText: string): string {
  return (
    `Task ${String(taskId)}: ${messageText}\n` +
    `When finished, call proto_publish_result with outcome and summary.`
  );
}
