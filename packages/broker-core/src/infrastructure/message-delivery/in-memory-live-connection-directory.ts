import type { AgentId } from "@contracts/ids";
import type { LiveConnectionDirectory } from "@contracts/ports/message-delivery";

export class InMemoryLiveConnectionDirectory implements LiveConnectionDirectory {
  private readonly agentToConnection = new Map<AgentId, string>();

  bind(agentId: AgentId, connectionId: string): void {
    this.agentToConnection.set(agentId, connectionId);
  }

  unbind(agentId: AgentId): void {
    this.agentToConnection.delete(agentId);
  }

  resolve(agentId: AgentId): string | undefined {
    return this.agentToConnection.get(agentId);
  }
}
