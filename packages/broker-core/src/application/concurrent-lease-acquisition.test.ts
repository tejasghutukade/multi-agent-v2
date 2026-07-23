import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqlite, SqliteLeaseRepository } from "@broker/persistence-sqlite";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { SystemClock } from "@broker/persistence-sqlite";
import { RandomIdGenerator } from "@broker/persistence-sqlite";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { parseAgentId, parseInstanceId, parseProjectId, type InstanceId, type AgentId, type ProjectId } from "@contracts/ids";
import type { OrchestratorAuth } from "@contracts/leases";

const PROJECT = parseProjectId("p");
const AGENT_A = parseAgentId("p:o");
const AGENT_B = parseAgentId("p:intruder");
const INST_A = parseInstanceId("inst-A");
const INST_B = parseInstanceId("inst-B");

/**
 * A short busy_timeout keeps the contended-acquire tests fast. Production uses
 * 5000ms (see openSqlite); here we only need to prove the CAS outcome, not
 * exercise the full retry window.
 */
function makeService(dbPath: string): OrchestratorLeaseService {
  const db = openSqlite(dbPath);
  db.exec("PRAGMA busy_timeout = 50;");
  const repo = new SqliteLeaseRepository(db);
  return new OrchestratorLeaseService(repo, new SystemClock(), new RandomIdGenerator(), new RecordingAuditLogger());
}

function auth(projectId: ProjectId, agentId: AgentId, instanceId: InstanceId, token: number): OrchestratorAuth {
  return { projectId, holderAgentId: agentId, holderInstanceId: instanceId, fencingToken: token };
}

describe("Concurrent lease acquisition (SQLite, two instances)", () => {
  it("a second instance cannot acquire a lease already held by another", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lease-conc-"));
    const dbPath = join(dir, "broker.db");
    const sA = makeService(dbPath);
    const sB = makeService(dbPath);

    // A takes the lease first (no contention).
    const held = await sA.acquireOrchestrator(PROJECT, AGENT_A, INST_A);
    expect(held.instanceId).toBe(INST_A);

    // Many simultaneous takeover attempts by B must all fail. There is no
    // concurrent writer here, so each resolves immediately as a conflict.
    const results = await Promise.allSettled(
      Array.from({ length: 10 }).map(() =>
        sB.acquireOrchestrator(PROJECT, AGENT_B, INST_B),
      ),
    );
    expect(results.every((r) => r.status === "rejected")).toBe(true);

    const current = await new SqliteLeaseRepository(openSqlite(dbPath)).findActiveByProjectAndKind(PROJECT, "orchestrator");
    expect(current?.instanceId).toBe(INST_A);
    expect(await sA.validate(auth(PROJECT, AGENT_A, INST_A, current!.fencingToken))).toBe(true);
    expect(await sB.validate(auth(PROJECT, AGENT_B, INST_B, current!.fencingToken))).toBe(false);
  });

  it("a head-to-head race leaves exactly one instance holding the lease", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lease-conc-"));
    const dbPath = join(dir, "broker.db");
    const sA = makeService(dbPath);
    const sB = makeService(dbPath);

    const [rA, rB] = await Promise.all([
      sA.acquireOrchestrator(PROJECT, AGENT_A, INST_A).then(() => "A").catch(() => "A-x"),
      sB.acquireOrchestrator(PROJECT, AGENT_B, INST_B).then(() => "B").catch(() => "B-x"),
    ]);
    // Exactly one call won the CAS; the other was fenced.
    expect(rA === "A" || rB === "B").toBe(true);
    expect(rA === "A-x" || rB === "B-x").toBe(true);

    const current = await new SqliteLeaseRepository(openSqlite(dbPath)).findActiveByProjectAndKind(PROJECT, "orchestrator");
    expect(current).not.toBeNull();
    const validA = await sA.validate(auth(PROJECT, AGENT_A, INST_A, current!.fencingToken));
    const validB = await sB.validate(auth(PROJECT, AGENT_B, INST_B, current!.fencingToken));
    expect(validA !== validB).toBe(true);
  });

  it("keeps the fencing epoch stable across concurrent same-instance heartbeats", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lease-conc-"));
    const dbPath = join(dir, "broker.db");
    const service = makeService(dbPath);

    const first = await service.acquireOrchestrator(PROJECT, AGENT_A, INST_A);
    // 30 concurrent same-instance acquires are heartbeats, serialized by the
    // service's per-connection mutex; the ownership epoch must stay at 1.
    const results = await Promise.allSettled(
      Array.from({ length: 30 }).map(() => service.acquireOrchestrator(PROJECT, AGENT_A, INST_A)),
    );
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);

    const current = await new SqliteLeaseRepository(openSqlite(dbPath)).findActiveByProjectAndKind(PROJECT, "orchestrator");
    expect(current!.fencingToken).toBe(first.fencingToken);
    expect(current!.fencingToken).toBe(1);
  });
});
