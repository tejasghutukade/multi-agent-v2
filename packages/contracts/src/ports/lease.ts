import type { AgentId, InstanceId, LeaseId, ProjectId } from "../ids";
import type { ControlPlaneLeaseKind, OrchestratorAuth, OrchestratorLease } from "../leases";

/**
 * The slice of lease behaviour the rest of the system depends on. The concrete
 * `OrchestratorLeaseService` implements this; callers (e.g. the Broker) depend
 * on the interface so they can be tested with fakes and so the fencing rules
 * stay in one place.
 *
 * Fencing rules (Milestone 1.6):
 * - `fencingToken` is an ownership epoch; it changes only on acquire / takeover.
 * - `renew` extends `expiresAt` WITHOUT changing the token (heartbeat).
 * - The lease is bound to `instanceId`; a renewal/takeover from a different
 *   instance is rejected (see InstanceMismatchError) rather than silently
 *   succeeding.
 * - `validate` takes the full authenticated principal, never a bare token.
 * - Exclusivity is per `(projectId, kind)` — orchestrator and stage_router
 *   slots may both be live in one project.
 */
export interface LeaseService {
  acquireOrchestrator(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
  ): Promise<OrchestratorLease>;
  acquireStageRouter(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
  ): Promise<OrchestratorLease>;
  renew(leaseId: LeaseId, fencingToken: number, holderInstanceId: InstanceId): Promise<OrchestratorLease>;
  release(leaseId: LeaseId, fencingToken: number, holderInstanceId: InstanceId): Promise<void>;
  takeover(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
    kind?: ControlPlaneLeaseKind,
  ): Promise<OrchestratorLease>;
  validate(input: OrchestratorAuth): Promise<boolean>;
  getCurrentLease(
    projectId: ProjectId,
    kind?: ControlPlaneLeaseKind,
  ): Promise<OrchestratorLease | null>;
}
