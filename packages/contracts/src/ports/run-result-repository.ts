import type { AgentId, TaskId, RunId } from "../ids";
import type { RunResult } from "../runs";

/**
 * Durable store for generic run results (M5.x). Backed by the `run_results`
 * SQLite table so results survive broker restarts. A run publishes at most one
 * result: saving the same runId twice is idempotent (no double row), a
 * conflicting second publication is rejected, and a save after the run is
 * terminal is rejected (this enforces the run-completion invariant — a run is
 * completed only after a valid structured result is persisted).
 */
export class ConflictingRunResultError extends Error {
  constructor(
    public readonly runId: string,
    public readonly reason: string,
  ) {
    super(`Conflicting run result for ${runId}: ${reason}`);
    this.name = "ConflictingRunResultError";
  }
}

export interface RunResultRepository {
  /**
   * Persist a run's result. Idempotent for the same runId: re-saving an
   * identical result is a no-op. A conflicting second publication (different
   * payload for the same runId) or a save after the run is terminal throws
   * {@link ConflictingRunResultError}.
   */
  save(result: RunResult): Promise<void>;
  /** Fetch a result by run id, or null when none exists. */
  getByRunId(runId: RunId): Promise<RunResult | null>;
  /** List all results for a task, ordered oldest-first. */
  listByTaskId(taskId: TaskId): Promise<RunResult[]>;
}

export type { RunResult, AgentId, TaskId, RunId };
