import type { AgentId, MessageId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { Clock } from "@contracts/ports/clock";
import type {
  ClientDeliveryOutcome,
  ClientMessageDeliveryService,
} from "@contracts/ports/client-message-delivery";
import type { MessageDeliverySink } from "@contracts/ports/message-delivery";
import type { MessageRepository } from "@contracts/ports/message-repository";

import { InMemoryLiveConnectionDirectory } from "../infrastructure/message-delivery/in-memory-live-connection-directory.js";
import { StoreAndForwardDelivery } from "../infrastructure/message-delivery/store-and-forward-delivery.js";
import { deliveryDebug } from "../infrastructure/message-delivery/delivery-debug.js";

/**
 * Broker-facing intermediary: wires live connection tracking to
 * {@link MessageRepository} persistence and socket push. BrokerServer (or a
 * thin transport adapter) calls this on authenticate/register/reconnect/send/
 * disconnect instead of owning liveSockets + pending inline.
 */
export class BrokerClientMessageDeliveryService implements ClientMessageDeliveryService {
  private readonly directory = new InMemoryLiveConnectionDirectory();
  private readonly delivery: StoreAndForwardDelivery;

  constructor(
    messages: MessageRepository,
    sink: MessageDeliverySink,
    clock: Clock,
  ) {
    this.delivery = new StoreAndForwardDelivery(this.directory, messages, sink, clock);
  }

  async onClientConnected(agentId: AgentId, connectionId: string): Promise<number> {
    deliveryDebug(
      "broker-client-delivery",
      "onClientConnected",
      `agentId=${agentId}`,
      `connectionId=${connectionId}`,
    );
    this.directory.bind(agentId, connectionId);
    return this.delivery.onRecipientConnected(agentId);
  }

  onClientDisconnected(agentId: AgentId): void {
    const connectionId = this.directory.resolve(agentId);
    deliveryDebug(
      "broker-client-delivery",
      "onClientDisconnected",
      `agentId=${agentId}`,
      `connectionId=${connectionId ?? "none"}`,
    );
    this.directory.unbind(agentId);
    if (connectionId) this.delivery.clearConnectionPushState(connectionId);
  }

  async deliver(message: AgentMessage): Promise<ClientDeliveryOutcome> {
    return this.delivery.route(message);
  }

  pushLive(message: AgentMessage): boolean {
    return this.delivery.pushLive(message);
  }

  async acknowledge(messageId: MessageId): Promise<void> {
    return this.delivery.acknowledge(messageId);
  }

  isConnected(agentId: AgentId): boolean {
    return this.directory.resolve(agentId) !== undefined;
  }
}
