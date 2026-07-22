import type { TaskRecord } from "../tasks";
import type { ProjectId, TaskId } from "../ids";

export interface TaskRepository {
  save(task: TaskRecord): Promise<void>;
  get(taskId: TaskId): Promise<TaskRecord | null>;
  list(projectId: ProjectId): Promise<TaskRecord[]>;
}
