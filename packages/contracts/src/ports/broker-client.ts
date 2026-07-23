import type { AgentFilter, AgentRole, AgentStatus, AgentView } from "../agents";

/**
 * WB-0069 — structured lifecycle event the Pi extension connector forwards to
 * the broker. Mirrors broker-core's StructuredLifecycleEvent (kept local here
 * to avoid a contracts->broker-core import cycle); the broker maps it through
 * the existing lifecycle-event-mapper, preserving the WB-0037 invariant.
 */
export interface StructuredLifecycleEvent {
  type:
    | "session.initialized"
    | "agent.ready"
    | "agent.idle"
    | "run.started"
    | "run.working"
    | "run.settling"
    | "agent.settled"
    | "run.failed"
    | "agent.disconnected"
    | "session.terminated";
  agentId: AgentId;
  runId?: RunId | null;
  sessionId?: string;
}
import type {
  AgentId,
  ArtifactId,
  ConnectionId,
  InstanceId,
  MessageId,
  PersonaId,
  ProjectId,
  RunId,
  SessionId,
  SurfaceId,
  TaskId,
  WorkspaceId,
} from "../ids";
import type { AgentMessage, MessageReceipt, StoredMessage } from "../messages";
import type { TaskRecord } from "../tasks";
import type { ArtifactInputDeclaration, ArtifactOutputDeclaration } from "../artifacts";
import type { RunRecord, RunResult, RunOutcome } from "../runs";
import type { ArtifactType } from "../artifacts";
import type { SystemEvent } from "../events";
import type { WorkspaceHandle, WorkspaceMode } from "./workspace-manager";
import type { ResourcePolicy } from "./pi-runtime-adapter";
import type {
  ControlPlaneLeaseKind,
  OrchestratorAuth,
  OrchestratorLease,
  ReleaseMode,
} from "../leases";
import type { EventHandler, Unsubscribe } from "./audit-logger";

export interface RegisterAgentRequest {
  projectId: ProjectId;
  agentId: AgentId;
  persona: PersonaId;
  role: AgentRole;
  status?: AgentStatus;
  connectionId?: ConnectionId | null;
  sessionId?: SessionId | null;
  surfaceId?: SurfaceId | null;
  workspaceId?: WorkspaceId | null;
  activeTaskId?: TaskId | null;
  activeRunId?: RunId | null;
  idempotencyKey?: string;
  /** Spawner-decided lifetime (M2). Carried when an agent is registered directly; spawn is the canonical source. */
  persistent?: boolean;
  /** M5-3 (§20.2): reconnect credential bound to the agent for future reconnect handshakes. */
  reconnectCredential?: string | null;
}

export interface RegisterAgentResult {
  agentId: AgentId;
  status: AgentStatus;
}

export interface HeartbeatRequest {
  agentId: AgentId;
  connectionId: ConnectionId;
  status?: AgentStatus;
}

export interface DisconnectRequest {
  agentId: AgentId;
  reason?: string;
}

/**
 * M5-3 (§20.2) agent reconnect handshake. The agent rejoins with the same
 * logical identity; the broker validates it, issues a new connection ID, marks
 * the previous connection superseded, replays unacknowledged messages, and
 * restores task/runtime/pane/workspace context.
 */
export interface ReconnectRequest {
  agentId: AgentId;
  sessionId: SessionId | null;
  previousConnectionId: ConnectionId | null;
  reconnectCredential: string;
  /** Client's acknowledged broker sequence watermark (informational; replay is driven by acknowledgedAt). */
  lastAckedSeq?: number;
  /** Optional caller-supplied new connection ID; otherwise the broker mints one. */
  newConnectionId?: ConnectionId | null;
}

