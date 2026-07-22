import type { DatabaseSync } from "node:sqlite";

import type { SpawnRequestRecord, SpawnRequestRepository } from "@contracts/ports/spawn-request-repository";
import { parseAgentId, parsePersonaId, parseProjectId, parseTaskId } from "@contracts/ids";
import type { TaskId } from "@contracts/ids";
import type { WorkspaceMode } from "@contracts/ports/workspace-manager";

interface SpawnKeyRow {
  key: string;
  project_id: string;
  agent_id: string;
  persona: string;
  task_id: string | null;
  workspace_mode: string | null;
  created_at: string;
}

function rowToRecord(row: SpawnKeyRow): SpawnRequestRecord {
  return {
    idempotencyKey: row.key,
    projectId: parseProjectId(row.project_id),
    agentId: parseAgentId(row.agent_id),
    persona: parsePersonaId(row.persona),
    taskId: row.task_id ? parseTaskId(row.task_id) : null,
    workspaceMode: (row.workspace_mode as WorkspaceMode | null) ?? null,
    createdAt: row.created_at,
  };
}

export class SqliteSpawnRequestRepository implements SpawnRequestRepository {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * Reserves the key atomically. INSERT OR IGNORE leaves an existing row
   * untouched (changes === 0); we then return the stored record so the caller
   * can compare payloads. Survives broker restarts because it is a real row.
   */
  async reserve(request: SpawnRequestRecord): Promise<SpawnRequestRecord | null> {
    // INSERT OR IGNORE is atomic; if the key already existed (changes === 0)
    // we return the stored record so the caller can compare payloads. A second
    // connection racing the same key still reads the same committed row.
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO spawn_keys (key, project_id, agent_id, persona, task_id, workspace_mode, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        request.idempotencyKey,
        request.projectId,
        request.agentId,
        request.persona,
        request.taskId,
        request.workspaceMode,
        request.createdAt,
      );
    if (info.changes === 0) {
      const row = this.db
        .prepare(`SELECT * FROM spawn_keys WHERE key = ?`)
        .get(request.idempotencyKey) as unknown as SpawnKeyRow;
      return row ? rowToRecord(row) : null;
    }
    return null;
  }

  async find(idempotencyKey: string): Promise<SpawnRequestRecord | null> {
    const row = this.db
      .prepare(`SELECT * FROM spawn_keys WHERE key = ?`)
      .get(idempotencyKey) as unknown as SpawnKeyRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  async findByTaskId(taskId: TaskId): Promise<SpawnRequestRecord | null> {
    const row = this.db
      .prepare(`SELECT * FROM spawn_keys WHERE task_id = ?`)
      .get(taskId) as unknown as SpawnKeyRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  async remove(idempotencyKey: string): Promise<void> {
    this.db.prepare(`DELETE FROM spawn_keys WHERE key = ?`).run(idempotencyKey);
  }
}
