import type { AgentId, ConnectionId, ProjectId } from "../ids";
import type { AgentRole } from "../agents";
import type { ControlPlaneLeaseKind, OrchestratorAuth } from "../leases";

/**
 * §21 stable reason code for a rejected privileged control-plane operation.
 * Surfaced in `send`'s rejected receipt / privileged-command errors so external
 * consumers (and audit) can branch on the exact failure. The code is a stable
 * string chosen for machine consumption.
 */
export type ControlPlaneDenyReason =
  /** A principal claimed to be a privileged router is not bound to a matching-role agent in the project (§21 (a)). */
  | "ORCHESTRATOR_IMPERSONATION";

/**
 * The authenticated sender principal for a `send`, exactly as derived by the
 * transport/broker from the connection context — never the message `from`.
 * Privileged router kinds reach this policy for binding; `agent` principals
 * are authorized by the broker's existing specialist-messaging policy
 * (WB-0031), which already enforces the specialist→orchestrator privilege
 * boundary (AC-1 / `PRIVILEGED_MESSAGE_DENIED`) and agent-identity binding
 * (§21 (b)/(c)).
 */
export type ControlPlaneSenderPrincipal =
  | { kind: "orchestrator"; auth: OrchestratorAuth }
  | { kind: "stage_router"; auth: OrchestratorAuth };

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
 * Request to bind a privileged router principal before a `send` is stored.
 * Carries the authenticated principal and the resolved registered agent record
 * for its `holderAgentId` (null when the holder is not yet registered).
 */
export interface ControlMessageAuthorizationRequest {
  /** Authenticated router principal (broker/transport-derived, never the message `from`). */
  principal: ControlPlaneSenderPrincipal;
  /** The registered agent record for `auth.holderAgentId` (null when unknown). */
  senderRecord: ControlPlaneAgentRecord | null;
  messageType: string;
}

/**
 * Request to bind a privileged router principal before a privileged broker
 * command (spawn / release / reconcile / recover / retry) executes. The command
 * already requires a valid fencing token (M5-7); this additionally binds the
 * principal to a registered agent whose role matches the auth lease kind (§21).
 */
export interface OrchestratorCommandAuthorizationRequest {
  auth: OrchestratorAuth;
  /** Expected role for this command (defaults to auth.kind). */
  expectedRole?: ControlPlaneLeaseKind;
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
 * This component owns the router identity-binding edge that ordinary
 * specialist-to-specialist messaging (WB-0031 / `AgentMessagingPolicy`) and the
 * existing `send` flow do not: it guarantees that a principal claiming to be a
 * privileged router is in fact bound to a registered agent with the matching
 * role in the project, mitigating the §21 (a) threat (specialist impersonating
 * orchestrator/stage_router) — and that privileged broker commands are issued
 * only by such a bound principal, on top of the fencing token already required
 * by M5-7.
 *
 * Agent-identity binding (§21 (b)), message replay (§21 (c)), and the
 * specialist→orchestrator privilege boundary (AC-1 / `PRIVILEGED_MESSAGE_DENIED`)
 * remain owned by the broker's existing specialist-messaging policy and send
 * flow; this policy adds only the router-binding layer. All checks are
 * performed against the authenticated principal, never the message `from`.
 */
export interface ControlPlanePolicy {
  /**
   * Bind a privileged router principal before a `send` is stored. Ensures the
   * `holderAgentId` resolves to a registered agent whose role matches the
   * principal kind. A holder with no record is permitted — a valid fencing
   * token (checked by the caller) already proves lease ownership and the
   * router record is materialized by `authenticate()`/spawn.
   */
  authorizeControlMessage(
    request: ControlMessageAuthorizationRequest,
  ): Promise<ControlPlaneDecision>;

  /**
   * Bind a privileged router principal before a privileged command executes.
   * Ensures the `holderAgentId` resolves to a registered agent whose role
   * matches `expectedRole` / `auth.kind` (so a specialist cannot forge a
   * router identity), on top of the fencing token already required by
   * `requireFencing`. A holder with no record is permitted for the same reason
   * as above.
   */
  authorizeOrchestratorCommand(
    request: OrchestratorCommandAuthorizationRequest,
  ): Promise<ControlPlaneDecision>;
}
