import type { AgentId } from "../ids";
import type { AgentMessage } from "../messages";

export type DeliveryOutcome = "delivered" | "queued";

/**
 * Maps a registered agent id to the transport connection that should receive
 * outbound messages. Populated when a connection authenticates as orchestrator
 * (holderAgentId) or agent (agentId); cleared on disconnect.
 */
export interface LiveConnectionDirectory {
  bind(agentId: AgentId, connectionId: string): void;
  unbind(agentId: AgentId): void;
  resolve(agentId: AgentId): string | undefined;
}

/**
 * Transport hook: push a stored message to a live connection. Returns false when
 * the write fails (e.g. disconnected mid-push) so the delivery layer can queue.
 */
export type MessageDeliverySink = (connectionId: string, message: AgentMessage) => boolean;

/**
 * Resolves message.to to a live connection and delivers, or queues until the
 * recipient connects. Mirrors broker-server liveSockets + pending behavior.
 */
export interface MessageDelivery {
  deliver(message: AgentMessage): DeliveryOutcome;
  flushPending(agentId: AgentId): number;
  pendingCount(agentId: AgentId): number;
}
