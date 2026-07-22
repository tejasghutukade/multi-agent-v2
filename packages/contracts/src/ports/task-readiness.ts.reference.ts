import type { ArtifactRecord } from "../artifacts";
import { type DependencyViolation, validateDependencyGraph } from "../dependency-graph";
import type { TaskId } from "../ids";
import { isDependencySatisfied, type TaskRecord } from "../tasks";
import {
  type TaskBlock,
  type TaskGraphSnapshot,
  type TaskReadinessDecision,
  type TaskReadinessEvaluator,
  type TaskReadinessOptions,
  type TaskReadinessReason,
  RUNNABLE_STATUSES,
} from "./task-readiness";

/**
 * Pure reference implementation of {@link TaskReadinessEvaluator} (M7-4, WB-0049).
 *
 * It is a pure function over an in-memory {@link TaskGraphSnapshot}: no execution,
 * no persistence, no status mutation, no agent spawning, no event subscription,
 * no retry ownership, no scheduling loop, and no mutation of the inputs. It exists
 * to pin the reference semantics of the contract and to be unit-tested without a
 * runtime. The blueprint §M7 "contracts and reference semantics" allowance
 * explicitly permits this pure reference implementation; it is NOT a scheduler.
 */

/** An in-flight artifact input is satisfied by a produced `ArtifactRecord`. */
function inputSatisfiedByArtifact(
  input: { type: string; from: { taskId: TaskId; outputName: string } },
  upstreamTaskId: TaskId,
  artifacts: readonly ArtifactRecord[],
): boolean {
  // Linkage (type + upstream task) is validated by validateArtifactDeclarations
  // at declaration time. At readiness time we only need to know whether the
  // upstream task actually PRODUCED a matching artifact. `outputName` is advisory
  // here because the snapshot carries produced ArtifactRecords (post-hoc), which
  // are keyed by task + type, not by the producing task's logical output name.
  return artifacts.some((a) => a.taskId === upstreamTaskId && a.type === input.type);
}

function mergeReasons(
  existing: TaskReadinessReason[],
  add: TaskReadinessReason[],
): TaskReadinessReason[] {
  const set = new Set<TaskReadinessReason>(existing);
  for (const r of add) set.add(r);
  // Stable, deterministic ordering for reproducible diagnostics.
  const order: TaskReadinessReason[] = [
    "status-not-runnable",
    "dependency-incomplete",
    "dependency-failed",
    "artifact-missing",
    "manually-blocked",
    "policy-blocked",
    "external-blocked",
    "graph-invalid",
  ];
  return order.filter((r) => set.has(r));
}

/**
 * Resolve the effective hold for a task: an explicit `block` passed via options
 * takes precedence, falling back to an optional `block` carried on the
 * `TaskRecord` itself (same {@link TaskBlock} shape). Returns the reason to add
 * when blocked, or `null` when the task is not explicitly held.
 */
function resolveBlockReason(
  task: TaskRecord,
  blocks: ReadonlyMap<TaskId, TaskBlock> | undefined,
): TaskReadinessReason | null {
  const explicit = blocks?.get(task.taskId);
  const onRecord = (task as TaskRecord & { block?: TaskBlock }).block;
  const block = explicit ?? onRecord;
  if (!block) return null;
  switch (block.kind) {
    case "manual":
      return "manually-blocked";
    case "policy":
      return "policy-blocked";
    case "external":
      return "external-blocked";
  }
}

/**
 * Evaluate readiness for every task in the snapshot.
 *
 * @see TaskReadinessEvaluator.evaluateReadiness for the full rule set.
 */
