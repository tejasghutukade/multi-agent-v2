import type { AgentMessage, MessageReceipt } from "../messages";

export interface BrokerTransport {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(message: AgentMessage): Promise<MessageReceipt>;
}
