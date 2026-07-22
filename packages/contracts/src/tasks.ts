import type { AgentId, ProjectId, TaskId } from "./ids";
import type { ArtifactInputDeclaration, ArtifactOutputDeclaration } from "./artifacts";
import type { TaskBlock } from "./ports/task-readiness";

export type TaskStatus =
  | "created"
  | "queued"
  | "assigned"
  | "running"
  | "blocked"
  | "completing"
  | "completed"
  | "failed"
  | "cancelled"
  | "orphaned";

/**
 * Terminal task statuses. A task is "successfully terminal" (its dependency is
 * satisfied) only when it reaches `completed`. Intentionally narrow: `failed`,
 * `cancelled`, and `orphaned` are terminal but NOT successful, so a dependent
 * task must remain blocked rather than be released. (M7-1, WB-0046.)
 */
export const SUCCESSFUL_TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "completed",
]);

/**
 * A task is dependency-ready when it has no `dependsOn` entries, or every
 * declared dependency has itself reached a successful terminal state. A task
 * MUST NOT transition out of `blocked`/`created` into `assigned`/`running`
 * until this holds (the scheduler/enforcer — deferred to WB-0049 — consumes
 * this; this contract only defines and validates the invariant, it performs
 * no status transitions). (M7-1, WB-0046.)
 */
export function isDependencySatisfied(
  task: TaskRecord,
  byTaskId: Map<TaskId, TaskRecord>,
): boolean {
  const deps = task.dependsOn ?? [];
  for (const depId of deps) {
    const dep = byTaskId.get(depId);
    // A missing dependency is unresolved and must NOT be treated as completed
    // (invariant 5): it blocks rather than releasing the dependent task.
    if (!dep) return false;
    if (!SUCCESSFUL_TERMINAL_TASK_STATUSES.has(dep.status)) return false;
  }
  return true;
}

export interface TaskRecord {
  taskId: TaskId;
  projectId: ProjectId;
  title: string;
  status: TaskStatus;
  assignedAgentId: AgentId | null;
  /**
   * V1 task-dependency contract (M7-1, WB-0046).
   *
   * Inline, authoritative declaration of prerequisite tasks. A task MAY NOT
   * transition out of `blocked`/`created` into `assigned`/`running` until every
   * `dependsOn` task has reached a successful terminal state (`completed`); see
   * {@link isDependencySatisfied}. `TaskRecord` is the single source of truth
   * for dependency state — `SpawnRequest.initialTask` carries only the *initial*
   * declaration at spawn time, and the broker materializes it here.
   *
   * Invariants (validated by {@link validateDependencyGraph}):
   *  1. no self-dependency;
   *  2. dependency IDs are unique within a task;
   *  3. all deps are same-project (cross-project rejected per M2 security);
   *  4. the dependency graph is acyclic;
   *  5. a referenced dependency that does not exist is unresolved/invalid and
   *     must NOT be treated as completed;
   *  6. an empty list means no prerequisites;
   *  7. a task is not dependency-ready until every dependency is successfully
   *     terminal.
   *
   * Optional for backward compatibility: records that predate M7-1 (and stores
   * that omit the field) remain valid, and {@link parseTaskRecord} materializes
   * a missing/non-array `dependsOn` to `[]` so application code can rely on the
   * field being present at runtime. No separate edge table; richer conditional/
   * labelled edges are deferred.
   */
  dependsOn?: TaskId[];
  /**
   * Number of automatic retries already attempted after a lost/orphaned run
   * (M5-6, blueprint §24). Used to enforce the §18 retry budget: once it
   * reaches the configured limit the task is failed instead of retried.
   * Optional so pre-retry records (and stores that predate M5-6) remain valid.
   */
  retryCount?: number;
  /**
   * M5.x correlation: the durable, retry-safe idempotency key of the spawn that
   * produced this task's agent, when known. Resolved from `spawn_keys` by task
   * id at retrieval time; optional so pre-existing records remain valid.
   */
  idempotencyKey?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * M7-2 artifact output declarations: the deterministic logical artifacts this
   * task promises to PRODUCE. Each entry is keyed by `name` + `type` (never type
   * alone) so a downstream input can bind to a specific output. Declarations are
   * contracts only and are separate from `ArtifactRecord` instances, which are
   * recorded post-hoc once the artifact exists. Optional so pre-M7-2 persisted
   * records (without it) remain valid; resolves to `[]` on parse.
   */
  outputArtifacts?: ArtifactOutputDeclaration[];
  /**
   * M7-2 artifact input declarations: the deterministic logical artifacts this
   * task CONSUMES. Each entry binds to an upstream task's `outputArtifacts` entry
   * by `from.taskId` + `from.outputName` (NOT type alone). The referenced output
   * must exist on the upstream task with a compatible type. Optional so pre-M7-2
   * persisted records remain valid; resolves to `[]` on parse.
   */
  inputArtifacts?: ArtifactInputDeclaration[];
  /**
   * M7-4 explicit, persisted hold (optional, deferred blocks). Dependency and
   * artifact readiness are *derived* from the graph and clear automatically when
   * the prerequisite is satisfied; manual/policy/external blocks require an
   * explicit, persisted hold that persists until removed. When present, the M7-4
   * {@link TaskReadinessEvaluator} marks the task NOT runnable with the matching
   * `manually-blocked` / `policy-blocked` / `external-blocked` reason (see
   * `ports/task-readiness.ts`). `block` is intentionally separate from `status`:
   * it does not itself change the task's lifecycle state.
   */
  block?: TaskBlock;
}

/**
 * Backward-compatible parse of a (possibly legacy) persisted `TaskRecord`.
 * Materializes `dependsOn` to `[]` when absent, so records predating M7-1 (and
 * any store that omits the field) remain valid and application code never has
 * to null-check the field. (M7-1, WB-0046.)
 */
export function parseTaskRecord(
  raw: Omit<TaskRecord, "dependsOn"> & { dependsOn?: unknown },
): TaskRecord {
  const dependsOn = Array.isArray(raw.dependsOn)
    ? (raw.dependsOn.filter((id): id is TaskId => typeof id === "string") as TaskId[])
    : [];
  return { ...raw, dependsOn };
}

export type TaskOutcome = "completed" | "partial" | "failed";

export interface TaskResult {
  summary: string;
  outcome: TaskOutcome;
  artifactIds: string[];
  warnings: string[];
  nextActions: string[];
}
