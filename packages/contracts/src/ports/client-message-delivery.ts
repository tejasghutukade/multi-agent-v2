import type { AgentId, MessageId } from "../ids";
import type { AgentMessage, MessageReceipt } from "../messages";

export type ClientDeliveryOutcome = "delivered" | "saved";

export type ClientMessageDeliveryResult =
  | { ok: true; delivery: ClientDeliveryOutcome }
  | { ok: false; receipt: MessageReceipt };

/**
 * Intermediary between transport (who is connected) and message storage. On
 * connect: bind the recipient and push anything owed to them. On deliver: push
 * live or persist until they connect.
 *
 * Production BrokerServer persists via Broker.send / MessageBroker, then calls
 * {@link pushLive} for live recipients (not {@link deliver}, which would
 * double-persist). Clients must {@link acknowledge} after receiving a push so
 * reconnect does not replay the same message.
 */
export interface ClientMessageDeliveryService {
  onClientConnected(agentId: AgentId, connectionId: string): Promise<number>;
  onClientDisconnected(agentId: AgentId): void;
  deliver(message: AgentMessage): Promise<ClientDeliveryOutcome>;
  /**
   * Push an already-persisted message to a live recipient. Does not save.
   * Used by production BrokerServer after Broker.send has persisted.
   */
  pushLive(message: AgentMessage): boolean;
  acknowledge(messageId: MessageId): Promise<void>;
  isConnected(agentId: AgentId): boolean;
}
