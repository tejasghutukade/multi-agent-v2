import type { AgentId, InstanceId, LeaseId, ProjectId } from "@contracts/ids";
import { parseLeaseId } from "@contracts/ids";
import type { ControlPlaneLeaseKind, OrchestratorAuth, OrchestratorLease } from "@contracts/leases";
import { ORCHESTRATOR_LEASE_DEFAULT_TTL_MS } from "@contracts/leases";
import type { Clock } from "@contracts/ports/clock";
import type { IdGenerator } from "@contracts/ports/id-generator";
import type { AuditLogger } from "@contracts/ports/audit-logger";
import type { LeaseRepository } from "@contracts/ports/lease-repository";
import type { LeaseService } from "@contracts/ports/lease";
import type { SystemEvent } from "@contracts/events";
import { EventType } from "@contracts/events";
import {
  InstanceMismatchError,
  InvalidFencingTokenError,
  OrchestratorLeaseConflictError,
  OrchestratorLeaseExpiredError,
} from "@contracts/errors";

function addMs(iso: string, ms: number): string {
  return new Date(new Date(iso).getTime() + ms).toISOString();
}

function isLeaseExpired(lease: OrchestratorLease, now: string): boolean {
  return new Date(lease.expiresAt).getTime() <= new Date(now).getTime();
}

export class OrchestratorLeaseService implements LeaseService {
  constructor(
    private readonly leases: LeaseRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly audit: AuditLogger,
    private readonly ttlMs: number = ORCHESTRATOR_LEASE_DEFAULT_TTL_MS,
  ) {}

  /**
   * Serializes transactions on this service instance so concurrent
   * same-instance calls (e.g. a heartbeat renew racing a validate) never nest
   * BEGIN on a single DatabaseSync connection. Cross-instance atomicity is
   * still provided by the database lock (BEGIN IMMEDIATE) on separate
   * connections.
   */
  private txChain: Promise<void> = Promise.resolve();

  private runInTx<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.txChain.then(() => this.leases.transaction(fn));
    this.txChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async acquireOrchestrator(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
  ): Promise<OrchestratorLease> {
    return this.acquire(projectId, holderAgentId, holderInstanceId, "orchestrator");
  }

  async acquireStageRouter(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
  ): Promise<OrchestratorLease> {
    return this.acquire(projectId, holderAgentId, holderInstanceId, "stage_router");
  }

  /**
   * The fencing token is an ownership epoch: it increments only on a fresh
   * acquire or a takeover (expired or explicit). A re-acquire by the SAME
   * instance is treated as an ordinary heartbeat renewal (expiry extended,
   * token unchanged). A re-acquire by a DIFFERENT instance conflicts.
   * Exclusivity is per `(projectId, kind)`.
   */
  private async acquire(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
    kind: ControlPlaneLeaseKind,
  ): Promise<OrchestratorLease> {
    return this.runInTx(async () => {
      const existing = await this.leases.findActiveByProjectAndKind(projectId, kind);
      const now = this.clock.now();
      if (!existing) {
        const lease = this.makeLease(projectId, kind, holderAgentId, holderInstanceId, 1, now);
        await this.leases.save(lease);
        await this.auditAcquired(projectId, holderAgentId, lease, false);
        return lease;
      }
      if (isLeaseExpired(existing, now)) {
        await this.leases.remove(existing.leaseId);
        const lease = this.makeLease(
          projectId,
          kind,
          holderAgentId,
          holderInstanceId,
          existing.fencingToken + 1,
          now,
        );
        await this.leases.save(lease);
        await this.auditAcquired(projectId, holderAgentId, lease, false);
        await this.auditTokenRotated(projectId, holderAgentId, existing.fencingToken, lease.fencingToken);
        return lease;
      }
      if (existing.agentId !== holderAgentId || existing.instanceId !== holderInstanceId) {
        await this.audit.record(
          this.makeEvent(projectId, existing.agentId, EventType.OrchestratorLeaseConflict, {
            holder: existing.agentId,
            holderInstance: existing.instanceId,
            kind,
          }),
        );
        throw new OrchestratorLeaseConflictError(projectId, existing.agentId);
      }
      const renewed: OrchestratorLease = { ...existing, expiresAt: addMs(now, this.ttlMs) };
      await this.leases.save(renewed);
      return renewed;
    });
  }

  async renew(leaseId: LeaseId, fencingToken: number, holderInstanceId: InstanceId): Promise<OrchestratorLease> {
    return this.runInTx(async () => {
      const lease = await this.leases.findById(leaseId);
      if (!lease) {
        throw new OrchestratorLeaseExpiredError(leaseId);
      }
      const now = this.clock.now();
      if (isLeaseExpired(lease, now)) {
        throw new OrchestratorLeaseExpiredError(leaseId);
      }
      if (lease.instanceId !== holderInstanceId) {
        throw new InstanceMismatchError(lease.instanceId, holderInstanceId);
      }
      if (lease.fencingToken !== fencingToken) {
        throw new InvalidFencingTokenError(lease.fencingToken, fencingToken);
      }
      const renewed: OrchestratorLease = { ...lease, expiresAt: addMs(now, this.ttlMs) };
      await this.leases.save(renewed);
      return renewed;
    });
  }

