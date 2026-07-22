import type { TaskRecord } from "../tasks";
import type { ProjectId, TaskId } from "../ids";

/**
 * Application-facing task catalog. The broker and spawn flows consume tasks
 * through this port; persistence is an implementation detail.
 */
export interface TaskManager {
  save(task: TaskRecord): Promise<void>;
  get(taskId: TaskId): Promise<TaskRecord | null>;
  list(projectId: ProjectId): Promise<TaskRecord[]>;
}
