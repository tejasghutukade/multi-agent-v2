import type { AgentId, MessageId, ProjectId } from "@contracts/ids";
import type { AgentMessage, MessageReceipt, StoredMessage } from "@contracts/messages";
import type { MessageBroker } from "@contracts/ports/message-broker";
import type { MessageRepository } from "@contracts/ports/message-repository";
import type { AgentRegistry } from "@contracts/ports/agent-registry";
import type { WorkspaceManager } from "@contracts/ports/workspace-manager";
import type { Clock } from "@contracts/ports/clock";
import type { IdGenerator } from "@contracts/ports/id-generator";
import type { AuditLogger } from "@contracts/ports/audit-logger";
import type { SystemEvent } from "@contracts/events";
import { EventType, makeMessageLifecyclePayload } from "@contracts/events";

export class InMemoryMessageBroker implements MessageBroker {
  constructor(
    private readonly messages: MessageRepository,
    private readonly registry: AgentRegistry,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly audit: AuditLogger,
    /**
     * M6-2 (WB-0032): optional so pre-WB-0032 call sites stay valid. When
     * provided, message lifecycle events are enriched with the originating
     * agent's `worktree` (workspace path) and `branch` (base ref), resolved
     * from the sender's active workspace — never trusted from the message.
     */
    private readonly workspaces?: WorkspaceManager,
  ) {}

  async send(message: AgentMessage): Promise<MessageReceipt> {
    const now = this.clock.now();
    if (await this.messages.isDuplicateKey(message.idempotencyKey)) {
      return { messageId: message.messageId, status: "duplicate" };
    }
    const recipient = await this.registry.get(message.to);
    if (!recipient) {
      await this.messages.recordKey(message.idempotencyKey);
      await this.audit.record(
        this.makeEvent(message.projectId, message.to, EventType.MessageDelivered, {
          reason: "unknown recipient",
        }),
      );
      return {
        messageId: message.messageId,
        status: "rejected",
        reason: "unknown recipient",
      };
    }
    const stored: StoredMessage = {
      message: { ...message },
      status: "delivered",
      deliveredAt: now,
      acknowledgedAt: null,
    };
    await this.messages.save(stored);
    await this.messages.recordKey(message.idempotencyKey);
    const originContext = await this.resolveOriginContext(message.from);
    await this.audit.record(
      this.makeEvent(message.projectId, message.to, EventType.MessageAccepted, {
        ...makeMessageLifecyclePayload({
          message,
          recipientAgentId: message.to,
          worktree: originContext?.worktree ?? null,
          branch: originContext?.branch ?? null,
        }),
      }),
    );
    await this.audit.record(
      this.makeEvent(message.projectId, message.to, EventType.MessageDelivered, {
        ...makeMessageLifecyclePayload({
          message,
          recipientAgentId: message.to,
          worktree: originContext?.worktree ?? null,
          branch: originContext?.branch ?? null,
        }),
      }),
    );
    return {
      messageId: message.messageId,
      status: "delivered",
      normalizedDelivery: message.requestedDelivery,
      recipientStatus: recipient.status,
    };
  }

  async acknowledge(messageId: MessageId): Promise<void> {
    const stored = await this.messages.findById(messageId);
    if (!stored) return;
    await this.messages.markAcknowledged(messageId, this.clock.now());
    const originContext = stored.message.from
      ? await this.resolveOriginContext(stored.message.from)
      : undefined;
    await this.audit.record(
      this.makeEvent(stored.message.projectId, stored.message.to, EventType.MessageAcknowledged, {
        ...makeMessageLifecyclePayload({
          message: stored.message,
          recipientAgentId: stored.message.to,
          worktree: originContext?.worktree ?? null,
          branch: originContext?.branch ?? null,
        }),
      }),
    );
  }

  /**
   * M6-2 (WB-0032): resolve the originating agent's workspace path (`worktree`)
   * and branch (`baseRef`) from its active workspace. Returns undefined when no
   * workspace manager is wired or the agent has no workspace — the caller then
   * records nulls so the payload stays complete. Never reads the message body.
   */
  private async resolveOriginContext(
    from: AgentMessage["from"],
  ): Promise<{ worktree: string | null; branch: string | null } | undefined> {
    if (!this.workspaces || from === "human" || from === "system") return undefined;
    const record = await this.registry.get(from);
    if (!record?.workspaceId) return undefined;
    const handle = (await this.workspaces.list(record.projectId)).find(
      (w) => w.workspaceId === record.workspaceId,
    );
    if (!handle) return undefined;
    return { worktree: handle.path ?? null, branch: handle.baseRef ?? null };
  }

  async findById(messageId: MessageId): Promise<StoredMessage | null> {
    return this.messages.findById(messageId);
  }

  private makeEvent(
    projectId: ProjectId,
    agentId: AgentId,
    type: string,
    payload: Record<string, unknown>,
  ): SystemEvent {
    const event: SystemEvent = {
      eventId: this.ids.generate("evt"),
      sequence: 0,
      projectId,
      type,
      payload,
      occurredAt: this.clock.now(),
    };
    event.agentId = agentId;
    return event;
  }
}
