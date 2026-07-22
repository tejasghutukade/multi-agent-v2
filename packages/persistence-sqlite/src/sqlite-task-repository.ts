import type { DatabaseSync } from "node:sqlite";

import type { TaskRecord, TaskStatus } from "@contracts/tasks";
import { parseAgentId, parseProjectId, parseTaskId } from "@contracts/ids";
import type { TaskRepository } from "@contracts/ports/task-repository";

interface TaskRow {
  task_id: string;
  project_id: string;
  title: string;
  status: string;
  assigned_agent_id: string | null;
  retry_count: number;
  created_at: string;
  updated_at: string;
}

function rowToTask(row: TaskRow): TaskRecord {
  return {
    taskId: parseTaskId(row.task_id),
    projectId: parseProjectId(row.project_id),
    title: row.title,
    status: row.status as TaskStatus,
    assignedAgentId: row.assigned_agent_id ? parseAgentId(row.assigned_agent_id) : null,
    retryCount: row.retry_count ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SqliteTaskRepository implements TaskRepository {
  constructor(private readonly db: DatabaseSync) {}

  async save(task: TaskRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO tasks (
          task_id, project_id, title, status, assigned_agent_id, retry_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          project_id = excluded.project_id,
          title = excluded.title,
          status = excluded.status,
          assigned_agent_id = excluded.assigned_agent_id,
          retry_count = excluded.retry_count,
          updated_at = excluded.updated_at`,
      )
      .run(
        task.taskId,
        task.projectId,
        task.title,
        task.status,
        task.assignedAgentId,
        task.retryCount ?? 0,
        task.createdAt,
        task.updatedAt,
      );
  }

  async get(taskId: TaskRecord["taskId"]): Promise<TaskRecord | null> {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE task_id = ?`).get(taskId) as unknown as
      TaskRow | undefined;
    return row ? rowToTask(row) : null;
  }

  async list(projectId: TaskRecord["projectId"]): Promise<TaskRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC`)
      .all(projectId) as unknown as TaskRow[];
    return rows.map(rowToTask);
  }
}
