import type { AgentId, InstanceId, LeaseId, ProjectId } from "./ids";

/**
 * Which control-plane lease slot a holder occupies. Exclusivity and fencing
 * are per `(projectId, kind)` — an orchestrator and a stage_router may both
 * hold live leases in the same project.
 */
export type ControlPlaneLeaseKind = "orchestrator" | "stage_router";

/**
 * A durable control-plane lease (orchestrator or stage_router slot).
 *
 * Fencing model (Milestone 1.6):
 * - `fencingToken` is an OWNERSHIP EPOCH. It increments ONLY when a lease is
 *   freshly acquired, taken over after expiry, or explicitly taken over. An
 *   ordinary heartbeat renewal extends `expiresAt` WITHOUT changing the token,
 *   so the token stays stable for the lifetime of a healthy holder.
 * - `instanceId` binds the lease to a concrete PROCESS INSTANCE (or
 *   authenticated connection). A second process that reuses the same logical
 *   `agentId` must not silently renew the old process's lease; it either
 *   conflicts or explicitly takes over and fences the old instance.
 * - `kind` selects the lease slot; same-kind conflicts still throw.
 */
export interface OrchestratorLease {
  leaseId: LeaseId;
  projectId: ProjectId;
  kind: ControlPlaneLeaseKind;
  agentId: AgentId;
  instanceId: InstanceId;
  fencingToken: number;
  expiresAt: string;
}

/** How to release a specialist: immediate abort, graceful settle, or forced abort with diagnostics. */
export type ReleaseMode = "immediate" | "graceful" | "forced";

/**
 * The authenticated identity of a privileged router principal (orchestrator or
 * stage_router). Passed by the caller for direct (in-process) use, and derived
 * from the broker connection context for transport clients. The broker MUST
 * validate this, never trust a caller-supplied identity embedded in a command
 * payload.
 */
export interface OrchestratorAuth {
  projectId: ProjectId;
  /** Defaults to "orchestrator" when omitted (legacy callers). */
  kind?: ControlPlaneLeaseKind;
  holderAgentId: AgentId;
  holderInstanceId: InstanceId;
  fencingToken: number;
}

export const ORCHESTRATOR_LEASE_DEFAULT_TTL_MS = 30_000;

/**
 * How often a healthy orchestrator renews its lease. Must be comfortably
 * smaller than the TTL so a single missed renewal does not expire the lease.
 */
export const ORCHESTRATOR_LEASE_RENEWAL_DEFAULT_MS = 10_000;
