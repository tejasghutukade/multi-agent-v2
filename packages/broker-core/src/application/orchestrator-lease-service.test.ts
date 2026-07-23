import { describe, it, expect } from "vitest";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { InMemoryLeaseRepository } from "../infrastructure/in-memory/in-memory-lease-repository";
import { parseAgentId, parseInstanceId, parseLeaseId, parseProjectId } from "@contracts/ids";
import {
  InstanceMismatchError,
  InvalidFencingTokenError,
  OrchestratorLeaseConflictError,
  OrchestratorLeaseExpiredError,
} from "@contracts/errors";

const INSTANCE_A = parseInstanceId("inst-A");
const INSTANCE_B = parseInstanceId("inst-B");

function setup(ttlMs = 30_000) {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const repo = new InMemoryLeaseRepository();
  const service = new OrchestratorLeaseService(repo, clock, ids, audit, ttlMs);
  return { clock, ids, audit, repo, service };
}

describe("OrchestratorLeaseService (M1.6 epoch + instance)", () => {
  it("acquires a lease with fencing token 1", async () => {
    const { service } = setup();
    const lease = await service.acquireOrchestrator(parseProjectId("p"), parseAgentId("p:o"), INSTANCE_A);
    expect(lease.fencingToken).toBe(1);
    expect(lease.instanceId).toBe(INSTANCE_A);
  });

  it("renewal (same instance) keeps the fencing token stable (epoch unchanged)", async () => {
    const { service } = setup();
    const projectId = parseProjectId("p");
    const first = await service.acquireOrchestrator(projectId, parseAgentId("p:o"), INSTANCE_A);
    // A re-acquire by the SAME instance is a heartbeat renew, not a new epoch.
    const second = await service.acquireOrchestrator(projectId, parseAgentId("p:o"), INSTANCE_A);
    expect(second.fencingToken).toBe(first.fencingToken);
    expect(second.instanceId).toBe(INSTANCE_A);
  });

  it("rejects a second instance with the same agent id (conflict, not silent renew)", async () => {
    const { service } = setup();
    const projectId = parseProjectId("p");
    await service.acquireOrchestrator(projectId, parseAgentId("p:o"), INSTANCE_A);
    await expect(
      service.acquireOrchestrator(projectId, parseAgentId("p:o"), INSTANCE_B),
    ).rejects.toBeInstanceOf(OrchestratorLeaseConflictError);
  });

  it("rejects a superseded fencing token after a takeover", async () => {
    const { service } = setup();
    const projectId = parseProjectId("p");
    const first = await service.acquireOrchestrator(projectId, parseAgentId("p:o"), INSTANCE_A);
    // A takeover bumps the epoch; the old token is now fenced.
    await service.takeover(projectId, parseAgentId("new:o"), INSTANCE_B);
    expect(
      await service.validate({
        projectId,
        holderAgentId: parseAgentId("p:o"),
        holderInstanceId: INSTANCE_A,
        fencingToken: first.fencingToken,
      }),
    ).toBe(false);
  });

  it("expires the lease after the TTL and allows an expired-lease takeover that bumps the epoch", async () => {
    const ttlMs = 1000;
    const { clock, service } = setup(ttlMs);
    const projectId = parseProjectId("p");
    const first = await service.acquireOrchestrator(projectId, parseAgentId("p:o"), INSTANCE_A);
    clock.advance(ttlMs + 1);
    expect(await service.validate({
      projectId,
      holderAgentId: parseAgentId("p:o"),
      holderInstanceId: INSTANCE_A,
      fencingToken: first.fencingToken,
    })).toBe(false);
    const taken = await service.acquireOrchestrator(projectId, parseAgentId("new:o"), INSTANCE_B);
    // Token increments ONLY on takeover / new acquisition.
    expect(taken.fencingToken).toBe(first.fencingToken + 1);
    expect(taken.instanceId).toBe(INSTANCE_B);
    expect(await service.validate({
      projectId,
      holderAgentId: parseAgentId("new:o"),
      holderInstanceId: INSTANCE_B,
      fencingToken: taken.fencingToken,
    })).toBe(true);
  });

  it("explicit takeover fences the current holder and bumps the epoch", async () => {
    const { service } = setup();
    const projectId = parseProjectId("p");
    const first = await service.acquireOrchestrator(projectId, parseAgentId("p:o"), INSTANCE_A);
    const taken = await service.takeover(projectId, parseAgentId("new:o"), INSTANCE_B);
    expect(taken.fencingToken).toBe(first.fencingToken + 1);
    // The old holder is now fenced.
    expect(await service.validate({
      projectId,
      holderAgentId: parseAgentId("p:o"),
      holderInstanceId: INSTANCE_A,
      fencingToken: first.fencingToken,
    })).toBe(false);
  });

  it("rejects renew of a missing lease", async () => {
    const { service } = setup();
    await expect(service.renew(parseLeaseId("missing"), 1, INSTANCE_A)).rejects.toBeInstanceOf(
      OrchestratorLeaseExpiredError,
    );
  });

  it("rejects renew from a different instance (must not silently renew old process lease)", async () => {
    const { service } = setup();
    const lease = await service.acquireOrchestrator(parseProjectId("p"), parseAgentId("p:o"), INSTANCE_A);
    await expect(service.renew(lease.leaseId, lease.fencingToken, INSTANCE_B)).rejects.toBeInstanceOf(
      InstanceMismatchError,
    );
  });

  it("rejects renew with a wrong fencing token", async () => {
    const { service } = setup();
    const lease = await service.acquireOrchestrator(parseProjectId("p"), parseAgentId("p:o"), INSTANCE_A);
    await expect(service.renew(lease.leaseId, lease.fencingToken + 1, INSTANCE_A)).rejects.toBeInstanceOf(
      InvalidFencingTokenError,
    );
  });

  it("renew extends expiry without advancing the epoch token", async () => {
    const { service } = setup();
    const lease = await service.acquireOrchestrator(parseProjectId("p"), parseAgentId("p:o"), INSTANCE_A);
    const renewed = await service.renew(lease.leaseId, lease.fencingToken, INSTANCE_A);
    expect(renewed.fencingToken).toBe(lease.fencingToken);
    expect(renewed.instanceId).toBe(INSTANCE_A);
  });

  it("releases a held lease only with the matching instance + token", async () => {
    const { service } = setup();
    const projectId = parseProjectId("p");
    const lease = await service.acquireOrchestrator(projectId, parseAgentId("p:o"), INSTANCE_A);
    await expect(service.release(lease.leaseId, lease.fencingToken, INSTANCE_B)).rejects.toBeInstanceOf(
      InstanceMismatchError,
    );
    await service.release(lease.leaseId, lease.fencingToken, INSTANCE_A);
    expect(await service.validate({
      projectId,
      holderAgentId: parseAgentId("p:o"),
      holderInstanceId: INSTANCE_A,
      fencingToken: lease.fencingToken,
    })).toBe(false);
  });

  it("validate rejects a mismatched instance even with the right token", async () => {
    const { service } = setup();
    const projectId = parseProjectId("p");
    const lease = await service.acquireOrchestrator(projectId, parseAgentId("p:o"), INSTANCE_A);
    expect(await service.validate({
      projectId,
      holderAgentId: parseAgentId("p:o"),
      holderInstanceId: INSTANCE_B,
      fencingToken: lease.fencingToken,
    })).toBe(false);
  });

  it("returns the current lease via getCurrentLease", async () => {
    const { service } = setup();
    const lease = await service.acquireOrchestrator(parseProjectId("p"), parseAgentId("p:o"), INSTANCE_A);
    const current = await service.getCurrentLease(parseProjectId("p"));
    expect(current?.fencingToken).toBe(lease.fencingToken);
  });

  it("sweeps an expired lease and returns it", async () => {
    const ttlMs = 1000;
    const { clock, service } = setup(ttlMs);
    const lease = await service.acquireOrchestrator(parseProjectId("p"), parseAgentId("p:o"), INSTANCE_A);
    clock.advance(ttlMs + 1);
    const swept = await service.sweepStale(parseProjectId("p"));
    expect(swept?.leaseId).toBe(lease.leaseId);
    expect(await service.getCurrentLease(parseProjectId("p"))).toBeNull();
  });

  it("recovers the lease after a simulated restart (shared store, same instance)", async () => {
    const { repo, ids, audit, clock } = setup();
    const projectId = parseProjectId("p");
    const first = await new OrchestratorLeaseService(repo, clock, ids, audit).acquireOrchestrator(
      projectId,
      parseAgentId("p:o"),
      INSTANCE_A,
    );
    const recovered = await new OrchestratorLeaseService(repo, clock, ids, audit).acquireOrchestrator(
      projectId,
      parseAgentId("p:o"),
      INSTANCE_A,
    );
    // Same instance -> heartbeat renew, token stays; lease is continuous.
    expect(recovered.fencingToken).toBe(first.fencingToken);
    expect(
      await new OrchestratorLeaseService(repo, clock, ids, audit).validate({
        projectId,
        holderAgentId: parseAgentId("p:o"),
        holderInstanceId: INSTANCE_A,
        fencingToken: recovered.fencingToken,
      }),
    ).toBe(true);
  });

  it("allows orchestrator and stage_router leases to coexist in one project", async () => {
    const { service } = setup();
    const projectId = parseProjectId("p");
    const orch = await service.acquireOrchestrator(projectId, parseAgentId("p:orchestrator"), INSTANCE_A);
    const sr = await service.acquireStageRouter(projectId, parseAgentId("p:stage-router"), INSTANCE_B);
    expect(orch.kind).toBe("orchestrator");
    expect(sr.kind).toBe("stage_router");
    expect(orch.fencingToken).toBe(1);
    expect(sr.fencingToken).toBe(1);
    expect(
      await service.validate({
        projectId,
        kind: "orchestrator",
        holderAgentId: parseAgentId("p:orchestrator"),
        holderInstanceId: INSTANCE_A,
        fencingToken: orch.fencingToken,
      }),
    ).toBe(true);
    expect(
      await service.validate({
        projectId,
        kind: "stage_router",
        holderAgentId: parseAgentId("p:stage-router"),
        holderInstanceId: INSTANCE_B,
        fencingToken: sr.fencingToken,
      }),
    ).toBe(true);
  });

  it("rejects a second stage_router holder while the slot is live", async () => {
    const { service } = setup();
    const projectId = parseProjectId("p");
    await service.acquireStageRouter(projectId, parseAgentId("p:stage-router"), INSTANCE_A);
    await expect(
      service.acquireStageRouter(projectId, parseAgentId("p:stage-router-2"), INSTANCE_B),
    ).rejects.toBeInstanceOf(OrchestratorLeaseConflictError);
  });

  it("keeps fencing independent per lease kind", async () => {
    const { service } = setup();
    const projectId = parseProjectId("p");
    const orch = await service.acquireOrchestrator(projectId, parseAgentId("p:orchestrator"), INSTANCE_A);
    const sr = await service.acquireStageRouter(projectId, parseAgentId("p:stage-router"), INSTANCE_B);
    await service.takeover(projectId, parseAgentId("p:orchestrator-2"), INSTANCE_A, "orchestrator");
    expect(
      await service.validate({
        projectId,
        kind: "orchestrator",
        holderAgentId: parseAgentId("p:orchestrator"),
        holderInstanceId: INSTANCE_A,
        fencingToken: orch.fencingToken,
      }),
    ).toBe(false);
    expect(
      await service.validate({
        projectId,
        kind: "stage_router",
        holderAgentId: parseAgentId("p:stage-router"),
        holderInstanceId: INSTANCE_B,
        fencingToken: sr.fencingToken,
      }),
    ).toBe(true);
  });
});
