import type { AgentId, RunId, TaskId } from "./ids";

export type RunStatus =
  "pending" | "started" | "active" | "settling" | "succeeded" | "failed" | "aborted" | "lost";

/** Terminal run statuses: a result may no longer be published once the run reaches one of these. */
export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "succeeded",
  "failed",
  "aborted",
  "lost",
]);

export interface RunRecord {
  runId: RunId;
  taskId: TaskId;
  agentId: AgentId;
  status: RunStatus;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface RunFailure {
  reason: string;
  detail?: string;
}

/**
 * Generic, non-workboard-specific outcome of a run. Carries only fields any
 * external orchestrator can consume; it never references workboard concepts
 * (tickets/stages) and never imports pi-workboard. Persisted via
 * RunResultRepository and exposed through the stable broker boundary.
 */
export type RunOutcome = "completed" | "failed" | "cancelled" | "partial";

/** Generic outcome vocabulary. Deliberately free of workboard-specific values
 *  (approved, changes-requested); those travel in `RunResult.data`. */
export const RUN_OUTCOMES: ReadonlySet<RunOutcome> = new Set<RunOutcome>([
  "completed",
  "failed",
  "cancelled",
  "partial",
]);

export interface RunResult {
  /** The run this result describes. Unique: a run publishes at most one result. */
  runId: RunId;
  /** The task the run was executing. */
  taskId: TaskId;
  /** The agent that executed the run. */
  agentId: AgentId;
  outcome: RunOutcome;
  /** Human-readable summary of what the run produced. */
  summary: string;
  /** Artifact ids produced by the run (discoverable after broker restart). */
  artifactIds: string[];
  /** Non-fatal warnings the run produced. */
  warnings: string[];
  /** Suggested next actions for the orchestrator after this run. */
  nextActions: string[];
  /** Optional free-form structured payload; never interpreted by the broker. */
  data?: Record<string, unknown>;
  /** ISO timestamp the run completed (terminal result publication time). */
  completedAt: string;
}