/** Result of a successful §20.2 reconnect. */
export interface ReconnectedAgentResult {
  agentId: AgentId;
  connectionId: ConnectionId;
  status: AgentStatus;
  /** Message IDs replayed to the reconnected agent (at-least-once, §26). */
  replayedMessageIds: MessageId[];
  /** Restored task context (active task/run) per §20.2 step 5. */
  restoredTaskId?: TaskId | null;
  restoredRunId?: RunId | null;
  /** Reconciled runtime/pane/workspace state per §20.2 step 6. */
  surfaceId?: SurfaceId | null;
  workspaceId?: WorkspaceId | null;
  sessionId?: SessionId | null;
}

/**
 * Establishes the authenticated principal for a broker connection. Identity is
 * bound here and then derived from the connection context for every subsequent
 * command — it must NEVER be taken from command payloads.
 */
export interface AuthenticateRequest {
  projectId: ProjectId;
  /** Defaults to "orchestrator" when omitted (legacy callers). */
  kind?: ControlPlaneLeaseKind;
  holderAgentId: AgentId;
  holderInstanceId: InstanceId;
  fencingToken: number;
}

export interface AuthenticateResult {
  ok: true;
}

/**
 * Initial task handed to the spawned specialist at spawn time. This is the
 * creation-input form only; the broker materializes it into the authoritative
 * {@link TaskRecord} (which carries the canonical `dependsOn`).
 *
 * `dependsOn` here is the *initial* dependency declaration (M7-1, WB-0046):
 * the broker copies it onto the created `TaskRecord`. It must not be used as a
 * competing source of truth — the stored `TaskRecord` is authoritative and is
 * the form validated by {@link validateDependencyGraph}.
 */
export interface ResolvedAgentTask {
  title: string;
  description: string;
  /**
   * M7-2 spawn-time artifact OUTPUT declarations (creation input only). The
   * broker copies these onto the created `TaskRecord.outputArtifacts` as the
   * canonical, mutable representation. `TaskRecord` remains authoritative for
   * dependency/artifact state after spawn; this field is the initial seed.
   */
  outputArtifacts?: ArtifactOutputDeclaration[];
  /**
   * M7-2 spawn-time artifact INPUT declarations (creation input only). Copied
   * onto the created `TaskRecord.inputArtifacts`. Each entry must reference a
   * valid upstream output (`from.taskId` + `from.outputName`) that the broker
   * resolves against the upstream task's declarations.
   */
  inputArtifacts?: ArtifactInputDeclaration[];
  /** Initial prerequisite task IDs (see TaskRecord.dependsOn). Defaults to [] when omitted. */
  dependsOn?: TaskId[];
}

export interface SpawnRequest {
  projectId: ProjectId;
  agentId?: AgentId;
  persona: PersonaId;
  idempotencyKey: string;
  taskId?: TaskId;
  workspaceMode?: WorkspaceMode;
  /**
   * Attach to an already-preserved workspace instead of allocating a new one
   * (WB-0045 / M6R-8). When set, the spawn reuses the preserved workspace's
   * mode (RO/RW) and location; `workspaceMode` is ignored and the two are
   * mutually exclusive (validated by the broker). The target must be a preserved
   * workspace, otherwise the spawn is rejected.
   */
  attachWorkspaceId?: WorkspaceId;
  /**
   * Optional folder name under `repo/.worktrees/` when allocating a git-worktree.
   * Ignored when `attachWorkspaceId` is set. When omitted, the workspace id is used.
   */
  worktreeName?: string;
  /**
   * Optional immutable standing instructions for this agent (baked into launch
   * system prompt). Omit for no standing block. Not overwritten by later tasks.
   */
  standingInstructions?: string;
  /** Spawner-decided lifetime (M2): persistent agents are reused after settling; temporary agents are released/terminated. Default false. */
  persistent?: boolean;
  initialTask?: ResolvedAgentTask;
  /** Run the spawned agent begins (its active run). Marked 'partial' on aborted release (M4-4). */
  activeRunId?: RunId | null;
  /** Optional per-tenant resource limits forwarded to the runtime at launch. */
  resourcePolicies?: ResourcePolicy;
  /** Structured external correlation reference (reuses WB-0036 ExternalReference). */
  externalReference?: ExternalReference;
}

