import type { RunResult, RunResultRepository } from "@contracts/ports/run-result-repository";
import type { AgentId, RunId, TaskId } from "@contracts/ids";
import { ConflictingRunResultError } from "@contracts/ports/run-result-repository";

function equalResult(a: RunResult, b: RunResult): boolean {
  return (
    a.outcome === b.outcome &&
    a.summary === b.summary &&
    a.completedAt === b.completedAt &&
    a.agentId === b.agentId &&
    a.taskId === b.taskId &&
    JSON.stringify(a.artifactIds) === JSON.stringify(b.artifactIds) &&
    JSON.stringify(a.warnings) === JSON.stringify(b.warnings) &&
    JSON.stringify(a.nextActions) === JSON.stringify(b.nextActions) &&
    JSON.stringify(a.data ?? null) === JSON.stringify(b.data ?? null)
  );
}

export class InMemoryRunResultRepository implements RunResultRepository {
  private readonly results = new Map<string, RunResult>();

  async save(result: RunResult): Promise<void> {
    const existing = this.results.get(result.runId);
    if (existing) {
      if (equalResult(existing, result)) return; // idempotent re-save
      throw new ConflictingRunResultError(
        result.runId,
        "a different result was already published for this run",
      );
    }
    this.results.set(result.runId, { ...result });
  }

  async getByRunId(runId: RunId): Promise<RunResult | null> {
    const found = this.results.get(runId);
    return found ? { ...found } : null;
  }

  async listByTaskId(taskId: TaskId): Promise<RunResult[]> {
    return [...this.results.values()]
      .filter((result) => result.taskId === taskId)
      .map((result) => ({ ...result }));
  }
}

export type { AgentId, RunId, TaskId };
