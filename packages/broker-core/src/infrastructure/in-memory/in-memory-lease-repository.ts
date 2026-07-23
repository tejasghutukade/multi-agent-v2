import type { LeaseId, ProjectId } from "@contracts/ids";
import type { LeaseRepository } from "@contracts/ports/lease-repository";
import type { ControlPlaneLeaseKind, OrchestratorLease } from "@contracts/leases";

export class InMemoryLeaseRepository implements LeaseRepository {
  private readonly leases = new Map<string, OrchestratorLease>();
  private lock: Promise<void> = Promise.resolve();

  async save(lease: OrchestratorLease): Promise<void> {
    this.leases.set(lease.leaseId, { ...lease });
  }

  async findActiveByProjectAndKind(
    projectId: ProjectId,
    kind: ControlPlaneLeaseKind,
  ): Promise<OrchestratorLease | null> {
    let best: OrchestratorLease | null = null;
    for (const lease of this.leases.values()) {
      if (lease.projectId !== projectId || lease.kind !== kind) continue;
      if (!best || lease.fencingToken > best.fencingToken) best = lease;
    }
    return best ? { ...best } : null;
  }

  async findById(leaseId: LeaseId): Promise<OrchestratorLease | null> {
    const found = this.leases.get(leaseId);
    return found ? { ...found } : null;
  }

  async remove(leaseId: LeaseId): Promise<void> {
    this.leases.delete(leaseId);
  }

  /**
   * Serializes transactions with a promise-chain mutex so concurrent
   * acquire/renew/takeover calls cannot interleave (mirrors the SQLite
   * BEGIN IMMEDIATE behaviour for the in-memory backend).
   */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(() => fn());
    this.lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