export interface SpawnReceipt {
  agentId: AgentId;
  surfaceId: SurfaceId;
  sessionId: SessionId;
  workspaceId: WorkspaceId;
  status: AgentStatus;
  /** Active task bound at spawn (when initialTask / taskId was provided). */
  taskId?: TaskId | null;
  /** Active run bound at spawn (when a task was materialized). */
  runId?: RunId | null;
}

/**
 * Generic, non-workboard-specific correlation reference an external orchestrator
 * may attach to a spawn. Carried opaquely by the broker; the broker never
 * interprets its fields (no workboard vocabulary such as ticketId/stageRunId).
 * `metadata` accepts arbitrary string|number|boolean and never rejects unknown
 * keys. Optional: shipped only when an adapter demonstrates the need.
 */
export interface ExternalReference {
  system: string;
  entityType: string;
  entityId: string;
  executionId?: string;
  metadata?: Record<string, string | number | boolean>;
}

/**
 * Result of resolving a generic spawn correlation key (M5.x correlation).
 * The `idempotencyKey` is the durable, retry-safe correlation primitive (see
 * SpawnRequest.idempotencyKey). `runId` is the agent's current active run when
 * one is assigned. `externalRef` is present only if a structured external
 * reference was attached to the spawn.
 */
export interface GetSpawnResult {
  agentId: AgentId;
  taskId: TaskId | null;
  runId?: RunId | null;
  idempotencyKey: string;
  externalRef?: ExternalReference | null;
}

/** M6R-5 (AC-4): filter for the historical {@link BrokerClient.getEvents} query. */
export interface GetEventsFilter {
  /** Restrict to these event types (e.g. [EventType.RunCompleted]). */
  types?: string[];
  projectId?: ProjectId;
  agentId?: AgentId;
  taskId?: TaskId;
  runId?: RunId;
  /** Inclusive lower bound on the event sequence (for replay from an offset). */
  fromSequence?: number;
  /** Max number of events to return (oldest-first). Default: all matching. */
  limit?: number;
}

export interface ReleaseRequest {
  projectId: ProjectId;
  agentId: AgentId;
  reason?: string;
  mode?: ReleaseMode;
  /** Keep the agent's worktree on disk after release (default true). False forces removal. */
  preserveWorkspace?: boolean;
}

export interface ReleaseReceipt {
  agentId: AgentId;
  releasedAt: string;
  mode: ReleaseMode;
  /** Captured when releasing in `forced` mode so partial diagnostics are preserved. */
  diagnostics?: Record<string, unknown>;
}

import type { ReconciliationReport } from "../reconciler";

/**
 * Result of a privileged reconciliation pass (blueprint §8.6). Reconciliation
 * is a privileged command and therefore must carry the current fencing token
 * (M5-7 §20.4): a stale orchestrator's reconcile is rejected after takeover.
 * The structured report (all seven §8.6 conditions) is produced by the
 * dedicated {@link import("../reconciler").Reconciler} and surfaced here for
 * the broker client interface.
 */
export type { ReconciliationReport };

/**
 * Result of a broker restart recovery pass (blueprint §20.3). The broker, on
 * (re)start, loads durable state, marks old connections disconnected, retains
 * leases until expiry, reopens the socket, waits for reconnecting agents, and
 * reconciles surfaces, runs, tasks, artifacts, and workspaces.
 */
export interface RecoveryReport {
  recoveredAt: string;
  /** Project the recovery ran for. */
  projectId: ProjectId;
  /** Agents whose stale (pre-restart) connection was marked disconnected. */
  disconnectedAgentIds: AgentId[];
  /** Runs that could not be recovered and were marked `lost`. */
  lostRunIds: RunId[];
  /** Tasks orphaned because their run was lost and the agent did not reconnect. */
  orphanedTaskIds: TaskId[];
  /** Surfaces expected to be alive but missing from the cmux process. */
  missingSurfaceIds: SurfaceId[];
  /** Workspaces preserved (not reclaimed) so partial/dirty work stays discoverable. */
  preservedWorkspaceIds: WorkspaceId[];
  /** True when a valid orchestrator lease was held for the recovery (no duplicate orchestrator). */
  leaseHeld: boolean;
  /** Fencing token of the lease used for recovery (M5-7 split-brain prevention). */
  fencingToken: number;
}

