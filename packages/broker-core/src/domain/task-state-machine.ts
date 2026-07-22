import type { TaskStatus } from "@contracts/tasks";
import { InvalidStateTransitionError } from "@contracts/errors";

const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  created: ["queued", "cancelled"],
  queued: ["assigned", "cancelled"],
  assigned: ["running", "blocked", "failed", "cancelled", "orphaned"],
  running: ["completing", "blocked", "failed", "cancelled", "orphaned"],
  blocked: ["running", "failed", "cancelled", "orphaned"],
  completing: ["completed", "failed", "cancelled"],
  completed: [],
  failed: ["queued", "cancelled"],
  cancelled: [],
  // M5-6 (blueprint §24): a task whose run was lost without recovery (M5-4)
  // can be retried as a new run. The retry re-queues it so the orchestrator
  // assigns a fresh run; it cannot go straight back to running/assigned.
  orphaned: ["queued"],
};

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

export function transitionTask(from: TaskStatus, to: TaskStatus): TaskStatus {
  if (!canTransitionTask(from, to)) {
    throw new InvalidStateTransitionError(from, to);
  }
  return to;
}
