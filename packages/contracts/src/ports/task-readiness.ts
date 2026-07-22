import type { ArtifactRecord } from "../artifacts";
import type { DependencyViolation } from "../dependency-graph";
import type { RunResult } from "../runs";
import type { TaskId } from "../ids";
import type { TaskRecord } from "../tasks";

/**
 * M7-4 (WB-0049) task-readiness evaluator contract.
 *
 * This port is an INJECTABLE, PURE readiness evaluator — NOT a scheduler engine.
 * It answers a single question over an in-memory graph snapshot: which tasks are
 * safe to run right now, and (when not) *why not*? It performs no execution,
 * persistence, status mutation, agent spawning, event subscription, retry
 * ownership, or scheduling loop. Blue­print §M7 is explicit: "Add contracts only
 * ... scheduler interface. Do not implement a full scheduler until interactive
 * orchestration is reliable." This module is the contract half of that boundary.
 *
 * A downstream orchestrator/scheduler (deferred) may inject this port and call
 * {@link TaskReadinessEvaluator.selectRunnableTasks} to obtain the candidate set,
 * then own all of the execution concerns this evaluator deliberately omits.
 */

/**
 * The immutable, in-memory projection the evaluator consumes. It is intentionally
 * richer than `TaskRecord[]` because artifact readiness depends on the *actual*
 * results and artifacts produced upstream (M7-2/M6R-4), not just declared
 * intents. All three slices are treated as a consistent point-in-time snapshot;
 * the evaluator never reads from a store or mutates any input.
 */
export interface TaskGraphSnapshot {
  /** The tasks whose readiness is being evaluated, keyed/lookup by `taskId`. */
  tasks: readonly TaskRecord[];
  /**
   * The run results known to the snapshot, keyed by `runId` (M6R-4, WB-0041).
   * A dependency/upstream task is treated as *successfully terminal* only when it
   * reached `completed`; a `RunResult` with `outcome: 'completed'` for that task
   * is treated as the authoritative completion signal (see {@link isDependencySatisfied},
   * which already gates on `TaskRecord.status === 'completed'`).
   */
  runResults: readonly RunResult[];
  /**
   * The artifact records known to the snapshot (M7-2 / M4). Used to satisfy a
   * task's `inputArtifacts`: a `required` input is satisfied when a produced
   * `ArtifactRecord` of the matching `type` exists from the referenced upstream
   * task.
   */
  artifacts: readonly ArtifactRecord[];
}

/**
 * The reason a task is NOT currently runnable. Reasons are mutually independent
 * flags — a single task may carry several, which is why {@link TaskReadinessDecision}
 * accumulates them in an array rather than reporting only the first. The
 * taxonomy lets a consumer distinguish the *class* of block so it can react
 * appropriately (e.g. clear a dependency vs. escalate a manual hold).
 */
export type TaskReadinessReason =
  /** The task's own status is not one that permits execution (see RUNNABLE_STATUSES). */
  | "status-not-runnable"
  /** A declared dependency has not yet reached a successful terminal state. */
  | "dependency-incomplete"
  /** A declared dependency reached a terminal state that is NOT successful (failed/cancelled/orphaned). */
  | "dependency-failed"
  /** A required input artifact is missing (no matching produced `ArtifactRecord` from the referenced upstream task). */
  | "artifact-missing"
  /** The task carries an explicit, persisted manual hold (see {@link TaskBlock}). */
  | "manually-blocked"
  /** The task carries an explicit, persisted policy hold (see {@link TaskBlock}). */
  | "policy-blocked"
  /** An external system holds the task (see {@link TaskBlock}; e.g. gate not yet opened). */
  | "external-blocked"
  /** The dependency graph is structurally invalid (cycle / cross-project / dangling edge). */
  | "graph-invalid";

/**
 * Statuses from which a task MAY begin execution, per the contract
 * (AC-2 / readiness rule). A task is runnable only when its status is one of
 * these AND every other readiness rule passes. `blocked` is included so a task
 * that has been *externally* unblocked can be re-evaluated into a runnable state
 * by the scheduler; `running`/`completing`/`completed`/`failed`/`cancelled`/
 * `orphaned`/`assigned` are excluded because they represent already-in-motion or
 * terminal states that the evaluator must not re-release.
 */
export const RUNNABLE_STATUSES: ReadonlySet<TaskRecord["status"]> = new Set<TaskRecord["status"]>([
  "created",
  "queued",
  "blocked",
]);

