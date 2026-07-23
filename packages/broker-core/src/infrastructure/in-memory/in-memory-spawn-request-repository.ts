import type { SpawnRequestRecord, SpawnRequestRepository } from "@contracts/ports/spawn-request-repository";
import type { TaskId } from "@contracts/ids";

export class InMemorySpawnRequestRepository implements SpawnRequestRepository {
  private readonly records = new Map<string, SpawnRequestRecord>();

  async reserve(request: SpawnRequestRecord): Promise<SpawnRequestRecord | null> {
    const existing = this.records.get(request.idempotencyKey);
    if (existing) {
      return { ...existing };
    }
    this.records.set(request.idempotencyKey, { ...request });
    return null;
  }

  async find(idempotencyKey: string): Promise<SpawnRequestRecord | null> {
    const found = this.records.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async findByTaskId(taskId: TaskId): Promise<SpawnRequestRecord | null> {
    for (const record of this.records.values()) {
      if (record.taskId === taskId) return { ...record };
    }
    return null;
  }

  async bindTaskId(idempotencyKey: string, taskId: TaskId): Promise<void> {
    const found = this.records.get(idempotencyKey);
    if (!found) return;
    this.records.set(idempotencyKey, { ...found, taskId });
  }

  async remove(idempotencyKey: string): Promise<void> {
    this.records.delete(idempotencyKey);
  }
}