  async release(leaseId: LeaseId, fencingToken: number, holderInstanceId: InstanceId): Promise<void> {
    return this.runInTx(async () => {
      const lease = await this.leases.findById(leaseId);
      if (!lease) return;
      if (lease.instanceId !== holderInstanceId) {
        throw new InstanceMismatchError(lease.instanceId, holderInstanceId);
      }
      if (lease.fencingToken !== fencingToken) {
        throw new InvalidFencingTokenError(lease.fencingToken, fencingToken);
      }
      await this.leases.remove(leaseId);
      await this.audit.record(
        this.makeEvent(lease.projectId, lease.agentId, EventType.OrchestratorLeaseReleased, {
          kind: lease.kind,
        }),
      );
    });
  }

  /**
   * Explicit ownership takeover: fences whatever currently holds the lease
   * slot (even if still valid) and starts a new epoch. Use for
   * operator-initiated failover.
   */
  async takeover(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
    kind: ControlPlaneLeaseKind = "orchestrator",
  ): Promise<OrchestratorLease> {
    return this.runInTx(async () => {
      const existing = await this.leases.findActiveByProjectAndKind(projectId, kind);
      const now = this.clock.now();
      if (existing) {
        await this.leases.remove(existing.leaseId);
      }
      const token = existing ? existing.fencingToken + 1 : 1;
      const lease = this.makeLease(projectId, kind, holderAgentId, holderInstanceId, token, now);
      await this.leases.save(lease);
      await this.audit.record(
        this.makeEvent(projectId, holderAgentId, EventType.OrchestratorLeaseConflict, {
          reason: "takeover",
          fencingToken: token,
          kind,
        }),
      );
      if (existing) {
        await this.auditTokenRotated(projectId, holderAgentId, existing.fencingToken, token);
      }
      return lease;
    });
  }

  async getCurrentLease(
    projectId: ProjectId,
    kind: ControlPlaneLeaseKind = "orchestrator",
  ): Promise<OrchestratorLease | null> {
    return this.leases.findActiveByProjectAndKind(projectId, kind);
  }

  /**
   * Removes a lease that has passed its TTL and returns it. Used by a sweeper
   * (or lazily on validation) to fence a stale holder so a new holder can take
   * over. Returns null when there is no expired lease to sweep.
   */
  async sweepStale(
    projectId: ProjectId,
    kind: ControlPlaneLeaseKind = "orchestrator",
  ): Promise<OrchestratorLease | null> {
    const lease = await this.leases.findActiveByProjectAndKind(projectId, kind);
    if (lease && isLeaseExpired(lease, this.clock.now())) {
      await this.leases.remove(lease.leaseId);
      await this.audit.record(
        this.makeEvent(projectId, lease.agentId, EventType.OrchestratorLeaseConflict, {
          reason: "stale",
          fencingToken: lease.fencingToken,
          kind,
        }),
      );
      return lease;
    }
    return null;
  }

  async validate(input: OrchestratorAuth): Promise<boolean> {
    return this.runInTx(async () => {
      const kind = input.kind ?? "orchestrator";
      const lease = await this.leases.findActiveByProjectAndKind(input.projectId, kind);
      if (!lease) return false;
      if (isLeaseExpired(lease, this.clock.now())) return false;
      if (lease.agentId !== input.holderAgentId) return false;
      if (lease.instanceId !== input.holderInstanceId) return false;
      if (lease.fencingToken !== input.fencingToken) return false;
      return true;
    });
  }

  private makeLease(
    projectId: ProjectId,
    kind: ControlPlaneLeaseKind,
    agentId: AgentId,
    instanceId: InstanceId,
    fencingToken: number,
    now: string,
  ): OrchestratorLease {
    return {
      leaseId: parseLeaseId(this.ids.generate("lease")),
      projectId,
      kind,
      agentId,
      instanceId,
      fencingToken,
      expiresAt: addMs(now, this.ttlMs),
    };
  }

  private async auditTokenRotated(
    projectId: ProjectId,
    agentId: AgentId,
    previousToken: number,
    token: number,
  ): Promise<void> {
    await this.audit.record(
      this.makeEvent(projectId, agentId, EventType.OrchestratorLeaseTokenRotated, {
        previousToken,
        fencingToken: token,
      }),
    );
  }

  private async auditAcquired(
    projectId: ProjectId,
    agentId: AgentId,
    lease: OrchestratorLease,
    renewed: boolean,
  ): Promise<void> {
    await this.audit.record(
      this.makeEvent(projectId, agentId, EventType.OrchestratorLeaseAcquired, {
        fencingToken: lease.fencingToken,
        instanceId: lease.instanceId,
        kind: lease.kind,
        renewed,
      }),
    );
  }

  private makeEvent(
    projectId: ProjectId,
    agentId: AgentId,
    type: string,
    payload: Record<string, unknown>,
  ): SystemEvent {
    const event: SystemEvent = {
      eventId: this.ids.generate("evt"),
      sequence: 0,
      projectId,
      type,
      payload,
      occurredAt: this.clock.now(),
    };
    event.agentId = agentId;
    return event;
  }
}
