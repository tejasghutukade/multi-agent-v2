import { InMemoryTaskRepository } from "../infrastructure/in-memory/in-memory-task-repository";
import { RepositoryTaskManager } from "../infrastructure/task/repository-task-manager";

export function createTestTaskManager(): {
  taskRepository: InMemoryTaskRepository;
  taskManager: RepositoryTaskManager;
} {
  const taskRepository = new InMemoryTaskRepository();
  return { taskRepository, taskManager: new RepositoryTaskManager(taskRepository) };
}
