import type { TaskManager } from "@contracts/ports/task-manager";
import type { TaskRepository } from "@contracts/ports/task-repository";
import type { ProjectId, TaskId } from "@contracts/ids";
import type { TaskRecord } from "@contracts/tasks";

export class RepositoryTaskManager implements TaskManager {
  constructor(private readonly repository: TaskRepository) {}

  save(task: TaskRecord): Promise<void> {
    return this.repository.save(task);
  }

  get(taskId: TaskId): Promise<TaskRecord | null> {
    return this.repository.get(taskId);
  }

  list(projectId: ProjectId): Promise<TaskRecord[]> {
    return this.repository.list(projectId);
  }
}