/**
 * Request to run a broker restart recovery pass (blueprint §20.3). The caller
 * supplies the project and an upper bound (ms) to wait for agents to reconnect
 * before unrecovered runs are marked `lost`/`orphaned`.
 */
export interface RecoverRequest {
  projectId: ProjectId;
  /** How long to wait for agents to reconnect before reconciling lost/orphaned runs. Default 0 (reconcile immediately). */
  reconnectWaitMs?: number;
}

/**
 * Request to retry the project's `orphaned` tasks (M5-6, blueprint §24) as new
 * runs. A privileged command that must carry the current fencing token (M5-7
 * §20.4). `expectedArtifacts` maps a task id to the artifact types its fresh
 * run is expected to (re)produce, so M4-2 can reuse valid prior artifacts
 * instead of regenerating them.
 */
export interface RetryOrphanedRequest {
  projectId: ProjectId;
  /** §18 retry budget; defaults to 3 automatic retries when omitted. */
  maxRetries?: number;
  /**
   * Per-task expected artifact types for M4-2 idempotent reuse. This is a
   * TYPE-ONLY projection of the upstream task's declared `outputArtifacts`
   * (M7-2): the canonical expected types are derived from
   * `expectedArtifactTypesForTask`, so this field never becomes a competing
   * model. It is retained as a narrow retry-optimization convenience and MUST
   * stay consistent with the declarations.
   */
  expectedArtifacts?: Array<{ taskId: TaskId; types: ArtifactType[] }>;
  /** Agent the retried run should be (re)assigned to, if known. */
  assignTo?: AgentId | null;
}

/**
 * M6R-4: generic result payload an agent publishes through the broker-connected
 * tool (e.g. `agent_publish_result`). The agent supplies ONLY result content;
 * the broker resolves the trusted run/task/agent context from the authenticated
 * principal's current active run (never self-asserted by the agent). The core
 * `outcome` enum is generic — workboard-specific values (approved,
 * changes-requested) travel in {@link PublishRunResultRequest.data}, not the enum.
 */
export interface PublishRunResultRequest {
  /** Authenticated agent principal; the broker derives run/task/agent from it. */
  principal: MessagePrincipal;
  /** Generic outcome (no workboard-specific values in the core enum). */
  outcome: RunOutcome;
  /** Human-readable summary of what the run produced. Non-empty. */
  summary: string;
  /** Artifact ids produced by the run (discoverable after broker restart). */
  artifactIds?: string[];
  /** Non-fatal warnings the run produced. */
  warnings?: string[];
  /** Suggested next actions for the orchestrator after this run. */
  nextActions?: string[];
  /** Optional consumer-specific structured payload (workboard data travels here). */
  data?: Record<string, unknown>;
}

/** Result of publishing a run result; echoes the persisted, trusted record. */
export interface PublishRunResultResult {
  result: RunResult;
}

/**
 * WB-0082: register a durable artifact produced by the calling agent's active
 * run. Same trust boundary as {@link PublishRunResultRequest}: the principal is
 * the authenticated connection (server-injected), and the broker resolves the
 * project/task/run context from it — the agent cannot assert them. When `ref`
 * is an existing file the broker records path + size + sha256 into the artifact
 * store; otherwise the artifact record is created without content metadata.
 */
export interface RegisterArtifactRequest {
  /** Authenticated agent principal; the broker derives project/task/run from it. */
  principal: MessagePrincipal;
  /** Logical artifact name (non-empty). */
  name: string;
  /** Artifact reference: an on-disk path or a uri (non-empty). */
  ref: string;
  /** Artifact type; unknown values fall back to "other". */
  type?: string;
}

