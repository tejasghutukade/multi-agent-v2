import type { AgentFilter, AgentRecord, AgentStatus, AgentView } from "@contracts/agents";
import type { AgentId, ConnectionId, MessageId } from "@contracts/ids";
import { parseConnectionId } from "@contracts/ids";
import type { SystemEvent } from "@contracts/events";
import { EventType } from "@contracts/events";
import {
  AgentNotDisconnectedError,
  AgentNotFoundError,
  ReconnectCredentialError,
  UnknownConnectionError,
} from "@contracts/errors";
import type { AgentRegistry } from "@contracts/ports/agent-registry";
import type { AuditLogger } from "@contracts/ports/audit-logger";
import type {
  DisconnectRequest,
  HeartbeatRequest,
  ReconnectRequest,
  ReconnectedAgentResult,
  RegisterAgentRequest,
  RegisterAgentResult,
} from "@contracts/ports/broker-client";
import type { Clock } from "@contracts/ports/clock";
import type { IdGenerator } from "@contracts/ports/id-generator";
import type { MessageRepository } from "@contracts/ports/message-repository";
import { canReconnect } from "../domain/agent-state-machine";

const TERMINAL_STATUSES: ReadonlySet<AgentStatus> = new Set([
  "terminated",
  "disconnected",
  "failed",
]);

export interface AgentRegistrationDependencies {
  registry: AgentRegistry;
  messages: MessageRepository;
  audit: AuditLogger;
  clock: Clock;
  ids: IdGenerator;
}

export class AgentRegistrationService {
  constructor(private readonly deps: AgentRegistrationDependencies) {}

  async register(request: RegisterAgentRequest): Promise<RegisterAgentResult> {
    const now = this.deps.clock.now();
    const record: AgentRecord = {
      agentId: request.agentId,
      projectId: request.projectId,
      persona: request.persona,
      role: request.role,
      status: request.status ?? "allocated",
      connectionId: request.connectionId ?? null,
      sessionId: request.sessionId ?? null,
      surfaceId: request.surfaceId ?? null,
      workspaceId: request.workspaceId ?? null,
      activeTaskId: request.activeTaskId ?? null,
      activeRunId: request.activeRunId ?? null,
      persistent: request.persistent ?? false,
      reconnectCredential: request.reconnectCredential ?? null,
      supersededConnectionIds: [],
      createdAt: now,
      updatedAt: now,
    };
    await this.deps.registry.register(record);
    this.deps.audit.record(
      this.makeEvent(request.projectId, request.agentId, "agent.registered", {
        role: request.role,
        persona: request.persona,
      }),
    );
    if (record.activeRunId) {
      this.deps.audit.record(
        this.makeEvent(request.projectId, request.agentId, EventType.RunStarted, {
          runId: record.activeRunId,
          taskId: record.activeTaskId,
        }),
      );
    }
    return { agentId: record.agentId, status: record.status };
  }

  async heartbeat(request: HeartbeatRequest): Promise<void> {
    await this.deps.registry.heartbeat(request.agentId, request.connectionId);
    if (request.status) {
      const next = await this.resolveSettleStatus(request.agentId, request.status);
      await this.deps.registry.updateStatus(request.agentId, next);
    } else {
      const record = await this.deps.registry.get(request.agentId);
      if (record && record.status === "disconnected") {
        await this.deps.registry.updateStatus(request.agentId, "ready");
      }
    }
  }

  async disconnect(request: DisconnectRequest): Promise<void> {
    await this.deps.registry.updateStatus(request.agentId, "disconnected");
  }

