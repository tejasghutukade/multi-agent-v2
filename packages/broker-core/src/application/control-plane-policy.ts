import type {
  ControlMessageAuthorizationRequest,
  ControlPlaneAgentRecord,
  ControlPlaneDecision,
  ControlPlaneDenyReason,
  ControlPlanePolicy,
  OrchestratorCommandAuthorizationRequest,
} from "@contracts/ports/control-plane-policy";

/**
 * Broker-authoritative (§17.1) control-plane privilege boundary (WB-0033, §21).
 *
 * Owns the orchestrator identity-binding edge: a principal claiming to be an
 * orchestrator must be bound to a registered `role: 'orchestrator'` agent in
 * the project. This closes the §21 (a) gap — a specialist cannot forge an
 * orchestrator identity to drive control-plane operations or privileged
 * commands — on top of the fencing token already required by M5-7.
 *
 * Agent-identity binding (§21 (b)), message replay (§21 (c)), and the
 * specialist→orchestrator privilege boundary (AC-1 / `PRIVILEGED_MESSAGE_DENIED`)
 * are enforced by the broker's existing specialist-messaging policy and send
 * flow; this policy adds only the orchestrator-binding layer. All checks run
 * against the authenticated principal, never the message `from` field.
 */
export class BrokerControlPlanePolicy implements ControlPlanePolicy {
  async authorizeControlMessage(
    request: ControlMessageAuthorizationRequest,
  ): Promise<ControlPlaneDecision> {
    // Only orchestrator principals reach this policy for binding (the broker
    // routes agent principals to the specialist-messaging policy instead).
    if (request.principal.kind !== "orchestrator") {
      return { allowed: true };
    }
    return this.bindOrchestrator(request.senderRecord, request.principal.auth.projectId);
  }

  async authorizeOrchestratorCommand(
    request: OrchestratorCommandAuthorizationRequest,
  ): Promise<ControlPlaneDecision> {
    return this.bindOrchestrator(request.orchestratorRecord, request.auth.projectId);
  }

  /**
   * §21 (a): an orchestrator principal is allowed only when its holder resolves
   * to a registered `role: 'orchestrator'` agent in the principal's project. A
   * holder with no record is permitted — a valid fencing token (checked by the
   * caller) already proves lease ownership, and the orchestrator record is
   * materialized by `authenticate()`/spawn. A holder registered as a specialist,
   * or in a different project, is rejected as an impersonation attempt.
   */
  private bindOrchestrator(
    record: ControlPlaneAgentRecord | null,
    projectId: ControlPlaneAgentRecord["projectId"],
  ): ControlPlaneDecision {
    if (!record) return { allowed: true };
    if (record.role !== "orchestrator") {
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
