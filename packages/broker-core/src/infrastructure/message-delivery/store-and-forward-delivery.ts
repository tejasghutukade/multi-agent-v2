import type { AgentId, MessageId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { Clock } from "@contracts/ports/clock";
import type { LiveConnectionDirectory, MessageDeliverySink } from "@contracts/ports/message-delivery";
import type { MessageRepository } from "@contracts/ports/message-repository";

import { deliveryDebug } from "./delivery-debug.js";

export type StoreAndForwardOutcome = "delivered" | "saved";

/**
 * Persists every message via {@link MessageRepository}, pushes live when the
 * recipient is connected, and replays {@link MessageRepository.findUnacknowledged}
 * on connect — same split as broker.ts save + deliverySink + reconnect replay.
 * Replay stops once the client {@link acknowledge}s each message.
 */
export class StoreAndForwardDelivery {
  /** messageIds already pushed on a live connection (cleared on disconnect). */
  private readonly pushedByConnection = new Map<string, Set<string>>();

  constructor(
    private readonly directory: LiveConnectionDirectory,
    private readonly messages: MessageRepository,
    private readonly sink: MessageDeliverySink,
    private readonly clock: Clock,
  ) {}

  async route(message: AgentMessage): Promise<StoreAndForwardOutcome> {
    const now = this.clock.now();
    await this.messages.save({
      message,
      status: "delivered",
      deliveredAt: now,
      acknowledgedAt: null,
    });
    if (this.tryPush(message, "route")) return "delivered";
    return "saved";
  }

  /** Push without persisting — for callers that already saved the message. */
  pushLive(message: AgentMessage): boolean {
    return this.tryPush(message, "pushLive");
  }

  async acknowledge(messageId: MessageId): Promise<void> {
    await this.messages.markAcknowledged(messageId, this.clock.now());
    const key = String(messageId);
    for (const set of this.pushedByConnection.values()) set.delete(key);
    deliveryDebug("broker-saf", "ACK", `messageId=${messageId}`);
  }

  async onRecipientConnected(agentId: AgentId): Promise<number> {
    return this.replayUnacknowledged(agentId);
  }

  /** Drop per-connection push dedupe when the socket goes away (replay may run again). */
  clearConnectionPushState(connectionId: string): void {
    this.pushedByConnection.delete(connectionId);
    deliveryDebug("broker-saf", "clearConnectionPushState", `connectionId=${connectionId}`);
  }

  async replayUnacknowledged(
    agentId: AgentId,
    filter?: (message: AgentMessage) => boolean,
  ): Promise<number> {
    const unacked = await this.messages.findUnacknowledged(agentId);
    deliveryDebug(
      "broker-saf",
      "replay begin",
      `agentId=${agentId}`,
      `unacked=${unacked.length}`,
      `ids=${unacked.map((m) => String(m.message.messageId)).join(",")}`,
    );
    let pushed = 0;
    for (const stored of unacked) {
      if (filter && !filter(stored.message)) continue;
      if (this.tryPush(stored.message, "replay")) pushed += 1;
    }
    deliveryDebug("broker-saf", "replay end", `agentId=${agentId}`, `pushed=${pushed}`);
    return pushed;
  }

  async unacknowledgedCount(agentId: AgentId): Promise<number> {
    return (await this.messages.findUnacknowledged(agentId)).length;
  }

  private tryPush(message: AgentMessage, reason: string): boolean {
    const connectionId = this.directory.resolve(message.to);
    if (!connectionId) {
      deliveryDebug(
        "broker-saf",
        "tryPush OFFLINE",
        `reason=${reason}`,
        `messageId=${message.messageId}`,
        `to=${message.to}`,
      );
      return false;
    }
    const msgKey = String(message.messageId);
    let pushed = this.pushedByConnection.get(connectionId);
    if (pushed?.has(msgKey)) {
      deliveryDebug(
        "broker-saf",
        "tryPush DEDUPE",
        `reason=${reason}`,
        `messageId=${msgKey}`,
        `connectionId=${connectionId}`,
      );
      // Already pushed on this connection (e.g. live send raced register replay).
      return true;
    }
    const ok = this.sink(connectionId, message);
    if (ok) {
      if (!pushed) {
        pushed = new Set();
        this.pushedByConnection.set(connectionId, pushed);
      }
      pushed.add(msgKey);
      deliveryDebug(
        "broker-saf",
        "tryPush PUSH",
        `reason=${reason}`,
        `messageId=${msgKey}`,
        `connectionId=${connectionId}`,
      );
    } else {
      deliveryDebug(
        "broker-saf",
        "tryPush SINK_FALSE",
        `reason=${reason}`,
        `messageId=${msgKey}`,
        `connectionId=${connectionId}`,
      );
    }
    return ok;
  }
}
