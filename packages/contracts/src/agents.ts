import type {
  AgentId,
  ConnectionId,
  PersonaId,
  ProjectId,
  RunId,
  SessionId,
  SurfaceId,
  TaskId,
  WorkspaceId,
} from "./ids";
import type { RunStatus } from "./runs";

export type AgentRole = "orchestrator" | "stage_router" | "specialist";

/**
 * Explicit orchestration lifecycle states. "active" is intentionally absent:
 * a single vague state is replaced by states that pin down what the agent is
 * doing and whether it is safe to release.
 *
 * Lifecycle (Pi event that drives each transition):
 *   allocate  (orchestrator decides to spawn)        -> allocated
 *   pi.started (child process launched)               -> starting
 *   pi.connected (child opens broker connection)      -> connecting
 *   agent.registered (child registers with broker)   -> ready
 *   agent.idle (no active task)                       -> idle
 *   task.assigned (task given to agent)              -> working
 *   agent.settling (task done, wrapping up)           -> settling
 *   agent.settled (settled, safe to release)          -> settled
 *   release.requested (graceful release begins)       -> release-pending
 *   agent.disconnected (connection dropped)           -> disconnected
 *   agent.failed (unrecoverable error)                -> failed
 *   release.completed / forced.abort                  -> terminated
 */
export type AgentStatus =
  | "allocated"
  | "starting"
  | "connecting"
  | "ready"
  | "idle"
  | "working"
  | "settling"
  | "settled"
  | "release-pending"
  | "draining"
  | "disconnected"
  | "failed"
  | "terminated";

/** Pi-side lifecycle event names that drive AgentStatus transitions. */
export type AgentLifecycleEvent =
  | "allocate"
  | "pi.started"
  | "pi.connected"
  | "agent.registered"
  | "agent.idle"
  | "task.assigned"
  | "agent.settling"
  | "agent.settled"
  | "release.requested"
  | "agent.disconnected"
  | "agent.failed"
  | "release.completed";

/** Documented mapping from a Pi lifecycle event to the resulting AgentStatus. */
export const AGENT_LIFECYCLE_TRANSITIONS: Record<AgentLifecycleEvent, AgentStatus> = {
  allocate: "allocated",
  "pi.started": "starting",
  "pi.connected": "connecting",
  "agent.registered": "ready",
  "agent.idle": "idle",
  "task.assigned": "working",
  "agent.settling": "settling",
  "agent.settled": "settled",
  "release.requested": "release-pending",
  "agent.disconnected": "disconnected",
  "agent.failed": "failed",
  "release.completed": "terminated",
};

export interface AgentRecord {
  agentId: AgentId;
  projectId: ProjectId;
  persona: PersonaId;
  role: AgentRole;
  status: AgentStatus;
  connectionId: ConnectionId | null;
  sessionId: SessionId | null;
  surfaceId: SurfaceId | null;
  workspaceId: WorkspaceId | null;
  activeTaskId: TaskId | null;
  /** The run the agent is currently executing (M4-4/M5). Null when idle. */
  activeRunId: RunId | null;
  /**
   * Outcome status of the agent's active run once it ends without succeeding.
   * Forced release (M5-2) marks the run `aborted`/`lost` so partial outputs stay
   * discoverable per the M4-4 retention contract. Optional: absent while the
   * run is live or the agent has no active run.
   */
  runStatus?: RunStatus | null;
  /**
   * M5-3 (§20.2): per-agent reconnect credential. Issued at registration/spawn
   * and rotated on every successful reconnect. A reconnect request must present
   * the current credential; a stale process holding an old credential is
   * rejected. Null only for legacy records before reconnect existed.
   */
  reconnectCredential: string | null;
  /**
   * M5-3 (§20.2): connection IDs that have been superseded by a newer
   * reconnect. A superseded connection must not continue sending accepted
   * events; the broker rejects sends whose principal connection is listed here.
   */
  supersededConnectionIds: ConnectionId[];
  /** Spawner-decided lifetime: persistent agents become reusable (idle) on settle; temporary agents await release/termination. */
  persistent: boolean;
  /**
   * Optional immutable standing instructions bound at spawn (null/absent when omitted).
   */
  standingInstructions?: string | null;
  lastHeartbeatAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentFilter {
  projectId?: ProjectId;
  persona?: PersonaId;
  status?: AgentStatus;
  role?: AgentRole;
}

export interface AgentView {
  agentId: AgentId;
  persona: PersonaId;
  role: AgentRole;
  status: AgentStatus;
  activeTaskId?: TaskId;
  activeRunId?: RunId;
  runStatus?: RunStatus | null;
  surfaceId?: SurfaceId;
  workspaceId?: WorkspaceId;
  model?: string;
  lastHeartbeatAt?: string;
  /**
   * When served via BrokerServer: true iff the agent has a live socket bind
   * in ClientMessageDeliveryService. Registration alone may still set a
   * non-terminal status while connected is false.
   */
  connected: boolean;
  persistent?: boolean;
  standingInstructions?: string | null;
}
