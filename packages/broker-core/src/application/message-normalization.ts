import type { AgentMessage } from "@contracts/messages";
import type { AgentStatus } from "@contracts/agents";
import { MessageDeliveryRejectedError } from "@contracts/errors";

/**
 * An agent has an active turn when it is alive and not parked in an
 * idle/settled state. Idle (persistent, awaiting a task) and settled
 * (temporary, finished and awaiting release) agents have no active turn to
 * steer, so a `steer` delivery is invalid against them.
 */
export function isAgentActive(status: AgentStatus): boolean {
  return (
    status !== "idle" &&
    status !== "settled" &&
    status !== "terminated" &&
    status !== "disconnected" &&
    status !== "failed"
  );
}

/**
 * Normalizes an outbound message before delivery.
 *
 * Routing rules:
 *  - A `steer` delivery requires an active turn. To a non-active agent it is
 *    rejected (no active turn to steer) — unless it is an owner (`human`)
 *    message, which is reinterpreted as a fresh turn.
 *  - An owner (`human`) message to an idle agent becomes a fresh turn
 *    (`nextTurn`); to an active agent it redirects the active turn (`steer`).
 *
 * Non-steer deliveries and agent/system messages are passed through unchanged.
 */
export function normalizeOutboundMessage(
  message: AgentMessage,
  recipientStatus: AgentStatus,
): AgentMessage {
  const active = isAgentActive(recipientStatus);
  const isHuman = message.from === "human";

  if (message.requestedDelivery === "steer") {
    if (active) return message;
    if (isHuman) {
      // Owner message to an idle agent is a fresh turn, not a steer of nothing.
      return { ...message, requestedDelivery: "nextTurn" };
    }
    throw new MessageDeliveryRejectedError(
      `steer requires an active turn; agent ${String(message.to)} is ${recipientStatus}`,
    );
  }

  if (isHuman) {
    // Owner input redirects an active turn, otherwise starts a fresh turn.
    return { ...message, requestedDelivery: active ? "steer" : "nextTurn" };
  }

  return message;
}