/** Result of registering an artifact: the persisted id and whether content was recorded. */
export interface RegisterArtifactResult {
  artifactId: ArtifactId;
  /** True when `ref` was an existing file whose path/size/hash were recorded. */
  recorded: boolean;
}

/** One task's retry outcome, mirrored from the orchestrator's {@link TaskRetryResult}. */
export interface RetryOutcome {
  taskId: TaskId;
  retried: boolean;
  exhausted: boolean;
  skipped: boolean;
  reusedArtifactTypes: string[];
  missingArtifactTypes: string[];
  newRunId?: RunId;
  attempt?: number;
}

/** Report of a privileged M5-6 retry pass over a project's orphaned tasks. */
export interface RetryReport {
  projectId: ProjectId;
  scheduled: RetryOutcome[];
  exhausted: RetryOutcome[];
  skipped: RetryOutcome[];
}

/**
 * Who is sending a message. Orchestrator sends authorize via the lease; agents
 * authorize via their registered, non-terminated identity on the connection.
 */
export type MessagePrincipal =
  | { kind: "orchestrator"; auth: OrchestratorAuth }
  | { kind: "stage_router"; auth: OrchestratorAuth }
  | { kind: "agent"; agentId: AgentId; projectId: ProjectId; connectionId: ConnectionId };

