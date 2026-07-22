import type { AgentFilter, AgentRecord, AgentStatus } from "@contracts/agents";
import type { RunStatus } from "@contracts/runs";
import type { AgentId, ConnectionId, RunId } from "@contracts/ids";
import type { AgentRegistry } from "@contracts/ports/agent-registry";
import { AgentAlreadyRegisteredError, AgentNotFoundError } from "@contracts/errors";
import type { Clock } from "@contracts/ports/clock";
import { transitionAgent } from "../../domain/agent-state-machine";

export class InMemoryAgentRegistry implements AgentRegistry {
  private readonly agents = new Map<string, AgentRecord>();

  constructor(private readonly clock: Clock) {}

  async register(agent: AgentRecord): Promise<void> {
    if (this.agents.has(agent.agentId)) {
      throw new AgentAlreadyRegisteredError(agent.agentId);
    }
    this.agents.set(agent.agentId, {
      ...agent,
      supersededConnectionIds: [...(agent.supersededConnectionIds ?? [])],
    });
  }

  async get(agentId: AgentId): Promise<AgentRecord | null> {
    const found = this.agents.get(agentId);
    return found ? { ...found } : null;
  }

  async updateStatus(agentId: AgentId, status: AgentStatus): Promise<void> {
    const existing = this.agents.get(agentId);
    if (!existing) {
      throw new AgentNotFoundError(agentId);
    }
    // Enforce the agent lifecycle state machine (M5 guards). A same-status
    // write is an idempotent no-op and passes through unchanged.
    const next = transitionAgent(existing.status, status);
    existing.status = next;
    existing.updatedAt = this.clock.now();
  }

  async updateRunStatus(agentId: AgentId, status: RunStatus): Promise<void> {
    const existing = this.agents.get(agentId);
    if (!existing) {
      throw new AgentNotFoundError(agentId);
    }
    existing.runStatus = status;
    existing.updatedAt = this.clock.now();
  }

  async setActiveRunId(agentId: AgentId, runId: RunId | null): Promise<void> {
    const existing = this.agents.get(agentId);
    if (!existing) {
      throw new AgentNotFoundError(agentId);
    }
    existing.activeRunId = runId;
    existing.runStatus = null;
    existing.updatedAt = this.clock.now();
  }

  async heartbeat(agentId: AgentId, connectionId: ConnectionId): Promise<void> {
    const existing = this.agents.get(agentId);
    if (!existing) {
      throw new AgentNotFoundError(agentId);
    }
    existing.connectionId = connectionId;
    existing.lastHeartbeatAt = this.clock.now();
  }

  async markConnectionSuperseded(agentId: AgentId, connectionId: ConnectionId): Promise<void> {
    const existing = this.agents.get(agentId);
    if (!existing) {
      throw new AgentNotFoundError(agentId);
    }
    if (existing.connectionId === connectionId) {
      existing.connectionId = null;
    }
    if (!existing.supersededConnectionIds.includes(connectionId)) {
      existing.supersededConnectionIds.push(connectionId);
    }
    existing.updatedAt = this.clock.now();
  }

  async setReconnectCredential(agentId: AgentId, credential: string): Promise<void> {
    const existing = this.agents.get(agentId);
    if (!existing) {
      throw new AgentNotFoundError(agentId);
    }
    existing.reconnectCredential = credential;
    existing.updatedAt = this.clock.now();
  }

  async remove(agentId: AgentId): Promise<void> {
    this.agents.delete(agentId);
  }

  async list(filter?: AgentFilter): Promise<AgentRecord[]> {
    let records = [...this.agents.values()];
    if (filter) {
      records = records.filter((record) => matchesFilter(record, filter));
    }
    return records.map((record) => ({ ...record }));
  }
}

function matchesFilter(record: AgentRecord, filter: AgentFilter): boolean {
  if (filter.projectId !== undefined && record.projectId !== filter.projectId) return false;
  if (filter.persona !== undefined && record.persona !== filter.persona) return false;
  if (filter.status !== undefined && record.status !== filter.status) return false;
  if (filter.role !== undefined && record.role !== filter.role) return false;
  return true;
}
