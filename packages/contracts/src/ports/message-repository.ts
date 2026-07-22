import type { AgentId, MessageId } from "../ids";
import type { MessageStatus, StoredMessage } from "../messages";

export interface MessageRepository {
  save(message: StoredMessage): Promise<void>;
  findById(messageId: MessageId): Promise<StoredMessage | null>;
  findByRecipient(to: AgentId): Promise<StoredMessage[]>;
  /**
   * M5-3 (§20.2): messages delivered to an agent whose `acknowledgedAt` is still
   * null. These are the at-least-once replay set returned to a reconnected agent.
   */
  findUnacknowledged(to: AgentId): Promise<StoredMessage[]>;
  markAcknowledged(messageId: MessageId, at: string): Promise<void>;
  isDuplicateKey(key: string): Promise<boolean>;
  recordKey(key: string): Promise<void>;
}

export type { MessageStatus };
