import type { AgentMessage, MessageReceipt, StoredMessage } from "../messages";
import type { MessageId } from "../ids";

export interface MessageBroker {
  send(message: AgentMessage): Promise<MessageReceipt>;
  acknowledge(messageId: MessageId): Promise<void>;
  findById(messageId: MessageId): Promise<StoredMessage | null>;
}