/**
 * An explicit, persisted hold on a task. Dependency/artifact blocks are *derived*
 * from the graph (and so clear automatically when the prerequisite is satisfied);
 * manual/policy/external blocks require an explicit, persisted hold that persists
 * until it is removed. Carried either on `TaskRecord` (preferred, so it survives
 * re-parsing) or as an equivalent evaluator input.
 */
export interface TaskBlock {
  /** Distinguishes the class of hold so consumers route the escalation correctly. */
  kind: "manual" | "policy" | "external";
  /** Optional human-readable justification; never interpreted by the evaluator. */
  reason?: string;
}

/**
 * Diagnostic readiness decision for a single task. The array form
 * (`TaskReadinessDecision[]`) is the authoritative output of
 * {@link TaskReadinessEvaluator.evaluateReadiness}; `selectRunnableTasks` is a
 * convenience projection over it.
 */
export interface TaskReadinessDecision {
  taskId: TaskId;
  /** True only when the task passes every readiness rule (see evaluateReadiness). */
  runnable: boolean;
  /**
   * Zero or more independent reasons the task is not runnable. Empty when
   * `runnable` is true. A task can carry more than one reason simultaneously
   * (e.g. both a missing artifact and a manual block).
   */
  reasons: TaskReadinessReason[];
}

/**
 * Injectable task-readiness evaluator port (M7-4, WB-0049).
 *
 * Pure contract: implementors evaluate readiness over an in-memory snapshot and
 * MUST NOT execute, persist, mutate task/run/artifact state, spawn agents,
 * subscribe to events, own retries, or run a scheduling loop. The diagnostic
 * {@link evaluateReadiness} is authoritative; {@link selectRunnableTasks} is a
 * convenience returning only the runnable ids.
 */
export interface TaskReadinessEvaluator {
  /**
   * Evaluate readiness for every task in the snapshot and return a
   * {@link TaskReadinessDecision} per task. This is the authoritative output:
   * `selectRunnableTasks` is derived from it.
   *
   * Readiness rules (a task is runnable iff ALL hold):
   *  1. status is in {@link RUNNABLE_STATUSES};
   *  2. the dependency graph is structurally valid (no cycle / cross-project / dangling edge);
   *  3. every declared dependency has reached a successful terminal state
   *     (`completed`); a terminal-but-not-successful dependency is a `dependency-failed` block;
   *  4. every `required` `inputArtifacts` entry is satisfied by a produced
   *     `ArtifactRecord` from the referenced upstream task;
   *  5. no explicit persisted hold (manual/policy/external) is present on the task.
   *
   * Dependency/artifact blocks clear automatically when their prerequisite is
   * satisfied; manual/policy/external blocks persist until explicitly removed.
   * Pure: no side effects, no I/O, no status mutation, no graph mutation.
   */
  evaluateReadiness(
    snapshot: TaskGraphSnapshot,
    options?: TaskReadinessOptions,
  ): TaskReadinessDecision[];

  /**
   * Convenience projection: the ids of tasks that are runnable under the snapshot.
   * Delegates to {@link evaluateReadiness} and filters `runnable === true`, so the
   * diagnostic evaluation remains the single source of truth.
   */
  selectRunnableTasks(snapshot: TaskGraphSnapshot, options?: TaskReadinessOptions): TaskId[];
}

/**
 * Optional configuration for a readiness evaluation. All fields are optional and
 * have safe defaults so the evaluator is usable with no runtime dependencies.
 */
export interface TaskReadinessOptions {
  /**
   * Explicit, persisted holds keyed by task id. When omitted, the evaluator also
   * reads an optional `block?` field on each `TaskRecord` (same {@link TaskBlock}
   * shape) so the hold can be carried on the canonical record. A task present
   * here (or carrying a `block`) is NOT runnable and its decision carries the
   * matching `manually-blocked` / `policy-blocked` / `external-blocked` reason.
   */
  blocks?: ReadonlyMap<TaskId, TaskBlock>;
  /**
   * When true (default), a structurally invalid dependency graph marks every
   * affected task `graph-invalid`. When false, graph-validity failures are
   * reported only on the tasks directly involved, never blocking the whole set.
   */
  failClosedOnInvalidGraph?: boolean;
}

/** A structured, machine-readable description of why a snapshot is not runnable. */
export interface TaskReadinessReport {
  /** One decision per task, indexed by task id for easy lookup. */
  decisions: ReadonlyMap<TaskId, TaskReadinessDecision>;
  /** Structural dependency-graph violations (empty when the graph is valid). */
  graphViolations: readonly DependencyViolation[];
  /** Convenience: the runnable task ids, in snapshot order. */
  runnableTaskIds: readonly TaskId[];
}
