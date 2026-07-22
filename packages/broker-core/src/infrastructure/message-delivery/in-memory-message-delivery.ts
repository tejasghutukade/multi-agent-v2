import type { AgentId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type {
  DeliveryOutcome,
  LiveConnectionDirectory,
  MessageDelivery,
  MessageDeliverySink,
} from "@contracts/ports/message-delivery";

export class InMemoryMessageDelivery implements MessageDelivery {
  private readonly pending = new Map<AgentId, AgentMessage[]>();

  constructor(
    private readonly directory: LiveConnectionDirectory,
    private readonly sink: MessageDeliverySink,
  ) {}

  deliver(message: AgentMessage): DeliveryOutcome {
    const connectionId = this.directory.resolve(message.to);
    if (!connectionId) {
      this.enqueue(message);
      return "queued";
    }
    const delivered = this.sink(connectionId, message);
    if (!delivered) {
      this.enqueue(message);
      return "queued";
    }
    return "delivered";
  }

  flushPending(agentId: AgentId): number {
    const queued = this.pending.get(agentId);
    if (!queued || queued.length === 0) return 0;
    this.pending.delete(agentId);
    let delivered = 0;
    for (const message of queued) {
      if (this.deliver(message) === "delivered") delivered += 1;
    }
    return delivered;
  }

  pendingCount(agentId: AgentId): number {
    return this.pending.get(agentId)?.length ?? 0;
  }

  private enqueue(message: AgentMessage): void {
    const queue = this.pending.get(message.to) ?? [];
    queue.push(message);
    this.pending.set(message.to, queue);
  }
}
