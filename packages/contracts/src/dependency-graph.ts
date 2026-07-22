import type { ProjectId, TaskId } from "./ids";
import type { TaskRecord } from "./tasks";

/**
 * V1 task-dependency contract validation (M7-1, WB-0046).
 *
 * Pure, side-effect-free checks over a set of {@link TaskRecord}s. This module
 * defines and enforces the dependency invariants; it performs NO scheduling and
 * NO automatic status transitions (those are deferred to WB-0049 and the
 * scheduler). `TaskRecord.dependsOn` is authoritative (see tasks.ts); there is
 * no separate edge table.
 */

/** A single broken dependency invariant, localized for precise reporting. */
export type DependencyViolation =
  | { kind: "self_dependency"; taskId: TaskId }
  | { kind: "duplicate_dependency"; taskId: TaskId; dependency: TaskId }
  | {
      kind: "cross_project_dependency";
      taskId: TaskId;
      dependency: TaskId;
      dependencyProject: ProjectId;
    }
  | { kind: "cycle"; tasks: TaskId[] }
  /**
   * A `dependsOn` reference that does not resolve to a known task within the
   * same project. Invariant 5: such a reference is unresolved/invalid and MUST
   * NOT be treated as completed — it blocks rather than releases the dependent
   * task. Reported here so the contract can reject structurally invalid graphs
   * (e.g. at spawn/creation time) instead of silently leaving a dangling edge.
   */
  | { kind: "unresolved_dependency"; taskId: TaskId; dependency: TaskId };

/**
 * Validate a complete set of task records against the dependency invariants.
 *
 * - (1) no self-dependency;
 * - (2) dependency IDs unique within a task;
 * - (3) all deps same-project (cross-project rejected per M2 security);
 * - (4) the dependency graph is acyclic;
 * - (5) every referenced dependency resolves to a known, same-project task
 *   (a dangling reference is unresolved/invalid, never "completed");
 * - (6) empty list = no prerequisites (implicitly satisfied);
 * - (7) readiness (every dependency successfully terminal) is NOT checked here
 *   — that is a runtime condition evaluated by {@link isDependencySatisfied},
 *   not a structural validity violation.
 *
 * Returns an empty array when the graph is valid. Order of violations is
 * deterministic: per-task structural checks (self/duplicate/cross-project/
 * unresolved) in input order, then a single cycle report if any cycle exists.
 *
 * Pure: no mutation, no I/O, no status transitions.
 */
export function validateDependencyGraph(tasks: readonly TaskRecord[]): DependencyViolation[] {
  const byId = new Map<TaskId, TaskRecord>();
  for (const t of tasks) byId.set(t.taskId, t);

  const violations: DependencyViolation[] = [];

  for (const task of tasks) {
    const seen = new Set<TaskId>();
    for (const depId of task.dependsOn ?? []) {
      if (depId === task.taskId) {
        violations.push({ kind: "self_dependency", taskId: task.taskId });
        continue;
      }
      if (seen.has(depId)) {
        violations.push({ kind: "duplicate_dependency", taskId: task.taskId, dependency: depId });
        continue;
      }
      seen.add(depId);

      const dep = byId.get(depId);
      if (!dep) {
        violations.push({ kind: "unresolved_dependency", taskId: task.taskId, dependency: depId });
        continue;
      }
      if (dep.projectId !== task.projectId) {
        violations.push({
          kind: "cross_project_dependency",
          taskId: task.taskId,
          dependency: depId,
          dependencyProject: dep.projectId,
        });
      }
    }
  }

  const cycle = findCycle(tasks, byId);
  if (cycle) {
    violations.push({ kind: "cycle", tasks: cycle });
  }

  return violations;
}

/**
 * Detect a dependency cycle via DFS over the `dependsOn` edges. Returns the
 * ordered list of task IDs forming the cycle (first node repeated at the end)
 * when one exists, otherwise `null`. Considers only edges that resolve to known
 * tasks, so unresolved references are reported separately and never mask a
 * cycle. Pure.
 */
function findCycle(tasks: readonly TaskRecord[], byId: Map<TaskId, TaskRecord>): TaskId[] | null {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<TaskId, number>();
  const parent = new Map<TaskId, TaskId>();
  for (const t of tasks) color.set(t.taskId, WHITE);

  let cycle: TaskId[] | null = null;

  const visit = (node: TaskId): void => {
    if (cycle) return;
    color.set(node, GRAY);
    const task = byId.get(node);
    if (task) {
      for (const depId of task.dependsOn ?? []) {
        if (!byId.has(depId)) continue; // unresolved handled elsewhere
        const c = color.get(depId) ?? WHITE;
        if (c === GRAY) {
          // Reconstruct the cycle path from `node` back to `depId`.
          const path: TaskId[] = [node];
          let cur: TaskId | undefined = node;
          while (cur !== undefined && cur !== depId) {
            cur = parent.get(cur);
            if (cur !== undefined) path.push(cur);
          }
          path.push(depId);
          cycle = path.reverse();
          return;
        }
        if (c === WHITE) {
          parent.set(depId, node);
          visit(depId);
        }
      }
    }
    color.set(node, BLACK);
  };

  for (const t of tasks) {
    if ((color.get(t.taskId) ?? WHITE) === WHITE) {
      parent.set(t.taskId, t.taskId);
      visit(t.taskId);
      if (cycle) break;
    }
  }

  return cycle;
}
