import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { InMemorySpawnRequestRepository } from "../infrastructure/in-memory/in-memory-spawn-request-repository";
import { SqliteSpawnRequestRepository } from "@broker/persistence-sqlite";
import { openSqlite } from "@broker/persistence-sqlite";
import type { SpawnRequestRepository, SpawnRequestRecord } from "@contracts/ports/spawn-request-repository";
import { parseAgentId, parsePersonaId, parseProjectId, parseTaskId } from "@contracts/ids";

function makeRecord(key: string, overrides: Partial<SpawnRequestRecord> = {}): SpawnRequestRecord {
  return {
    idempotencyKey: key,
    projectId: parseProjectId("p"),
    agentId: parseAgentId("p:reviewer:1"),
    persona: parsePersonaId("reviewer"),
    taskId: null,
    workspaceMode: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

type RepoFactory = () => SpawnRequestRepository;

const factories: Array<[string, RepoFactory]> = [
  ["in-memory", () => new InMemorySpawnRequestRepository()],
];

let tmpDir: string | undefined;
let dbPath: string | undefined;
afterEach(() => {
  tmpDir = undefined;
  dbPath = undefined;
});

function sqliteFactory(): SpawnRequestRepository {
  tmpDir = mkdtempSync(join(tmpdir(), "spawn-req-"));
  dbPath = join(tmpDir, "broker.db");
  return new SqliteSpawnRequestRepository(openSqlite(dbPath));
}
factories.push(["sqlite", sqliteFactory]);

describe.each(factories)("SpawnRequestRepository (%s)", (_name, create) => {
  it("reserves a fresh key and returns null", async () => {
    const repo = create();
    expect(await repo.reserve(makeRecord("k1"))).toBeNull();
    expect(await repo.find("k1")).not.toBeNull();
  });

  it("returns the existing record on re-reservation (idempotent)", async () => {
    const repo = create();
    await repo.reserve(makeRecord("k1"));
    const existing = await repo.reserve(makeRecord("k1"));
    expect(existing?.agentId).toBe(parseAgentId("p:reviewer:1"));
  });

  it("returns the original record when the same key is reused with different data", async () => {
    const repo = create();
    const original = makeRecord("k1", { persona: parsePersonaId("reviewer") });
    await repo.reserve(original);
    const different = makeRecord("k1", { persona: parsePersonaId("writer") });
    const got = await repo.reserve(different);
    // The first writer wins; the differing payload is surfaced for rejection.
    expect(got?.persona).toBe(parsePersonaId("reviewer"));
  });

  it("removes a reservation", async () => {
    const repo = create();
    await repo.reserve(makeRecord("k1"));
    await repo.remove("k1");
    expect(await repo.find("k1")).toBeNull();
  });

  it("resolves a spawn by its task id (findByTaskId)", async () => {
    const repo = create();
    await repo.reserve(makeRecord("k1", { taskId: parseTaskId("task-7") }));
    const found = await repo.findByTaskId(parseTaskId("task-7"));
    expect(found?.idempotencyKey).toBe("k1");
    expect(found?.taskId).toBe(parseTaskId("task-7"));
  });

  it("returns null from findByTaskId when no spawn is associated", async () => {
    const repo = create();
    await repo.reserve(makeRecord("k1", { taskId: null }));
    expect(await repo.findByTaskId(parseTaskId("task-7"))).toBeNull();
  });

  it("bindTaskId updates spawn_keys so findByTaskId resolves", async () => {
    const repo = create();
    await repo.reserve(makeRecord("k1", { taskId: null }));
    expect(await repo.findByTaskId(parseTaskId("task-7"))).toBeNull();
    await repo.bindTaskId("k1", parseTaskId("task-7"));
    const found = await repo.findByTaskId(parseTaskId("task-7"));
    expect(found?.idempotencyKey).toBe("k1");
    expect(found?.taskId).toBe(parseTaskId("task-7"));
  });
});

describe("SpawnRequestRepository durability (sqlite)", () => {
  it("persists idempotency across a broker restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spawn-req-restart-"));
    const path = join(dir, "broker.db");
    const db1 = openSqlite(path);
    const repo1 = new SqliteSpawnRequestRepository(db1);
    await repo1.reserve(makeRecord("k1", { agentId: parseAgentId("p:reviewer:abc"), taskId: parseTaskId("task-7") }));

    // Simulate a broker restart: new connection, new repository instance.
    db1.close?.();
    const db2 = openSqlite(path);
    const repo2 = new SqliteSpawnRequestRepository(db2);
    const found = await repo2.find("k1");
    expect(found?.agentId).toBe(parseAgentId("p:reviewer:abc"));
    expect(found?.persona).toBe(parsePersonaId("reviewer"));

    const byTask = await repo2.findByTaskId(parseTaskId("task-7"));
    expect(byTask?.idempotencyKey).toBe("k1");
  });

  it("persists opaque externalReference across restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spawn-req-ext-"));
    const path = join(dir, "broker.db");
    const ext = {
      system: "external-board",
      entityType: "ticket",
      entityId: "T-7",
    };
    const db1 = openSqlite(path);
    const repo1 = new SqliteSpawnRequestRepository(db1);
    await repo1.reserve(makeRecord("k-ext", { externalReference: ext, taskId: parseTaskId("task-ext") }));
    db1.close?.();

    const db2 = openSqlite(path);
    const repo2 = new SqliteSpawnRequestRepository(db2);
    const found = await repo2.find("k-ext");
    expect(found?.externalReference).toEqual(ext);
  });
});
