import { describe, expect, it } from "vitest";

import { openSqlite } from "./sqlite-database";
import { SqliteRunResultRepository } from "./sqlite-run-result-repository";
import { ConflictingRunResultError } from "@contracts/ports/run-result-repository";
import type { RunResult } from "@contracts/runs";
import { parseAgentId, parseRunId, parseTaskId } from "@contracts/ids";

function makeRepo() {
  return new SqliteRunResultRepository(openSqlite(":memory:"));
}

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

describe("SqliteRunResultRepository", () => {
  it("round-trips save then getByRunId / listByTaskId", async () => {
    const repo = makeRepo();
    await repo.save(sample());
    const byRun = await repo.getByRunId(parseRunId("run-1"));
    expect(byRun?.outcome).toBe("completed");
    expect(byRun?.artifactIds).toEqual(["art-1", "art-2"]);
    const byTask = await repo.listByTaskId(parseTaskId("task-1"));
    expect(byTask).toHaveLength(1);
  });

  it("is idempotent for an identical second save (no duplicate row)", async () => {
    const repo = makeRepo();
    await repo.save(sample());
    await repo.save(sample());
    expect(await repo.listByTaskId(parseTaskId("task-1"))).toHaveLength(1);
  });

  it("rejects a conflicting second publication", async () => {
    const repo = makeRepo();
    await repo.save(sample());
    await expect(
      repo.save(sample("run-1", { summary: "different" })),
    ).rejects.toBeInstanceOf(ConflictingRunResultError);
    expect(await repo.listByTaskId(parseTaskId("task-1"))).toHaveLength(1);
  });

  it("persists optional data and empty collections", async () => {
    const repo = makeRepo();
    await repo.save(sample("run-2", { data: { score: 3 } }));
    const fetched = await repo.getByRunId(parseRunId("run-2"));
    expect(fetched?.data).toEqual({ score: 3 });
  });
});
