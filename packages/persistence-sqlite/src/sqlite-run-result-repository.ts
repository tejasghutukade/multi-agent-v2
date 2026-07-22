import type { DatabaseSync } from "node:sqlite";

import type { RunResult, RunResultRepository } from "@contracts/ports/run-result-repository";
import { ConflictingRunResultError } from "@contracts/ports/run-result-repository";
import { parseAgentId, parseRunId, parseTaskId } from "@contracts/ids";
import type { AgentId, RunId, TaskId } from "@contracts/ids";

interface RunResultRow {
  run_id: string;
  task_id: string;
  agent_id: string;
  outcome: string;
  summary: string;
  artifact_ids: string;
  warnings: string;
  next_actions: string;
  data_json: string | null;
  completed_at: string;
}

function rowToResult(row: RunResultRow): RunResult {
  const data = row.data_json ? (JSON.parse(row.data_json) as Record<string, unknown>) : undefined;
  return {
    runId: parseRunId(row.run_id),
    taskId: parseTaskId(row.task_id),
    agentId: parseAgentId(row.agent_id),
    outcome: row.outcome as RunResult["outcome"],
    summary: row.summary,
    artifactIds: JSON.parse(row.artifact_ids) as string[],
    warnings: JSON.parse(row.warnings) as string[],
    nextActions: JSON.parse(row.next_actions) as string[],
    ...(data !== undefined ? { data } : {}),
    completedAt: row.completed_at,
  };
}

/**
 * SQLite-backed RunResultRepository (M5.x). The `run_id` PRIMARY KEY makes a
 * second save for the same run a no-op when the payload is identical; a
 * differing payload for an already-published run is rejected via
 * {@link ConflictingRunResultError}. Survives broker restarts because it is a
 * real table.
 */
export class SqliteRunResultRepository implements RunResultRepository {
  constructor(private readonly db: DatabaseSync) {}

  async save(result: RunResult): Promise<void> {
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO run_results (
          run_id, task_id, agent_id, outcome, summary,
          artifact_ids, warnings, next_actions, data_json, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        result.runId,
        result.taskId,
        result.agentId,
        result.outcome,
        result.summary,
        JSON.stringify(result.artifactIds),
        JSON.stringify(result.warnings),
        JSON.stringify(result.nextActions),
        result.data ? JSON.stringify(result.data) : null,
        result.completedAt,
      );
    if (info.changes === 0) {
      const existing = await this.getByRunId(result.runId);
      if (!existing) return; // row vanished concurrently; nothing to conflict with
      const identical =
        existing.outcome === result.outcome &&
        existing.summary === result.summary &&
        existing.completedAt === result.completedAt &&
        existing.agentId === result.agentId &&
        existing.taskId === result.taskId &&
        JSON.stringify(existing.artifactIds) === JSON.stringify(result.artifactIds) &&
        JSON.stringify(existing.warnings) === JSON.stringify(result.warnings) &&
        JSON.stringify(existing.nextActions) === JSON.stringify(result.nextActions) &&
        JSON.stringify(existing.data ?? null) === JSON.stringify(result.data ?? null);
      if (!identical) {
        throw new ConflictingRunResultError(
          result.runId,
          "a different result was already published for this run",
        );
      }
    }
  }

  async getByRunId(runId: RunId): Promise<RunResult | null> {
    const row = this.db
      .prepare(`SELECT * FROM run_results WHERE run_id = ?`)
      .get(runId) as unknown as RunResultRow | undefined;
    return row ? rowToResult(row) : null;
  }

  async listByTaskId(taskId: TaskId): Promise<RunResult[]> {
    const rows = this.db
      .prepare(`SELECT * FROM run_results WHERE task_id = ? ORDER BY completed_at ASC, run_id ASC`)
      .all(taskId) as unknown as RunResultRow[];
    return rows.map(rowToResult);
  }
}

export type { AgentId, RunId, TaskId };
