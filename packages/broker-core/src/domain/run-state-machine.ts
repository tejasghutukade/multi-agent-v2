import type { RunStatus } from "@contracts/runs";
import { InvalidStateTransitionError } from "@contracts/errors";

const RUN_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  pending: ["started", "aborted", "lost"],
  started: ["active", "aborted", "lost", "failed"],
  active: ["settling", "aborted", "lost", "failed"],
  settling: ["succeeded", "aborted", "lost", "failed"],
  succeeded: [],
  failed: [],
  aborted: [],
  lost: [],
};

export function canTransitionRun(from: RunStatus, to: RunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

export function transitionRun(from: RunStatus, to: RunStatus): RunStatus {
  if (!canTransitionRun(from, to)) {
    throw new InvalidStateTransitionError(from, to);
  }
  return to;
}