export interface BrokerClient {
  /** Server-only: register a sink invoked after a message is stored, for live delivery. */
  setDeliverySink(fn: (message: AgentMessage) => void): void;
  /** M6R-5: subscribe to broker system events (§22 observability). The handler
   *  is invoked for every recorded event. Returns an unsubscribe function. */
  subscribe(handler: EventHandler): Unsubscribe;
  /**
   * M6R-5 (AC-4): historical event query, DISTINCT from live {@link subscribe}.
   * Returns recorded events (oldest-first) filtered by the supplied criteria.
   * Never exposes the internal SQLite repositories — only the projected event
   * stream. Reads from the durable event log, so it works after a restart.
   */
  getEvents(filter?: GetEventsFilter): Promise<SystemEvent[]>;
  authenticate(request: AuthenticateRequest): Promise<AuthenticateResult>;
  register(request: RegisterAgentRequest): Promise<RegisterAgentResult>;
  heartbeat(request: HeartbeatRequest): Promise<void>;
  disconnect(request: DisconnectRequest): Promise<void>;
  reconnect(request: ReconnectRequest): Promise<ReconnectedAgentResult>;
  send(message: AgentMessage, principal: MessagePrincipal): Promise<MessageReceipt>;
  acknowledge(messageId: MessageId): Promise<void>;
  listAgents(filter?: AgentFilter): Promise<AgentView[]>;
  listWorkspaces(projectId: ProjectId): Promise<WorkspaceHandle[]>;
  releaseWorkspace(workspaceId: WorkspaceId): Promise<void>;
  getTask(taskId: TaskId): Promise<TaskRecord | null>;
  getAgent(agentId: AgentId): Promise<AgentView | null>;
  getMessage(messageId: MessageId): Promise<StoredMessage | null>;
  /**
   * M5.x correlation: resolve a spawn by its durable, retry-safe idempotency
   * key. Returns the spawn's agentId/taskId/runId/idempotencyKey (and an
   * optional externalRef) for a known key, or null when the key is unknown.
   * Reads the persisted `spawn_keys` table so it works after a broker restart.
   */
  getSpawn(idempotencyKey: string): Promise<GetSpawnResult | null>;
  /**
   * M5.x: fetch a run's persisted status. Looks up the agent that owns the run
   * via the durable `agents` row (active_run_id/run_status) and returns a
   * RunRecord, or null when no agent holds the run. Run *status* persists on
   * the agents row (§22); run *results* are a separate concern (getRunResult).
   */
  getRun(runId: RunId): Promise<RunRecord | null>;
  /**
   * M5.x: fetch the structured result persisted for a run, or null when none
   * has been published yet. Reads the durable `run_results` table so it works
   * after a broker restart.
   */
  getRunResult(runId: RunId): Promise<RunResult | null>;
  /**
   * M5.x: list every structured result published for a task (oldest-first),
   * one per run. A task with multiple runs yields multiple results.
   */
  listTaskRuns(taskId: TaskId): Promise<RunResult[]>;
  /**
   * M5.x: fetch the selected (final) result for a task — the result of the
   * most recently completed run, or null when the task has no results.
   */
  getTaskResult(taskId: TaskId): Promise<RunResult | null>;
  /**
   * M6R-4: let a real Pi agent publish a generic, structured run result. The
   * broker validates the payload and the agent's active run, resolves the
   * trusted task/run/agent context, and persists the result (idempotent on
   * runId; a conflicting second result or a save after the run is terminal is
   * rejected per WB-0037). Returns the persisted result.
   */
  publishRunResult(request: PublishRunResultRequest): Promise<PublishRunResultResult>;
  /**
   * WB-0082: let a real Pi agent register a durable artifact for its active
   * run (the agent-side counterpart of the `agent_register_artifact` tool).
   * The broker creates the artifact record in the durable store and, when the
   * ref is an existing in-scope file, records path/size/hash (M4-1). The
   * returned artifactId can be included in `publishRunResult.artifactIds`.
   */
  registerArtifact(request: RegisterArtifactRequest): Promise<RegisterArtifactResult>;
  requestSpawn(auth: OrchestratorAuth, request: SpawnRequest): Promise<SpawnReceipt>;
  requestRelease(auth: OrchestratorAuth, request: ReleaseRequest): Promise<ReleaseReceipt>;
  /** Privileged reconciliation pass (§8.6). Rejected unless `auth` carries the current fencing token. */
  reconcile(auth: OrchestratorAuth): Promise<ReconciliationReport>;
  /**
   * M5-4 (blueprint §20.3) broker restart recovery. A privileged command that
   * must carry the current fencing token (M5-7 §20.4): a stale orchestrator's
   * recovery is rejected after a lease takeover, so a restarted broker never
   * spawns a second authoritative orchestrator.
   */
  recover(auth: OrchestratorAuth, request: RecoverRequest): Promise<RecoveryReport>;
  /**
   * Acquire (or renew) the project orchestrator lease, returning a fresh
   * fencing token. Delegates to the existing OrchestratorLeaseService — no
   * domain/state-machine change. The caller authenticates with the returned
   * token before issuing privileged commands (requestSpawn, requestRelease,
   * reconcile, recover, retryOrphanedTasks).
   */
  acquireOrchestratorLease(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
  ): Promise<OrchestratorLease>;
  /**
   * Acquire (or renew) the project stage_router lease slot. Concurrent with
   * the orchestrator lease — workboard holds this while MA2 orch may still
   * hold the orchestrator slot. Authenticate with the returned token before
   * requestSpawn / requestRelease / send.
   */
  acquireStageRouterLease(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
  ): Promise<OrchestratorLease>;
  /**
   * WB-0069 — lifecycle ingestion endpoint. The Pi extension connector forwards
   * *structured* lifecycle events; the broker interprets them via the existing
   * lifecycle-event-mapper (preserving the WB-0037 settle≠complete invariant)
   * and applies transitions through the existing agent/run state machines.
   */
  ingestLifecycle(event: StructuredLifecycleEvent): Promise<void>;
  /**
   * M5-6 (blueprint §24) task retry after lost runs. A privileged command that
   * must carry the current fencing token (M5-7 §20.4): a stale orchestrator's
   * retry pass is rejected after a lease takeover. Retries the project's
   * `orphaned` tasks as new runs, reusing valid prior artifacts (M4-2) and
   * preserving partial outputs (M4-4) within the §18 retry budget.
   */
  retryOrphanedTasks(auth: OrchestratorAuth, request: RetryOrphanedRequest): Promise<RetryReport>;
}
