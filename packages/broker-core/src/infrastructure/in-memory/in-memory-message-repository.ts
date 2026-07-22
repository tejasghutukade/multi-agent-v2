import type { AgentId, MessageId } from "@contracts/ids";
import type { MessageRepository } from "@contracts/ports/message-repository";
import type { StoredMessage } from "@contracts/messages";

export class InMemoryMessageRepository implements MessageRepository {
  private readonly byId = new Map<string, StoredMessage>();
  private readonly keys = new Set<string>();

  async save(message: StoredMessage): Promise<void> {
    this.byId.set(message.message.messageId, {
      ...message,
      message: { ...message.message },
    });
  }

  async findById(messageId: MessageId): Promise<StoredMessage | null> {
    const found = this.byId.get(messageId);
    if (!found) return null;
    return { ...found, message: { ...found.message } };
  }

  async findByRecipient(to: AgentId): Promise<StoredMessage[]> {
    return [...this.byId.values()]
      .filter((stored) => stored.message.to === to)
      .map((stored) => ({ ...stored, message: { ...stored.message } }));
  }

  async findUnacknowledged(to: AgentId): Promise<StoredMessage[]> {
    return [...this.byId.values()]
      .filter((stored) => stored.message.to === to && stored.acknowledgedAt === null)
      .sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt))
      .map((stored) => ({ ...stored, message: { ...stored.message } }));
  }

  async markAcknowledged(messageId: MessageId, at: string): Promise<void> {
    const found = this.byId.get(messageId);
    if (found) {
      found.status = "acknowledged";
      found.acknowledgedAt = at;
    }
  }

  async isDuplicateKey(key: string): Promise<boolean> {
    return this.keys.has(key);
  }

  async recordKey(key: string): Promise<void> {
    this.keys.add(key);
  }
}
