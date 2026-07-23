import type {
  ControlMessageAuthorizationRequest,
  ControlPlaneAgentRecord,
  ControlPlaneDecision,
  ControlPlaneDenyReason,
  ControlPlanePolicy,
  OrchestratorCommandAuthorizationRequest,
} from "@contracts/ports/control-plane-policy";
import type { ControlPlaneLeaseKind } from "@contracts/leases";

/**
 * Broker-authoritative (§17.1) control-plane privilege boundary (WB-0033, §21).
 *
 * Owns the router identity-binding edge: a principal claiming to be a
 * privileged router must be bound to a registered agent whose role matches the
 * lease kind (`orchestrator` or `stage_router`) in the project. This closes the
 * §21 (a) gap — a specialist cannot forge a router identity to drive
 * control-plane operations or privileged commands — on top of the fencing token
 * already required by M5-7.
 *
 * Agent-identity binding (§21 (b)), message replay (§21 (c)), and the
 * specialist→orchestrator privilege boundary (AC-1 / `PRIVILEGED_MESSAGE_DENIED`)
 * are enforced by the broker's existing specialist-messaging policy and send
 * flow; this policy adds only the router-binding layer. All checks run against
 * the authenticated principal, never the message `from` field.
 */
export class BrokerControlPlanePolicy implements ControlPlanePolicy {
  async authorizeControlMessage(
    request: ControlMessageAuthorizationRequest,
  ): Promise<ControlPlaneDecision> {
    if (request.principal.kind !== "orchestrator" && request.principal.kind !== "stage_router") {
      return { allowed: true };
    }
    const expectedRole = request.principal.kind;
    return this.bindRouter(
      request.senderRecord,
      request.principal.auth.projectId,
      expectedRole,
    );
  }

  async authorizeOrchestratorCommand(
    request: OrchestratorCommandAuthorizationRequest,
  ): Promise<ControlPlaneDecision> {
    const expectedRole = request.expectedRole ?? request.auth.kind ?? "orchestrator";
    return this.bindRouter(request.orchestratorRecord, request.auth.projectId, expectedRole);
  }

  /**
   * §21 (a): a privileged router principal is allowed only when its holder
   * resolves to a registered agent whose role matches `expectedRole` in the
   * principal's project. A holder with no record is permitted — a valid fencing
   * token (checked by the caller) already proves lease ownership, and the
   * router record is materialized by `authenticate()`/spawn. A holder
   * registered as a specialist (or wrong router role), or in a different
   * project, is rejected as an impersonation attempt.
   */
  private bindRouter(
    record: ControlPlaneAgentRecord | null,
    projectId: ControlPlaneAgentRecord["projectId"],
    expectedRole: ControlPlaneLeaseKind,
  ): ControlPlaneDecision {
    if (!record) return { allowed: true };
    if (record.role !== expectedRole) {
      return this.deny("ORCHESTRATOR_IMPERSONATION");
    }
    if (record.projectId !== projectId) {
      return this.deny("ORCHESTRATOR_IMPERSONATION");
    }
    return { allowed: true };
  }

  private deny(reason: ControlPlaneDenyReason): ControlPlaneDecision {
    return { allowed: false, reason };
  }
}
