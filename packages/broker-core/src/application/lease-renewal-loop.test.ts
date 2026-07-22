import { describe, it, expect, vi } from "vitest";
import { LeaseRenewalLoop } from "./lease-renewal-loop";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { InMemoryLeaseRepository } from "../infrastructure/in-memory/in-memory-lease-repository";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { parseAgentId, parseInstanceId, parseProjectId } from "@contracts/ids";

const INSTANCE = parseInstanceId("inst-A");

function setup(ttlMs = 30_000) {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const repo = new InMemoryLeaseRepository();
  const service = new OrchestratorLeaseService(repo, clock, ids, audit, ttlMs);
  return { clock, ids, audit, repo, service };
}

describe("LeaseRenewalLoop (M1.6: heartbeat keeps epoch stable)", () => {
  it("renews on each tick WITHOUT advancing the fencing token (epoch stable)", async () => {
    const { service } = setup();
    const lease = await service.acquireOrchestrator(parseProjectId("p"), parseAgentId("p:o"), INSTANCE);
    const loop = new LeaseRenewalLoop(service);
    loop.start(lease, 1000);
    await loop.tick();
    expect(loop.currentLease?.fencingToken).toBe(lease.fencingToken);
    await loop.tick();
    expect(loop.currentLease?.fencingToken).toBe(lease.fencingToken);
    loop.stop();
    expect(loop.isActive).toBe(false);
  });

  it("renews on the interval timer, keeping the token stable", async () => {
    vi.useFakeTimers();
    const { service } = setup();
    const lease = await service.acquireOrchestrator(parseProjectId("p"), parseAgentId("p:o"), INSTANCE);
    const loop = new LeaseRenewalLoop(service);
    loop.start(lease, 1000);
    const before = loop.currentLease!.fencingToken;
    await vi.advanceTimersByTimeAsync(1000);
    expect(loop.currentLease!.fencingToken).toBe(before);
    loop.stop();
    vi.useRealTimers();
  });

  it("marks the lease stale and stops when renewal fails (expired)", async () => {
    const ttlMs = 1000;
    const { clock, service } = setup(ttlMs);
    const lease = await service.acquireOrchestrator(parseProjectId("p"), parseAgentId("p:o"), INSTANCE);
    let staleLease: unknown = null;
    const loop = new LeaseRenewalLoop(service, {
      onStale: (l) => {
        staleLease = l;
      },
    });
    loop.start(lease, 1000);
    clock.advance(ttlMs + 1);
    await loop.tick();
    expect(loop.isStale).toBe(true);
    expect(loop.isActive).toBe(false);
    expect(staleLease).not.toBeNull();
  });

  it("starts and stops cleanly", async () => {
    const { service } = setup();
    const lease = await service.acquireOrchestrator(parseProjectId("p"), parseAgentId("p:o"), INSTANCE);
    const loop = new LeaseRenewalLoop(service);
    loop.start(lease, 1000);
    expect(loop.isActive).toBe(true);
    loop.stop();
    expect(loop.isActive).toBe(false);
  });
});
