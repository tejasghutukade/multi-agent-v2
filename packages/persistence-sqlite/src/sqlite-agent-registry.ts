import type { DatabaseSync } from "node:sqlite";

import type { AgentFilter, AgentRecord, AgentRole, AgentStatus } from "@contracts/agents";
import type { RunStatus } from "@contracts/runs";
import {
  parseAgentId,
  parseConnectionId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  parseWorkspaceId,
} from "@contracts/ids";
import type { AgentId, ConnectionId, RunId } from "@contracts/ids";
import { AgentAlreadyRegisteredError, AgentNotFoundError } from "@contracts/errors";
import type { AgentRegistry } from "@contracts/ports/agent-registry";
import type { Clock } from "@contracts/ports/clock";
import { transitionAgent } from "@broker-core/domain/agent-state-machine";

interface AgentRow {
  agent_id: string;
  project_id: string;
  persona: string;
  role: string;
  status: string;
  connection_id: string | null;
  session_id: string | null;
  surface_id: string | null;
  workspace_id: string | null;
  active_task_id: string | null;
  active_run_id: string | null;
  run_status: string | null;
  persistent: number;
  reconnect_credential: string | null;
  superseded_connection_ids: string;
  standing_instructions?: string | null;
  last_heartbeat_at: string | null;
  created_at: string;
  updated_at: string;
}

function parseSupersededIds(raw: string | null): ConnectionId[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((id): id is ConnectionId => typeof id === "string") as ConnectionId[];
    }
  } catch {
    // Corrupt JSON falls back to no superseded connections.
  }
  return [];
}

function rowToAgent(row: AgentRow): AgentRecord {
  const result: AgentRecord = {
    agentId: parseAgentId(row.agent_id),
    projectId: parseProjectId(row.project_id),
    persona: parsePersonaId(row.persona),
    role: row.role as AgentRole,
    status: row.status as AgentStatus,
    connectionId: row.connection_id ? parseConnectionId(row.connection_id) : null,
    sessionId: row.session_id ? parseSessionId(row.session_id) : null,
    surfaceId: row.surface_id ? parseSurfaceId(row.surface_id) : null,
    workspaceId: row.workspace_id ? parseWorkspaceId(row.workspace_id) : null,
    activeTaskId: row.active_task_id ? parseTaskId(row.active_task_id) : null,
    activeRunId: row.active_run_id ? parseRunId(row.active_run_id) : null,
    runStatus: row.run_status ? (row.run_status as RunStatus) : null,
    reconnectCredential: row.reconnect_credential ?? null,
    supersededConnectionIds: parseSupersededIds(row.superseded_connection_ids),
    persistent: row.persistent ? true : false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.last_heartbeat_at) result.lastHeartbeatAt = row.last_heartbeat_at;
  if (row.standing_instructions) result.standingInstructions = row.standing_instructions;
  return result;
}

export class SqliteAgentRegistry implements AgentRegistry {
  constructor(
    private readonly db: DatabaseSync,
    private readonly clock: Clock,
  ) {}

