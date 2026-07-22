import type { AgentId, MessageId } from "@contracts/ids";
import type { AgentMessage, MessageSender } from "@contracts/messages";
import type { Clock } from "@contracts/ports/clock";
import type {
  ClientDeliveryOutcome,
  ClientMessageDeliveryResult,
} from "@contracts/ports/client-message-delivery";
import type { AgentRoutingPolicyCheck } from "../infrastructure/messaging-policy/agent-routing-policy.js";
import type { MessageDeliverySink } from "@contracts/ports/message-delivery";
import type { MessageRepository } from "@contracts/ports/message-repository";

import { InMemoryLiveConnectionDirectory } from "../infrastructure/message-delivery/in-memory-live-connection-directory.js";
import { StoreAndForwardDelivery } from "../infrastructure/message-delivery/store-and-forward-delivery.js";

function routableSender(from: MessageSender): AgentId | null {
  if (from === "human" || from === "system") return null;
  return from;
}

/**
 * Client message delivery with a pluggable routing policy. Denied messages are
 * not saved or pushed; the caller receives a structured rejection receipt.
 */
export class PolicyGatedClientMessageDeliveryService {
  private readonly directory = new InMemoryLiveConnectionDirectory();
  private readonly delivery: StoreAndForwardDelivery;

  constructor(
    messages: MessageRepository,
    sink: MessageDeliverySink,
    clock: Clock,
    private readonly canDeliver: AgentRoutingPolicyCheck,
  ) {
    this.delivery = new StoreAndForwardDelivery(this.directory, messages, sink, clock);
  }

  async onClientConnected(agentId: AgentId, connectionId: string): Promise<number> {
    this.directory.bind(agentId, connectionId);
    return this.delivery.replayUnacknowledged(agentId, (message) => this.isAllowed(message));
  }

  onClientDisconnected(agentId: AgentId): void {
    this.directory.unbind(agentId);
  }

  async deliver(message: AgentMessage): Promise<ClientMessageDeliveryResult> {
    const denied = this.rejectionFor(message);
    if (denied) return denied;
    const delivery = await this.delivery.route(message);
    return { ok: true, delivery };
  }

  pushLive(message: AgentMessage): boolean {
    if (!this.isAllowed(message)) return false;
    return this.delivery.pushLive(message);
  }

  isConnected(agentId: AgentId): boolean {
    return this.directory.resolve(agentId) !== undefined;
  }

  async acknowledge(messageId: MessageId): Promise<void> {
    return this.delivery.acknowledge(messageId);
  }

  private isAllowed(message: AgentMessage): boolean {
    return this.rejectionFor(message) === null;
  }

  private rejectionFor(message: AgentMessage): Extract<ClientMessageDeliveryResult, { ok: false }> | null {
    const from = routableSender(message.from);
    if (!from) {
      return {
        ok: false,
        receipt: {
          messageId: message.messageId,
          status: "rejected",
          reason: "SENDER_NOT_ROUTABLE",
        },
      };
    }

    const decision = this.canDeliver(from, message.to);
    if (!decision.allowed) {
      return {
        ok: false,
        receipt: {
          messageId: message.messageId,
          status: "rejected",
          reason: decision.reason,
        },
      };
    }

    return null;
  }
}

export function isDeliveryOutcome(
  result: ClientMessageDeliveryResult,
): result is { ok: true; delivery: ClientDeliveryOutcome } {
  return result.ok;
}
