import type {
  AgentMessagingPolicy,
  MessagingAuthorizationDecision,
  MessagingAuthorizationRequest,
  MessagingDenyReason,
} from "@contracts/ports/messaging-policy";

/**
 * Message types treated as privileged control messages. These are NOT ordinary
 * specialist traffic and are always denied by the M6-0 policy; deeper
 * privileged control-message rejection + §21 security-threat handling is owned
 * by WB-0033. The `control` type is the canonical privileged message and is
 * rejected here so the reason code `PRIVILEGED_MESSAGE_DENIED` is reachable.
 */
const PRIVILEGED_MESSAGE_TYPES: ReadonlySet<string> = new Set(["control"]);

/**
 * Broker-authoritative (§17.1) implementation of {@link AgentMessagingPolicy}.
 *
 * Enforces §14.3 for specialist-to-specialist messaging. All checks are
 * deny-wins (§12.2): a single failing condition denies the message. Conditions
 * are evaluated in a fixed priority order so a stable, machine-readable reason
 * code is produced for every rejection (important for external consumers and
 * WB-0033's threat layer).
 *
 * Authorization is performed against the authenticated sender principal carried
 * in the request — never the message `from` field.
 */
export class BrokerAgentMessagingPolicy implements AgentMessagingPolicy {
  async authorize(
    request: MessagingAuthorizationRequest,
  ): Promise<MessagingAuthorizationDecision> {
    const denial = this.evaluate(request);
    if (denial) {
      return { allowed: false, reason: denial };
    }
    return { allowed: true };
  }

  /**
   * Returns the first failing condition (deny-wins), or undefined when all
   * §14.3 conditions pass. Order encodes priority for stable reason codes:
   * principal integrity -> same project -> sender persona -> recipient role ->
   * project policy -> privileged type.
   */
  private evaluate(
    request: MessagingAuthorizationRequest,
  ): MessagingDenyReason | undefined {
    const { sender, recipient, messageType, projectAllowsSpecialistMessaging } = request;

    // (e) privileged control type — rejected regardless of other conditions.
    if (PRIVILEGED_MESSAGE_TYPES.has(messageType)) {
      return "PRIVILEGED_MESSAGE_DENIED";
    }

    // (a) cross-project: sender and recipient must share a project.
    if (sender.projectId !== recipient.projectId) {
      return "CROSS_PROJECT";
    }

    // (b) sender persona must be allowed to message agents at all.
    if (!sender.persona.communication?.canMessageAgents) {
      return "SENDER_PERSONA_DENIED";
    }

    // (c) generic recipient-role restriction from the sender persona.
    const allowedRoles = sender.persona.communication?.allowedRecipientRoles;
    if (allowedRoles && allowedRoles.length > 0 && !allowedRoles.includes(recipient.persona.role)) {
      return "RECIPIENT_ROLE_DENIED";
    }

    // (d) project policy flag.
    if (!projectAllowsSpecialistMessaging) {
      return "PROJECT_POLICY_DENIED";
    }

    return undefined;
  }
}