  async reconnect(request: ReconnectRequest): Promise<ReconnectedAgentResult> {
    const record = await this.deps.registry.get(request.agentId);
    if (!record) {
      throw new AgentNotFoundError(request.agentId);
    }
    if (!canReconnect(record.status)) {
      throw new AgentNotDisconnectedError(request.agentId, record.status);
    }
    if (record.reconnectCredential !== request.reconnectCredential) {
      throw new ReconnectCredentialError(request.agentId);
    }
    if (request.sessionId !== record.sessionId) {
      throw new UnknownConnectionError(request.agentId, request.previousConnectionId ?? "<none>");
    }
    const previousConnectionId = record.connectionId;
    if (request.previousConnectionId !== null && previousConnectionId !== null) {
      if (previousConnectionId !== request.previousConnectionId) {
        throw new UnknownConnectionError(request.agentId, request.previousConnectionId);
      }
    }

    const newConnectionId: ConnectionId =
      request.newConnectionId ?? parseConnectionId(this.deps.ids.generate("conn"));

    if (previousConnectionId) {
      await this.deps.registry.markConnectionSuperseded(request.agentId, previousConnectionId);
    }
    await this.deps.registry.heartbeat(request.agentId, newConnectionId);
    await this.deps.registry.updateStatus(request.agentId, "ready");
    const nextCredential = this.deps.ids.generate("reconn");
    await this.deps.registry.setReconnectCredential(request.agentId, nextCredential);

    const unacked = await this.deps.messages.findUnacknowledged(request.agentId);
    const replayedMessageIds: MessageId[] = unacked.map((stored) => stored.message.messageId);
    // Push is owned by BrokerServer via ClientMessageDeliveryService.onClientConnected
    // after the live connection is bound — do not deliverySink-replay here.

    const restored = await this.deps.registry.get(request.agentId);
    this.deps.audit.record(
      this.makeEvent(record.projectId, request.agentId, EventType.AgentReconnected, {
        previousConnectionId: previousConnectionId ?? null,
        connectionId: newConnectionId,
        replayedMessageIds,
        restoredTaskId: restored?.activeTaskId ?? null,
        restoredRunId: restored?.activeRunId ?? null,
        surfaceId: restored?.surfaceId ?? null,
        workspaceId: restored?.workspaceId ?? null,
      }),
    );

    return {
      agentId: request.agentId,
      connectionId: newConnectionId,
      status: "ready",
      replayedMessageIds,
      restoredTaskId: restored?.activeTaskId ?? null,
      restoredRunId: restored?.activeRunId ?? null,
      surfaceId: restored?.surfaceId ?? null,
      workspaceId: restored?.workspaceId ?? null,
      sessionId: restored?.sessionId ?? null,
    };
  }

  async getAgent(agentId: AgentId): Promise<AgentView | null> {
    const record = await this.deps.registry.get(agentId);
    return record ? toAgentView(record) : null;
  }

  async listAgents(filter?: AgentFilter): Promise<AgentView[]> {
    const records = await this.deps.registry.list(filter);
    return records.map(toAgentView);
  }

  private async resolveSettleStatus(agentId: AgentId, status: AgentStatus): Promise<AgentStatus> {
    if (status !== "settled") return status;
    const record = await this.deps.registry.get(agentId);
    return record?.persistent ? "idle" : "settled";
  }

  private makeEvent(
    projectId: AgentRecord["projectId"],
    agentId: AgentId,
    type: string,
    payload: Record<string, unknown>,
  ): SystemEvent {
    return {
      eventId: this.deps.ids.generate("evt"),
      sequence: 0,
      projectId,
      agentId,
      type,
      payload,
      occurredAt: this.deps.clock.now(),
    };
  }
}

export function toAgentView(record: AgentRecord): AgentView {
  const connected = isLiveAgent(record.status);
  const view: AgentView = {
    agentId: record.agentId,
    persona: record.persona,
    role: record.role,
    status: record.status,
    connected,
    persistent: record.persistent,
  };
  if (record.activeTaskId) view.activeTaskId = record.activeTaskId;
  if (record.activeRunId) view.activeRunId = record.activeRunId;
  if (record.surfaceId) view.surfaceId = record.surfaceId;
  if (record.workspaceId) view.workspaceId = record.workspaceId;
  if (record.lastHeartbeatAt) view.lastHeartbeatAt = record.lastHeartbeatAt;
  if (record.standingInstructions) view.standingInstructions = record.standingInstructions;
  return view;
}

function isLiveAgent(status: AgentStatus): boolean {
  return !TERMINAL_STATUSES.has(status);
}