  async register(agent: AgentRecord): Promise<void> {
    const existing = await this.get(agent.agentId);
    if (existing) {
      throw new AgentAlreadyRegisteredError(agent.agentId);
    }
    this.db
      .prepare(
        `INSERT INTO agents (
          agent_id, project_id, persona, role, status, connection_id, session_id,
          surface_id, workspace_id, active_task_id, active_run_id, run_status, persistent,
          reconnect_credential, superseded_connection_ids, standing_instructions,
          last_heartbeat_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        agent.agentId,
        agent.projectId,
        agent.persona,
        agent.role,
        agent.status,
        agent.connectionId,
        agent.sessionId,
        agent.surfaceId,
        agent.workspaceId,
        agent.activeTaskId,
        agent.activeRunId,
        agent.runStatus ?? null,
        agent.persistent ? 1 : 0,
        agent.reconnectCredential ?? null,
        JSON.stringify(agent.supersededConnectionIds ?? []),
        agent.standingInstructions ?? null,
        agent.lastHeartbeatAt ?? null,
        agent.createdAt,
        agent.updatedAt,
      );
  }

  async heartbeat(agentId: AgentId, connectionId: ConnectionId): Promise<void> {
    const found = await this.get(agentId);
    if (!found) {
      throw new AgentNotFoundError(agentId);
    }
    this.db
      .prepare(
        `UPDATE agents SET connection_id = ?, last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`,
      )
      .run(connectionId, this.clock.now(), this.clock.now(), agentId);
  }

  async markConnectionSuperseded(agentId: AgentId, connectionId: ConnectionId): Promise<void> {
    const found = await this.get(agentId);
    if (!found) {
      throw new AgentNotFoundError(agentId);
    }
    const ids = found.supersededConnectionIds.includes(connectionId)
      ? found.supersededConnectionIds
      : [...found.supersededConnectionIds, connectionId];
    this.db
      .prepare(
        `UPDATE agents SET superseded_connection_ids = ?, connection_id = CASE WHEN connection_id = ? THEN NULL ELSE connection_id END, updated_at = ? WHERE agent_id = ?`,
      )
      .run(JSON.stringify(ids), connectionId, this.clock.now(), agentId);
  }

  async setReconnectCredential(agentId: AgentId, credential: string): Promise<void> {
    const found = await this.get(agentId);
    if (!found) {
      throw new AgentNotFoundError(agentId);
    }
    this.db
      .prepare(`UPDATE agents SET reconnect_credential = ?, updated_at = ? WHERE agent_id = ?`)
      .run(credential, this.clock.now(), agentId);
  }

  async get(agentId: AgentRecord["agentId"]): Promise<AgentRecord | null> {
    const row = this.db
      .prepare(`SELECT * FROM agents WHERE agent_id = ?`)
      .get(agentId) as unknown as AgentRow | undefined;
    return row ? rowToAgent(row) : null;
  }

  async updateStatus(agentId: AgentRecord["agentId"], status: AgentStatus): Promise<void> {
    const found = await this.get(agentId);
    if (!found) {
      throw new AgentNotFoundError(agentId);
    }
    // Enforce the agent lifecycle state machine (M5 guards). A same-status
    // write is an idempotent no-op and passes through unchanged.
    const next = transitionAgent(found.status, status);
    this.db
      .prepare(`UPDATE agents SET status = ?, updated_at = ? WHERE agent_id = ?`)
      .run(next, this.clock.now(), agentId);
  }

  async updateRunStatus(agentId: AgentRecord["agentId"], status: RunStatus): Promise<void> {
    const found = await this.get(agentId);
    if (!found) {
      throw new AgentNotFoundError(agentId);
    }
    this.db
      .prepare(`UPDATE agents SET run_status = ?, updated_at = ? WHERE agent_id = ?`)
      .run(status, this.clock.now(), agentId);
  }

  async setActiveRunId(agentId: AgentRecord["agentId"], runId: RunId | null): Promise<void> {
    const found = await this.get(agentId);
    if (!found) {
      throw new AgentNotFoundError(agentId);
    }
    this.db
      .prepare(
        `UPDATE agents SET active_run_id = ?, run_status = NULL, updated_at = ? WHERE agent_id = ?`,
      )
      .run(runId, this.clock.now(), agentId);
  }

  async remove(agentId: AgentRecord["agentId"]): Promise<void> {
    this.db.prepare(`DELETE FROM agents WHERE agent_id = ?`).run(agentId);
  }
  async list(filter?: AgentFilter): Promise<AgentRecord[]> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter?.persona) {
      clauses.push("persona = ?");
      params.push(filter.persona);
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.role) {
      clauses.push("role = ?");
      params.push(filter.role);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM agents ${where} ORDER BY created_at ASC`)
      .all(...params) as unknown as AgentRow[];
    return rows.map(rowToAgent);
  }
}
