import { describe, expect, it } from "vitest";

import { InMemoryRunResultRepository } from "./in-memory-run-result-repository";
import { ConflictingRunResultError } from "@contracts/ports/run-result-repository";
import type { RunResult } from "@contracts/runs";
import { parseAgentId, parseRunId, parseTaskId } from "@contracts/ids";

function sample(runId = "run-1", overrides: Partial<RunResult> = {}): RunResult {
  return {
    runId: parseRunId(runId),
    taskId: parseTaskId("task-1"),
    agentId: parseAgentId("p:reviewer:1"),
    outcome: "completed",
    summary: "did the thing",
    artifactIds: ["art-1", "art-2"],
    warnings: [],
    nextActions: ["review"],
    completedAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("InMemoryRunResultRepository", () => {
  it("round-trips save then getByRunId / listByTaskId", async () => {
    const repo = new InMemoryRunResultRepository();
    await repo.save(sample());
    const byRun = await repo.getByRunId(parseRunId("run-1"));
    expect(byRun?.outcome).toBe("completed");
    expect(byRun?.artifactIds).toEqual(["art-1", "art-2"]);
    const byTask = await repo.listByTaskId(parseTaskId("task-1"));
    expect(byTask).toHaveLength(1);
  });

  it("is idempotent for an identical second save (no duplicate row)", async () => {
    const repo = new InMemoryRunResultRepository();
    await repo.save(sample());
    await repo.save(sample());
    expect(await repo.listByTaskId(parseTaskId("task-1"))).toHaveLength(1);
  });

  it("rejects a conflicting second publication", async () => {
    const repo = new InMemoryRunResultRepository();
    await repo.save(sample());
    await expect(
      repo.save(sample("run-1", { summary: "different" })),
    ).rejects.toBeInstanceOf(ConflictingRunResultError);
    expect(await repo.listByTaskId(parseTaskId("task-1"))).toHaveLength(1);
  });

  it("returns null for unknown run/task", async () => {
    const repo = new InMemoryRunResultRepository();
    expect(await repo.getByRunId(parseRunId("missing"))).toBeNull();
    expect(await repo.listByTaskId(parseTaskId("missing"))).toEqual([]);
  });

  it("lists multiple results for a task oldest-first", async () => {
    const repo = new InMemoryRunResultRepository();
    await repo.save(sample("run-1", { completedAt: "2024-01-01T00:00:00.000Z" }));
    await repo.save(sample("run-2", { completedAt: "2024-01-02T00:00:00.000Z" }));
    const list = await repo.listByTaskId(parseTaskId("task-1"));
    expect(list.map((r) => r.runId)).toEqual([parseRunId("run-1"), parseRunId("run-2")]);
  });
});
