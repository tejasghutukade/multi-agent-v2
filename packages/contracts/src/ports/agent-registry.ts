import type { AgentFilter, AgentRecord, AgentStatus } from "../agents";
import type { RunStatus } from "../runs";
import type { AgentId, ConnectionId, RunId } from "../ids";

export interface AgentRegistry {
  register(agent: AgentRecord): Promise<void>;
  get(agentId: AgentId): Promise<AgentRecord | null>;
  updateStatus(agentId: AgentId, status: AgentStatus): Promise<void>;
  /** Mark the outcome status of an agent's active run (e.g. `aborted`/`lost` on forced release). */
  updateRunStatus(agentId: AgentId, status: RunStatus): Promise<void>;
  /**
   * Bind a new active run on an existing agent (e.g. follow-up run mint after
   * an idle persistent specialist already published). Clears prior runStatus.
   */
  setActiveRunId(agentId: AgentId, runId: RunId | null): Promise<void>;
  heartbeat(agentId: AgentId, connectionId: ConnectionId): Promise<void>;
  remove(agentId: AgentId): Promise<void>;
  list(filter?: AgentFilter): Promise<AgentRecord[]>;
  /**
   * M5-3 (§20.2): record `connectionId` as superseded for `agentId` and clear it
   * as the agent's active connection. A superseded connection must not continue
   * sending accepted events (enforced in the broker's `send`).
   */
  markConnectionSuperseded(agentId: AgentId, connectionId: ConnectionId): Promise<void>;
  /** M5-3 (§20.2): rotate the agent's reconnect credential (after a successful reconnect). */
  setReconnectCredential(agentId: AgentId, credential: string): Promise<void>;
}
