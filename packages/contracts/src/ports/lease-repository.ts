import type { LeaseId, ProjectId } from "../ids";
import type { ControlPlaneLeaseKind, OrchestratorLease } from "../leases";

/**
 * Low-level durable store for leases. Implementations must make the
 * read-modify-write sequences performed inside `transaction` atomic (SQLite:
 * BEGIN IMMEDIATE; in-memory: a serialized async mutex). The fencing state
 * machine lives in the service and runs inside `transaction` so concurrent
 * acquire/renew/takeover calls cannot interleave.
 */
export interface LeaseRepository {
  save(lease: OrchestratorLease): Promise<void>;
  findActiveByProjectAndKind(
    projectId: ProjectId,
    kind: ControlPlaneLeaseKind,
  ): Promise<OrchestratorLease | null>;
  findById(leaseId: LeaseId): Promise<OrchestratorLease | null>;
  remove(leaseId: LeaseId): Promise<void>;
  /** Runs `fn` atomically; concurrent transactions are serialized. */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
}
