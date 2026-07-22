import type { AgentId, ConnectionId, ProjectId } from "../ids";
import type { AgentRole } from "../agents";
import type { OrchestratorAuth } from "../leases";

/**
 * §21 stable reason code for a rejected privileged control-plane operation.
 * Surfaced in `send`'s rejected receipt / privileged-command errors so external
 * consumers (and audit) can branch on the exact failure. The code is a stable
 * string chosen for machine consumption.
 */
export type ControlPlaneDenyReason =
  /** A principal claimed to be an orchestrator is not bound to a registered orchestrator-role agent in the project (§21 (a)). */
  | "ORCHESTRATOR_IMPERSONATION";

/**
 * The authenticated sender principal for a `send`, exactly as derived by the
 * transport/broker from the connection context — never the message `from`.
 * Only the `orchestrator` kind reaches this policy for binding; `agent`
 * principals are authorized by the broker's existing specialist-messaging
 * policy (WB-0031), which already enforces the specialist→orchestrator
 * privilege boundary (AC-1 / `PRIVILEGED_MESSAGE_DENIED`) and agent-identity
 * binding (§21 (b)/(c)).
 */
export type ControlPlaneSenderPrincipal = {
  kind: "orchestrator";
  auth: OrchestratorAuth;
};

/** Minimal registered-agent facts the policy needs to validate a principal. */
export interface ControlPlaneAgentRecord {
  agentId: AgentId;
  projectId: ProjectId;
  role: AgentRole;
  connectionId: ConnectionId | null;
  /** Connection IDs superseded by a reconnect (§20.2) — no longer authoritative. */
  supersededConnectionIds: ConnectionId[];
}

/**
 * Request to bind an orchestrator principal before a `send` is stored. Carries
 * the authenticated orchestrator principal and the resolved registered agent
 * record for its `holderAgentId` (null when the holder is not yet registered).
 */
export interface ControlMessageAuthorizationRequest {
  /** Authenticated orchestrator principal (broker/transport-derived, never the message `from`). */
  principal: ControlPlaneSenderPrincipal;
  /** The registered agent record for `auth.holderAgentId` (null when unknown). */
  senderRecord: ControlPlaneAgentRecord | null;
  messageType: string;
}

/**
 * Request to bind an orchestrator principal before a privileged broker command
 * (spawn / release / reconcile / recover / retry) executes. The command already
 * requires a valid fencing token (M5-7); this additionally binds the principal
 * to a registered orchestrator-role agent in the project so a specialist cannot
 * forge an orchestrator identity (§21).
 */
export interface OrchestratorCommandAuthorizationRequest {
  auth: OrchestratorAuth;
  /** The registered agent record for `auth.holderAgentId` (null when unknown). */
  orchestratorRecord: ControlPlaneAgentRecord | null;
}

/** Outcome of a control-plane authorization. Deny-wins. */
export interface ControlPlaneDecision {
  allowed: boolean;
  /** Present (and stable) only when `allowed` is false. */
  reason?: ControlPlaneDenyReason;
}

/**
 * Broker-authoritative (§17.1) control-plane privilege boundary (WB-0033).
 *
 * This component owns the orchestrator identity-binding edge that ordinary
 * specialist-to-specialist messaging (WB-0031 / `AgentMessagingPolicy`) and the
 * existing `send` flow do not: it guarantees that a principal claiming to be an
 * orchestrator is in fact bound to a registered `role: 'orchestrator'` agent in
 * the project, mitigating the §21 (a) threat (specialist impersonating
 * orchestrator) — and that privileged broker commands (spawn / release /
 * reconcile / recover / retry) are issued only by such a bound orchestrator, on
 * top of the fencing token already required by M5-7.
 *
 * Agent-identity binding (§21 (b)), message replay (§21 (c)), and the
 * specialist→orchestrator privilege boundary (AC-1 / `PRIVILEGED_MESSAGE_DENIED`)
 * remain owned by the broker's existing specialist-messaging policy and send
 * flow; this policy adds only the orchestrator-binding layer. All checks are
 * performed against the authenticated principal, never the message `from`.
 */
export interface ControlPlanePolicy {
  /**
   * Bind an orchestrator principal before a `send` is stored. Ensures the
   * `holderAgentId` resolves to a registered `role: 'orchestrator'` agent in the
   * principal's project. A holder with no record is permitted — a valid fencing
   * token (checked by the caller) already proves lease ownership and the
   * orchestrator record is materialized by `authenticate()`/spawn.
   */
  authorizeControlMessage(
    request: ControlMessageAuthorizationRequest,
  ): Promise<ControlPlaneDecision>;

  /**
   * Bind an orchestrator principal before a privileged command executes.
   * Ensures the `holderAgentId` resolves to a registered
   * `role: 'orchestrator'` agent in the command's project (so a specialist
   * cannot forge an orchestrator identity), on top of the fencing token already
   * required by `requireFencing`. A holder with no record is permitted for the
   * same reason as above.
   */
  authorizeOrchestratorCommand(
    request: OrchestratorCommandAuthorizationRequest,
  ): Promise<ControlPlaneDecision>;
}
