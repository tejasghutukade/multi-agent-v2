import type { TaskRecord } from "@contracts/tasks";
import type { ProjectId, TaskId } from "@contracts/ids";
import type { TaskRepository } from "@contracts/ports/task-repository";

export class InMemoryTaskRepository implements TaskRepository {
  private readonly tasks = new Map<string, TaskRecord>();

  async save(task: TaskRecord): Promise<void> {
    this.tasks.set(task.taskId, { ...task });
  }

  async get(taskId: TaskId): Promise<TaskRecord | null> {
    const found = this.tasks.get(taskId);
    return found ? { ...found } : null;
  }

  async list(projectId: ProjectId): Promise<TaskRecord[]> {
    return [...this.tasks.values()]
      .filter((task) => task.projectId === projectId)
      .map((task) => ({ ...task }));
  }
}