export function evaluateReadiness(
  snapshot: TaskGraphSnapshot,
  options: TaskReadinessOptions = {},
): TaskReadinessDecision[] {
  const byId = new Map<TaskId, TaskRecord>();
  for (const t of snapshot.tasks) byId.set(t.taskId, t);

  const graphViolations = validateDependencyGraph(snapshot.tasks);
  const hasInvalidGraph = graphViolations.length > 0;
  const failClosed = options.failClosedOnInvalidGraph ?? true;

  // A produced, successful artifact exists for an upstream task when some
  // ArtifactRecord of the matching type was produced by that task.
  const artifactsByTask = new Map<TaskId, ArtifactRecord[]>();
  for (const a of snapshot.artifacts) {
    const list = artifactsByTask.get(a.taskId);
    if (list) list.push(a);
    else artifactsByTask.set(a.taskId, [a]);
  }

  const decisions: TaskReadinessDecision[] = [];

  for (const task of snapshot.tasks) {
    const reasons: TaskReadinessReason[] = [];

    // Rule 1: status must permit execution.
    if (!RUNNABLE_STATUSES.has(task.status)) {
      reasons.push("status-not-runnable");
    }

    // Rule 2: the dependency graph must be structurally valid.
    if (hasInvalidGraph) {
      if (failClosed) {
        reasons.push("graph-invalid");
      } else {
        const touches = graphViolations.some((v) => taskTouchesViolation(task.taskId, v));
        if (touches) reasons.push("graph-invalid");
      }
    }

    // Rule 3: every declared dependency must be successfully terminal.
    // We distinguish "incomplete" (not yet done) from "failed" (terminal but
    // not successful) so the block class is precise. isDependencySatisfied
    // already returns false for missing/non-completed deps; we only add the
    // reasons here so they are explicit and classifiable.
    const deps = task.dependsOn ?? [];
    let depIncomplete = false;
    let depFailed = false;
    for (const depId of deps) {
      const dep = byId.get(depId);
      if (!dep) {
        // A dangling dependency is also surfaced by graph-validity; treat as
        // an incomplete (unsatisfied) dependency here.
        depIncomplete = true;
        continue;
      }
      if (dep.status === "completed") continue;
      if (dep.status === "failed" || dep.status === "cancelled" || dep.status === "orphaned") {
        depFailed = true;
      } else {
        depIncomplete = true;
      }
    }
    // Trust the canonical invariant check as the authoritative gate.
    const depsSatisfied = isDependencySatisfied(task, byId);
    if (!depsSatisfied) {
      if (depFailed) reasons.push("dependency-failed");
      if (depIncomplete) reasons.push("dependency-incomplete");
      // Defensive: if neither flag was set yet the gate still failed (e.g. a
      // structurally odd record), report the generic incomplete block.
      if (!depFailed && !depIncomplete) reasons.push("dependency-incomplete");
    }

    // Rule 4: every required input artifact must be satisfied by a produced record.
    for (const input of task.inputArtifacts ?? []) {
      if (!input.required) continue;
      const upstreamArtifacts = artifactsByTask.get(input.from.taskId) ?? [];
      if (!inputSatisfiedByArtifact(input, input.from.taskId, upstreamArtifacts)) {
        reasons.push("artifact-missing");
      }
    }

    // Rule 5: no explicit persisted hold (manual/policy/external).
    const blockReason = resolveBlockReason(task, options.blocks);
    if (blockReason) reasons.push(blockReason);

    decisions.push({
      taskId: task.taskId,
      runnable: reasons.length === 0,
      reasons: mergeReasons([], reasons),
    });
  }

  return decisions;
}

/** True when a structural violation touches the given task id. */
function taskTouchesViolation(taskId: TaskId, v: DependencyViolation): boolean {
  switch (v.kind) {
    case "self_dependency":
    case "duplicate_dependency":
    case "cross_project_dependency":
    case "unresolved_dependency":
      return v.taskId === taskId;
    case "cycle":
      return v.tasks.includes(taskId);
  }
}

/**
 * Convenience projection over {@link evaluateReadiness}: the runnable task ids.
 * Delegates to the authoritative diagnostic evaluation so the decision logic
 * stays single-sourced.
 */
export function selectRunnableTasks(
  snapshot: TaskGraphSnapshot,
  options: TaskReadinessOptions = {},
): TaskId[] {
  return evaluateReadiness(snapshot, options)
    .filter((d) => d.runnable)
    .map((d) => d.taskId);
}

/** Concrete pure reference evaluator usable wherever a port is injected. */
export const pureTaskReadinessEvaluator: TaskReadinessEvaluator = {
  evaluateReadiness,
  selectRunnableTasks,
};
