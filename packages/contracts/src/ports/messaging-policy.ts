import type { AgentId, PersonaId, ProjectId } from "../ids";
import type { AgentRole } from "../agents";
import type { PersonaRole, CommunicationPermissions } from "../persona";
import type { MessageType } from "../messages";

/**
 * §14.3 stable reason codes for a rejected specialist-to-specialist message.
 * Surfaced in the structured {@link MessageReceipt.reason} field so external
 * consumers (and WB-0033's threat layer) can branch on the exact failure.
 */
export type MessagingDenyReason =
  /** Sender and recipient belong to different projects. */
  | "CROSS_PROJECT"
  /** The authenticated sender persona's `communication.canMessageAgents` is false. */
  | "SENDER_PERSONA_DENIED"
  /** The recipient's role is not in the sender persona's `allowedRecipientRoles`. */
  | "RECIPIENT_ROLE_DENIED"
  /** The project policy `allowSpecialistMessaging` is false. */
  | "PROJECT_POLICY_DENIED"
  /** The message type is a privileged control type (owned by WB-0033). */
  | "PRIVILEGED_MESSAGE_DENIED"
  /** The authenticated principal does not match the message `from` identity. */
  | "PRINCIPAL_MISMATCH";

/**
 * Payload the policy evaluates. Carries the authenticated sender principal
 * (never the message `from` field), the resolved sender/recipient personas and
 * roles, the project policy flag, and the message type. The broker Message
 * Router builds this from the authenticated connection context and the
 * registered agent/sender records — the policy stays storage-agnostic.
 */
export interface MessagingAuthorizationRequest {
  /** Authenticated sender principal (broker-derived, not from the message). */
  sender: {
    agentId: AgentId;
    projectId: ProjectId;
    personaId: PersonaId;
    /** Resolved persona of the sender agent. */
    persona: PersonaDefinitionLike;
    /** The role the sender agent was registered with. */
    role: AgentRole;
  };
  /** The agent the message is addressed to. */
  recipient: {
    agentId: AgentId;
    projectId: ProjectId;
    /** Resolved persona of the recipient agent. */
    persona: PersonaDefinitionLike;
    /** The role the recipient agent was registered with. */
    role: AgentRole;
  };
  /** Message type being sent (used to reject privileged control types). */
  messageType: MessageType;
  /** Resolved project policy flag for specialist messaging. */
  projectAllowsSpecialistMessaging: boolean;
}

/** Minimal persona shape the policy needs; avoids a hard import cycle with {@link PersonaDefinition}. */
export interface PersonaDefinitionLike {
  id: PersonaId;
  role: PersonaRole;
  communication?: CommunicationPermissions;
}

/** Outcome of a {@link AgentMessagingPolicy.authorize} evaluation. Deny-wins (§12.2). */
export interface MessagingAuthorizationDecision {
  allowed: boolean;
  /** Present (and stable) only when `allowed` is false. */
  reason?: MessagingDenyReason;
}

/**
 * Broker-authoritative (§17.1) §14.3 authorization for specialist-to-specialist
 * messaging. A message is allowed only when ALL of the following hold (deny-wins
 * across every rule, §12.2):
 *   (a) sender and recipient belong to the same project;
 *   (b) the authenticated sender persona's `communication.canMessageAgents` is true;
 *   (c) the recipient's role is in the sender persona's `allowedRecipientRoles`;
 *   (d) the project policy `allowSpecialistMessaging` is true;
 *   (e) the message is not a privileged control type (owned by WB-0033).
 *
 * The policy is evaluated against the authenticated principal, never the message
 * `from` field. The broker Message Router delegates here instead of inlining
 * policy in `InMemoryMessageBroker`.
 */
export interface AgentMessagingPolicy {
  authorize(request: MessagingAuthorizationRequest): Promise<MessagingAuthorizationDecision>;
}
