# Multi-Agent Orchestration System Blueprint — Version 2

## 1. Objective

Build a local-first multi-agent orchestration platform around **Pi**, **cmux**, and a durable **control-plane broker**.

A human works through one visible **Orchestrator Agent**. The orchestrator can create multiple specialist agents, each running as an independent Pi session in its own cmux pane. Agents communicate through the broker, operate under versioned persona and project policies, and produce durable task results and artifacts.

The system must support today's interactive workflow without locking the architecture to Pi CLI, Pi SDK, cmux, or a particular message transport.

---

## 2. Design principles

1. **Control plane and execution plane are separate.**  
   The broker decides identity, authorization, routing, task ownership, and lifecycle. Pi performs agent work. cmux displays and hosts terminal processes.

2. **Agents are workers; tasks are durable units of work.**  
   Agent state, task state, and individual Pi run state are not interchangeable.

3. **The broker is authoritative; prompts are not security boundaries.**  
   Tool availability, spawn authority, project isolation, and release authority must be enforced in code.

4. **At-least-once delivery, idempotent handling.**  
   Do not claim exactly-once messaging. Every command and message carries an idempotency key and acknowledgement.

5. **One writer per workspace by default.**  
   Multiple agents must not silently edit the same working tree. Use read-only roles or isolated Git worktrees.

6. **Durable outcomes over conversational outcomes.**  
   Important results are persisted as artifacts and task records, not trusted to exist only in chat history.

7. **Visible execution without terminal scraping.**  
   cmux panes are for human observation. Runtime state comes from structured lifecycle events and broker connections.

8. **Adapters at every external boundary.**  
   Pi runtime, cmux, persistence, transport, workspaces, and artifact storage are replaceable implementations.

9. **Recovery is a normal code path.**  
   Broker restart, agent reconnect, stale panes, duplicate messages, and interrupted tasks must be designed from the beginning.

10. **Build vertical slices, not a framework all at once.**  
    The first milestone should prove a complete spawn → execute → reply → release flow.

---

## 3. Scope

### 3.1 Version 1 goals

- One active orchestrator per project.
- Multiple visible specialist agents in independent cmux panes.
- Persona-driven system prompt, model, tools, skills, and extensions.
- Orchestrator-to-specialist and specialist-to-specialist messaging.
- Accurate connected, idle, working, settling, and disconnected status.
- Durable task records and result artifacts.
- Graceful and forced release.
- Isolated workspaces for agents that can modify code.
- Broker and agent recovery after restart or disconnect.

### 3.2 Explicit non-goals for Version 1

- Multi-machine execution.
- Cloud scheduling.
- Fully autonomous DAG pipelines.
- Shared global memory across agents.
- Automatic merging of conflicting code changes.
- A browser dashboard.
- Billing or multi-tenant hosting.
- Guaranteed exactly-once execution.

---

## 4. System model

Separate the system into four planes.

```text
┌──────────────────────────────────────────────────────────────┐
│ Human Interaction Plane                                      │
│ Orchestrator Pi TUI + visible specialist cmux panes          │
└──────────────────────────────┬───────────────────────────────┘
                               │ agency tools / runtime events
┌──────────────────────────────▼───────────────────────────────┐
│ Control Plane                                                 │
│ Broker, registry, leases, authorization, tasks, routing,      │
│ budgets, recovery, audit log                                  │
└──────────────────────────────┬───────────────────────────────┘
                               │ spawn/control/message contracts
┌──────────────────────────────▼───────────────────────────────┐
│ Execution Plane                                               │
│ Pi runtime adapters, agent extension/worker, model/tool runs  │
└──────────────────────────────┬───────────────────────────────┘
                               │ workspace + artifact operations
┌──────────────────────────────▼───────────────────────────────┐
│ Resource Plane                                                │
│ cmux surfaces, Git worktrees, files, artifacts, SQLite        │
└──────────────────────────────────────────────────────────────┘
```

### Source-of-truth ownership

| Concern | Authority |
|---|---|
| Agent identity and connection | Broker registry |
| Orchestrator exclusivity | Broker lease with fencing token |
| Task state and assignment | Task service |
| Current Pi turn/run state | Pi runtime adapter events |
| Pane existence | cmux surface manager |
| Files modified by an agent | Workspace manager |
| Durable output | Artifact store |
| Effective tools/model/prompt | Resolved agent configuration |
| Historical record | Append-only audit event log |

---

## 5. Core entities

Do not collapse these IDs into one identifier.

```ts
type ProjectId = string;
type AgentId = string;        // Logical active agent instance
type PersonaId = string;      // Versioned role definition
type ConnectionId = string;   // Current broker socket connection
type SessionId = string;      // Pi session identity
type SurfaceId = string;      // Durable cmux surface identity
type WorkspaceId = string;    // Repo/worktree allocation
type TaskId = string;         // Durable unit of work
type RunId = string;          // One execution attempt for a task
type MessageId = string;
type ArtifactId = string;
type LeaseId = string;
```

### Why `TaskId` and `RunId` differ

A task can survive an agent crash and be retried. Each retry creates a new run.

```text
Task review-auth
  ├── Run 1 → agent disconnected
  └── Run 2 → completed
```

The result belongs to the task; diagnostics and usage belong to each run.

---

## 6. Identity and lease model

### 6.1 Project identity

Use explicit project configuration:

```yaml
# .multi-agent/project.yml
schemaVersion: 1
id: nxtrol
name: Nxtrol
root: .
```

Do not derive authority solely from a directory name.

### 6.2 Orchestrator identity

Logical identity:

```text
<projectId>:orchestrator
```

Example:

```text
nxtrol:orchestrator
```

Only one orchestrator lease may be active per project.

A lease must contain a monotonically increasing **fencing token**:

```ts
interface OrchestratorLease {
  leaseId: LeaseId;
  projectId: ProjectId;
  agentId: AgentId;
  fencingToken: number;
  expiresAt: string;
}
```

Every privileged command includes the fencing token. The broker rejects commands from an expired or superseded orchestrator, even if an old process is still alive.

### 6.3 Specialist identity

```text
<projectId>:<persona>:<short-random-id>
```

Example:

```text
nxtrol:reviewer:k7p4
```

Agent identity is allocated by the broker before process launch. The child claims it with a short-lived, one-time registration token.

---

## 7. State machines

### 7.1 Agent lifecycle

```ts
type AgentStatus =
  | "allocated"
  | "starting"
  | "connecting"
  | "ready"
  | "idle"
  | "working"
  | "settling"
  | "draining"
  | "disconnected"
  | "failed"
  | "terminated";
```

```text
allocated
  → starting
  → connecting
  → ready
  → idle
  → working
  → settling
  → idle

working/idle → draining → terminated
any live state → disconnected
starting/connecting/working → failed
```

Definitions:

- **ready:** registered and configured, but startup synchronization may still be finishing.
- **idle:** able to accept a new task immediately.
- **working:** Pi is processing a model turn or tool sequence.
- **settling:** the visible answer may exist, but automatic retry, compaction, queued work, result publishing, or task finalization is still pending.
- **draining:** no new tasks accepted; finish current work and terminate.

Use Pi's settled lifecycle signal rather than treating the first assistant completion as final.

### 7.2 Task lifecycle

```ts
type TaskStatus =
  | "created"
  | "queued"
  | "assigned"
  | "running"
  | "blocked"
  | "completing"
  | "completed"
  | "failed"
  | "cancelled"
  | "orphaned";
```

```text
created → queued → assigned → running → completing → completed
                            ↘ blocked ↗
                            ↘ failed
                            ↘ cancelled
agent lost without recovery → orphaned
```

### 7.3 Run lifecycle

```ts
type RunStatus =
  | "pending"
  | "started"
  | "active"
  | "settling"
  | "succeeded"
  | "failed"
  | "aborted"
  | "lost";
```

One agent may have at most one active model-bound run in Version 1. Messages may be queued while the run is active.

### 7.4 Message lifecycle

```ts
type MessageStatus =
  | "accepted"
  | "queued"
  | "delivered"
  | "acknowledged"
  | "expired"
  | "rejected";
```

---

## 8. Control-plane components

### 8.1 Broker API

The broker is a control-plane service, not one large class. Internally separate registration, routing, leases, tasks, and reconciliation.

```ts
interface BrokerClient {
  register(request: RegisterAgentRequest): Promise<RegisterAgentResult>;
  heartbeat(request: HeartbeatRequest): Promise<void>;
  disconnect(request: DisconnectRequest): Promise<void>;

  send(message: AgentMessage): Promise<MessageReceipt>;
  acknowledge(messageId: MessageId): Promise<void>;

  listAgents(filter?: AgentFilter): Promise<AgentView[]>;
  getTask(taskId: TaskId): Promise<TaskRecord | null>;

  requestSpawn(request: SpawnRequest): Promise<SpawnReceipt>;
  requestRelease(request: ReleaseRequest): Promise<ReleaseReceipt>;
}
```

### 8.2 Agent Registry

```ts
interface AgentRegistry {
  allocate(input: AllocateAgentInput): Promise<AgentRecord>;
  bindConnection(input: BindConnectionInput): Promise<AgentRecord>;
  updateStatus(input: AgentStatusUpdate): Promise<void>;
  heartbeat(agentId: AgentId, connectionId: ConnectionId): Promise<void>;
  markDisconnected(agentId: AgentId, reason: string): Promise<void>;
  terminate(agentId: AgentId, reason: string): Promise<void>;
  get(agentId: AgentId): Promise<AgentRecord | null>;
  list(filter?: AgentFilter): Promise<AgentRecord[]>;
}
```

The registry stores current materialized state. Historical transitions belong in the audit event log.

### 8.3 Task Service

```ts
interface TaskService {
  create(input: CreateTaskInput): Promise<TaskRecord>;
  assign(taskId: TaskId, agentId: AgentId): Promise<RunRecord>;
  start(runId: RunId): Promise<void>;
  block(runId: RunId, reason: string): Promise<void>;
  complete(runId: RunId, result: TaskResult): Promise<void>;
  fail(runId: RunId, failure: RunFailure): Promise<void>;
  retry(taskId: TaskId, agentId: AgentId): Promise<RunRecord>;
  cancel(taskId: TaskId, reason: string): Promise<void>;
}
```

The task service, not the model, decides whether a task is officially completed.

### 8.4 Message Router

```ts
interface MessageRouter {
  route(message: AgentMessage): Promise<MessageReceipt>;
  deliverPending(agentId: AgentId): Promise<number>;
  expire(now: string): Promise<number>;
}
```

Version 1 delivery guarantee:

```text
At least once until acknowledged or expired.
```

Every recipient maintains recently processed message IDs to make delivery idempotent.

### 8.5 Lease Service

```ts
interface LeaseService {
  acquireOrchestrator(projectId: ProjectId, agentId: AgentId): Promise<OrchestratorLease>;
  renew(leaseId: LeaseId, fencingToken: number): Promise<OrchestratorLease>;
  release(leaseId: LeaseId, fencingToken: number): Promise<void>;
  validate(projectId: ProjectId, fencingToken: number): Promise<boolean>;
}
```

### 8.6 Reconciler

A periodic reconciler compares broker state with external reality.

```ts
interface Reconciler {
  reconcileAgents(): Promise<ReconciliationReport>;
  reconcileSurfaces(): Promise<ReconciliationReport>;
  reconcileWorkspaces(): Promise<ReconciliationReport>;
  reconcileTasks(): Promise<ReconciliationReport>;
}
```

It detects:

- registered agent with no live connection;
- live connection with expired identity;
- cmux pane manually closed;
- orphan Pi process;
- active task whose agent disappeared;
- unused worktree after termination;
- stale orchestrator lease.

---

## 9. Execution-plane interfaces

### 9.1 Pi Runtime Adapter

```ts
interface PiRuntimeAdapter {
  launch(input: RuntimeLaunchRequest): Promise<RuntimeHandle>;
  restore(input: RuntimeRestoreRequest): Promise<RuntimeHandle>;
  deliver(input: RuntimeDelivery): Promise<void>;
  abort(sessionId: SessionId): Promise<void>;
  updateConfiguration(input: RuntimeConfigurationUpdate): Promise<void>;
  shutdown(sessionId: SessionId): Promise<void>;
  subscribe(handler: RuntimeEventHandler): Unsubscribe;
}
```

Normalized runtime delivery:

```ts
interface RuntimeDelivery {
  sessionId: SessionId;
  messageId: MessageId;
  text: string;
  requestedMode: "steer" | "followUp" | "nextTurn";
}
```

Normalization rules:

```text
Runtime working + steer     → Pi steering input
Runtime working + followUp  → Pi follow-up queue
Runtime working + nextTurn  → normal queued turn
Runtime idle + any mode     → start a normal prompt
Runtime disconnected        → leave broker message queued
```

### 9.2 Runtime implementations

Support two replaceable implementations:

```text
A. Pi CLI + orchestration extension
B. Pi SDK worker + native InteractiveMode
```

Do not build both initially. Start with the current proven CLI + extension implementation unless a specific SDK-only capability is required.

### 9.3 Pi extension responsibilities

The extension loaded into each Pi session should:

- establish the broker connection at session start;
- authenticate with the preallocated agent identity;
- map Pi lifecycle events to normalized runtime events;
- receive broker deliveries and inject them into Pi;
- expose permitted agency tools;
- expose the current task context;
- publish progress/result/artifact messages;
- reconnect after broker interruption;
- avoid implementing broker policy locally.

The extension must not infer authority from its system prompt.

---

## 10. Presentation and process layer

### 10.1 cmux Surface Manager

```ts
interface SurfaceManager {
  create(input: CreateSurfaceRequest): Promise<SurfaceHandle>;
  launch(surfaceId: SurfaceId, command: LaunchCommand): Promise<void>;
  focus(surfaceId: SurfaceId): Promise<void>;
  close(surfaceId: SurfaceId): Promise<void>;
  exists(surfaceId: SurfaceId): Promise<boolean>;
  list(projectId: ProjectId): Promise<SurfaceHandle[]>;
}
```

cmux responsibilities:

- create visible panes;
- host a real terminal process;
- provide durable surface identity;
- allow human observation and optional focus;
- close a specific child independently.

cmux is not responsible for:

- task state;
- message routing;
- agent authorization;
- completion detection;
- result persistence.

---

## 11. Workspace isolation

This is mandatory for coding agents.

### 11.1 Workspace modes

```ts
type WorkspaceMode =
  | "shared-readonly"
  | "shared-writer"
  | "git-worktree"
  | "temporary-copy";
```

Recommended defaults:

| Persona | Default mode |
|---|---|
| Researcher | shared-readonly |
| Planner | shared-readonly |
| Reviewer | shared-readonly |
| Implementer | git-worktree |
| Test fixer | git-worktree |
| Orchestrator | shared-readonly or controlled writer |

`shared-writer` should be disallowed unless explicitly requested because parallel edits can corrupt or overwrite work.

### 11.2 Workspace Manager

```ts
interface WorkspaceManager {
  allocate(input: WorkspaceRequest): Promise<WorkspaceHandle>;
  inspect(workspaceId: WorkspaceId): Promise<WorkspaceStatus>;
  collectChanges(workspaceId: WorkspaceId): Promise<ChangeSet>;
  release(workspaceId: WorkspaceId, policy: WorkspaceReleasePolicy): Promise<void>;
}
```

A Git worktree allocation should record:

- base repository and base commit;
- worktree path;
- generated branch name;
- owning agent and task;
- dirty state;
- resulting commit or patch;
- cleanup state.

### 11.3 Integration strategy

Version 1 must not automatically merge code.

An implementer returns one of:

```text
commit SHA
branch name
patch artifact
worktree path
```

The orchestrator or a dedicated integration agent reviews and applies the change.

---

## 12. Persona and capability model

Personas are versioned configuration templates, not trusted authorities.

### 12.1 Persona schema

```yaml
schemaVersion: 1
id: implementer
version: 1.0.0
description: Implements scoped code changes and tests
role: specialist

model:
  primary: openai/gpt-5.6
  fallbacks: []
  thinkingLevel: high

prompt:
  systemFile: prompts/implementer.md
  additions: []

capabilities:
  tools:
    mode: include-only
    items: [read, grep, find, ls, edit, write, bash]
  skills:
    mode: include-only
    items: [implementation, testing]
  extensions:
    mode: exclude-only
    items: [pi-subagents]

communication:
  canSpawn: false
  canMessageAgents: true
  allowedRecipientRoles: [orchestrator, reviewer, planner]
  reportProgress: true

workspace:
  mode: git-worktree
  writeAccess: true

artifacts:
  defaultMode: optional
  resultFormat: markdown

limits:
  maxActiveTasks: 1
  taskTimeoutMinutes: 45
  maxToolCalls: 300
  maxChildren: 0

runtime:
  paneDirection: right
  autoRelease: false
```

### 12.2 Capability resolution

Resolve effective configuration in this order:

```text
platform hard limits
→ project policy
→ persona definition
→ task-specific restrictions
→ spawn request overrides
```

Rules:

- Deny always wins.
- Spawn overrides may reduce capability but cannot expand past project/persona limits.
- The broker authorizes control-plane actions.
- The Pi runtime enforces the resolved tool/resource list.
- Security-sensitive configuration must be included in the audit record.

### 12.3 Project policy example

```yaml
schemaVersion: 1
limits:
  maxAgents: 6
  maxWriterAgents: 2
  maxTaskMinutes: 60

capabilities:
  forbiddenTools: []
  forbiddenExtensions: [pi-subagents]
  allowSpecialistMessaging: true
  allowSpecialistSpawn: false

workspace:
  requireIsolationForWriters: true
```

---

## 13. Spawn protocol

### 13.1 Tool contract

```ts
interface AgentSpawnInput {
  persona: PersonaId;
  task: string;
  nameHint?: string;
  workspaceMode?: WorkspaceMode;
  paneDirection?: "left" | "right" | "up" | "down";
  expectsReply?: boolean;
  artifactMode?: "none" | "optional" | "required";
  timeoutMinutes?: number;
  overrides?: RestrictedAgentOverrides;
  idempotencyKey: string;
}
```

```ts
interface AgentSpawnResult {
  requestId: string;
  agentId: AgentId;
  taskId: TaskId;
  runId: RunId;
  status: "accepted" | "starting" | "ready" | "failed";
  sessionId?: SessionId;
  surfaceId?: SurfaceId;
  workspaceId?: WorkspaceId;
  error?: StructuredError;
}
```

### 13.2 Spawn sequence

```text
1. Receive agent_spawn with orchestrator fencing token.
2. Validate orchestrator lease and idempotency key.
3. Load project policy and persona version.
4. Resolve effective capabilities and limits.
5. Check project concurrency and budget limits.
6. Create durable task and pending run.
7. Allocate agent ID and one-time registration token.
8. Allocate workspace.
9. Create cmux surface.
10. Launch Pi process with resolved runtime configuration.
11. Child connects and claims the allocated identity.
12. Broker binds connection, Pi session, pane, and workspace IDs.
13. Mark agent idle/ready.
14. Assign and deliver the initial task.
15. Mark task/run active after runtime acknowledgement.
16. Return the full spawn receipt.
```

### 13.3 Compensating cleanup

If a step fails, undo completed resources in reverse order:

```text
invalidate token
abort runtime
close pane
release workspace
mark run failed
mark agent failed/terminated
preserve diagnostics
```

Spawn must be idempotent: retrying with the same idempotency key returns the original receipt rather than creating another agent.

---

## 14. Messaging protocol

### 14.1 Envelope

```ts
interface AgentMessage {
  schemaVersion: 1;
  messageId: MessageId;
  idempotencyKey: string;
  correlationId: string;
  causationId?: string;

  projectId: ProjectId;
  taskId?: TaskId;
  runId?: RunId;

  from: AgentId | "human" | "system";
  to: AgentId;

  type:
    | "task"
    | "instruction"
    | "question"
    | "reply"
    | "progress"
    | "artifact"
    | "control";

  requestedDelivery: "steer" | "followUp" | "nextTurn";
  urgency: "normal" | "high";
  expectsReply: boolean;
  expiresAt?: string;

  body: {
    text: string;
    artifactIds?: ArtifactId[];
    metadata?: Record<string, unknown>;
  };

  createdAt: string;
}
```

### 14.2 Receipt

```ts
interface MessageReceipt {
  messageId: MessageId;
  status: "delivered" | "queued" | "duplicate" | "rejected";
  normalizedDelivery?: "steer" | "followUp" | "nextTurn";
  recipientStatus?: AgentStatus;
  reason?: string;
}
```

### 14.3 Specialist-to-specialist communication

Allowed only when:

- agents belong to the same project;
- sender persona policy allows messaging;
- recipient role is permitted;
- project policy allows specialist communication;
- message is not a privileged control operation.

A specialist cannot use messaging to bypass spawn, workspace, or tool policy.

---

## 15. Task context and reply routing

Do not rely on a transient boolean such as `workingForOrchestrator`.

```ts
interface ActiveTaskContext {
  taskId: TaskId;
  runId: RunId;
  correlationId: string;
  source: "human" | "agent" | "pipeline";
  senderAgentId?: AgentId;
  recipientAgentId: AgentId;
  expectsReply: boolean;
  artifactMode: "none" | "optional" | "required";
  startedAt: string;
}
```

Rules:

1. Context is persisted by the broker and mirrored into the agent extension.
2. Context is activated only when the runtime acknowledges task delivery.
3. Follow-up instructions inherit the existing task unless they explicitly create a new task.
4. A human message may create a separate task rather than overwriting an orchestrator-owned task.
5. Task context is cleared only after result publication and task finalization.
6. `agent_task_context` lets the model inspect the active context.
7. Reply routing is performed by code using `senderAgentId`; the model does not need to guess where to send the result.

---

## 16. Artifact and result protocol

### 16.1 Artifact Store

```ts
interface ArtifactStore {
  create(input: CreateArtifactInput): Promise<ArtifactRecord>;
  append(artifactId: ArtifactId, entry: ArtifactLogEntry): Promise<void>;
  finalize(artifactId: ArtifactId, result: ArtifactFinalization): Promise<void>;
  fail(artifactId: ArtifactId, failure: StructuredError): Promise<void>;
  get(artifactId: ArtifactId): Promise<ArtifactRecord | null>;
  listByTask(taskId: TaskId): Promise<ArtifactRecord[]>;
}
```

### 16.2 Layout

```text
.multi-agent/
  artifacts/
    <task-id>/
      manifest.json
      runs/
        <run-id>/
          progress.jsonl
          result.md
          diagnostics.json
          attachments/
```

### 16.3 Manifest

```ts
interface ArtifactManifest {
  schemaVersion: 1;
  artifactId: ArtifactId;
  projectId: ProjectId;
  taskId: TaskId;
  runId: RunId;
  producerAgentId: AgentId;
  type: "plan" | "review" | "patch" | "report" | "log" | "other";
  status: "open" | "complete" | "incomplete" | "failed";
  files: ArtifactFile[];
  createdAt: string;
  updatedAt: string;
}
```

### 16.4 Artifact modes

- **none:** normal structured reply is sufficient.
- **optional:** agent may persist output when it is large or durable value is high.
- **required:** create the artifact before execution; append progress; task cannot complete until the artifact is finalized or explicitly failed.

Do not require every internal reasoning step to be logged. Record observable progress, actions, decisions, tool outcomes, and failure points—not private chain-of-thought.

### 16.5 Task result

```ts
interface TaskResult {
  summary: string;
  outcome: "completed" | "partial" | "failed";
  artifactIds: ArtifactId[];
  changeSet?: ChangeSetReference;
  warnings: string[];
  nextActions: string[];
}
```

---

## 17. Agency tools

### 17.1 Orchestrator-only

```text
agent_spawn
agent_release
agent_retry_task
```

### 17.2 Available to permitted agents

```text
agents_list
agent_get
agent_send_message
agent_task_context
agent_task_result
agent_artifact_publish
```

### 17.3 `agent_release`

```ts
interface AgentReleaseInput {
  agentId: AgentId;
  mode?: "graceful" | "force";
  preserveWorkspace?: boolean;
  idempotencyKey: string;
}
```

Graceful release:

```text
mark agent draining
reject new task assignments
finish active run
publish result/artifacts
wait for settled
shutdown Pi
close pane
release or preserve workspace
mark terminated
```

Forced release:

```text
cancel task or mark run aborted
abort Pi runtime
close pane
preserve partial artifacts and workspace state
mark terminated
```

Release is idempotent.

### 17.4 `agents_list`

Return a machine-readable object, not only formatted text:

```ts
interface AgentView {
  agentId: AgentId;
  persona: PersonaId;
  status: AgentStatus;
  activeTaskId?: TaskId;
  activeRunId?: RunId;
  surfaceId?: SurfaceId;
  workspaceId?: WorkspaceId;
  model?: string;
  lastHeartbeatAt?: string;
  connected: boolean;
}
```

---

## 18. Limits and budgets

Prevent uncontrolled agent creation and runaway tasks.

```ts
interface ProjectLimits {
  maxAgents: number;
  maxWriterAgents: number;
  maxAgentsPerPersona: number;
  maxTaskDurationMinutes: number;
  maxQueuedMessagesPerAgent: number;
  maxArtifactBytesPerTask: number;
  maxSpawnDepth: number;
}
```

Version 1 should default to:

- only orchestrator may spawn;
- spawn depth of one;
- finite maximum agents per project;
- one active task per specialist;
- explicit timeout per task;
- message queue bounds;
- artifact size bounds.

Model token/cost limits can be added if the runtime exposes reliable usage data.

---

## 19. Persistence model

Use **SQLite in WAL mode** for the local broker rather than many unrelated JSON state files.

Suggested tables:

```text
projects
orchestrator_leases
agents
connections
tasks
runs
messages
message_receipts
workspaces
surfaces
artifacts
audit_events
idempotency_keys
```

Use JSON columns only for flexible metadata, not for core relational state.

The append-only `audit_events` table records important transitions. Materialized tables store current state for fast queries.

---

## 20. Heartbeats, reconnect, and recovery

### 20.1 Connection defaults

```text
heartbeat interval: 5 seconds
suspect after:       15 seconds
reconnect grace:     30 seconds
```

Make these configurable.

### 20.2 Agent reconnect

A reconnect request includes:

- agent ID;
- session ID;
- previous connection ID;
- reconnect credential;
- last acknowledged broker sequence number.

The broker:

1. validates identity;
2. creates a new connection ID;
3. marks the old connection superseded;
4. replays unacknowledged messages;
5. restores current task context;
6. reconciles runtime, pane, and workspace state.

### 20.3 Broker restart

On startup:

1. load durable state;
2. mark old connections disconnected;
3. retain leases only until expiry;
4. reopen the socket;
5. wait for reconnecting agents;
6. reconcile cmux surfaces and processes;
7. mark unrecovered runs lost/orphaned;
8. preserve artifacts and workspaces;
9. allow controlled retry or release.

### 20.4 Split-brain prevention

Fencing tokens prevent an old orchestrator process from issuing accepted privileged commands after a replacement has acquired the lease.

---

## 21. Security model

Pi extensions execute with the permissions of the Pi process, so tool lists and prompts are not a complete sandbox.

Minimum safeguards:

- trust only versioned local extensions;
- one-time child registration tokens;
- Unix socket permissions restricted to the user;
- same-project message validation;
- broker-side authorization for spawn/release;
- deny-wins capability resolution;
- isolated worktrees for writers;
- optional container/sandbox runtime for higher-risk roles;
- audit privileged operations;
- never pass secrets in prompts or message bodies when an environment/secret reference can be used.

Threats to address:

- specialist impersonating orchestrator;
- stale orchestrator retaining control;
- child claiming another agent's ID;
- message replay;
- duplicate spawn requests;
- path traversal in workspace/artifact paths;
- unauthorized cross-project messaging;
- malicious persona/extension code;
- child process surviving after release.

---

## 22. Observability

### 22.1 Normalized events

```ts
interface SystemEvent {
  eventId: string;
  sequence: number;
  projectId: ProjectId;
  agentId?: AgentId;
  taskId?: TaskId;
  runId?: RunId;
  type: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}
```

Minimum event families:

```text
agent.allocated
agent.connected
agent.status_changed
agent.disconnected
agent.reconnected
agent.terminated

runtime.turn_started
runtime.tool_started
runtime.tool_finished
runtime.settled
runtime.failed

task.created
task.assigned
task.started
task.blocked
task.completed
task.failed
task.orphaned

message.accepted
message.delivered
message.acknowledged
message.expired

workspace.allocated
workspace.dirty
workspace.released

artifact.created
artifact.finalized
artifact.failed

surface.created
surface.closed
surface.missing
```

### 22.2 Human visibility

cmux panes remain the primary live visual display. Add concise pane titles/status indicators:

```text
[reviewer:k7p4] working · task review-auth
[planner:8q1c] idle
[implementer:2m9x] draining
```

---

## 23. Recommended repository structure

```text
multi-agent/
  apps/
    broker/
      src/main.ts
    agent-worker/
      src/main.ts
    cli/
      src/main.ts

  packages/
    contracts/
      src/
        ids.ts
        agents.ts
        tasks.ts
        messages.ts
        personas.ts
        artifacts.ts
        events.ts
        errors.ts

    broker-core/
      src/
        registry.ts
        tasks.ts
        router.ts
        leases.ts
        authorization.ts
        reconciler.ts

    broker-transport-unix/
      src/
        server.ts
        client.ts
        framing.ts
        reconnect.ts

    persistence-sqlite/
      src/
        database.ts
        migrations/
        repositories/

    pi-extension/
      src/
        index.ts
        broker-client.ts
        lifecycle-adapter.ts
        task-context.ts
        delivery-adapter.ts
        tools/

    runtime/
      src/
        runtime-adapter.ts
        pi-cli-runtime.ts
        pi-sdk-runtime.ts

    cmux-adapter/
      src/
        surface-manager.ts
        launcher.ts
        parser.ts

    workspace/
      src/
        workspace-manager.ts
        git-worktree-manager.ts

    personas/
      src/
        schema.ts
        loader.ts
        resolver.ts

    artifacts/
      src/
        artifact-store.ts
        manifests.ts

  config/
    personas/
      orchestrator.yml
      planner.yml
      reviewer.yml
      implementer.yml
    prompts/

  tests/
    contract/
    integration/
    end-to-end/
    failure/
```

---

## 24. Build strategy: vertical milestones

### Milestone 0 — Architecture shell

Build:

- shared contracts and schemas;
- structured error type;
- fake broker/runtime/surface/workspace adapters;
- persona loader and policy resolver;
- state-machine tests.

Demo:

```text
fake orchestrator → fake spawn → fake task → fake result → fake release
```

### Milestone 1 — One complete real child flow

Build:

- Unix socket broker;
- SQLite persistence;
- one orchestrator lease;
- Pi extension broker connection;
- cmux pane spawn;
- one specialist persona;
- initial task delivery;
- final reply;
- independent close.

Do not add specialist-to-specialist messaging yet.

Acceptance:

```text
Human asks orchestrator to spawn reviewer.
Reviewer opens visibly, completes task, replies, and is released.
```

### Milestone 2 — Multiple agents and reliable messaging

Build:

- multiple specialists;
- idempotent spawn;
- message queues and acknowledgement;
- steer/follow-up/next-turn normalization;
- list/get tools;
- status mapping and heartbeats.

### Milestone 3 — Workspace isolation

Build:

- Git worktree manager;
- read-only vs writer policies;
- change-set collection;
- preserve/release workspace controls;
- writer concurrency limits.

### Milestone 4 — Durable tasks and artifacts

Build:

- task/run records;
- artifact manifests;
- required-artifact mode;
- progress and result publishing;
- partial result preservation.

### Milestone 5 — Recovery and graceful draining

Build:

- broker restart recovery;
- agent reconnect and replay;
- surface/workspace reconciliation;
- graceful and force release;
- task retry after lost runs;
- orchestrator fencing.

### Milestone 6 — Specialist collaboration

Build:

- specialist-to-specialist policy;
- direct questions/replies;
- correlation and causation tracking;
- prevention of control-plane privilege escalation.

### Milestone 7 — Pipeline readiness

Add contracts only:

- task dependencies;
- artifact input/output declarations;
- task completion events;
- scheduler interface.

Do not implement a full scheduler until interactive orchestration is reliable.

---

## 25. Essential acceptance tests

### Orchestrator exclusivity

- Second orchestrator is rejected while the first lease is valid.
- Old orchestrator commands are rejected after fencing token changes.

### Idempotent spawn

- Repeating the same spawn request does not create a duplicate pane or agent.

### Multiple agents

- Two agents with the same persona receive unique IDs and independent panes.
- Closing one does not affect the other.

### Messaging

- Steering reaches only the selected active agent.
- An idle agent receives the message as a new normal turn.
- Duplicate delivery is acknowledged but processed once.

### Task correctness

- Agent turn completion does not prematurely mark the task complete.
- Task completes only after result/artifact publication and runtime settlement.

### Workspace isolation

- Two writer agents cannot share the same writable working tree.
- Each worktree records its base commit and resulting changes.

### Graceful release

- Working agent becomes draining, completes, settles, publishes result, then closes.

### Forced release

- Active runtime aborts, pane closes, partial artifact and dirty workspace remain discoverable.

### Disconnect and reconnect

- Agent reconnects with the same logical identity.
- Unacknowledged messages are replayed.
- Superseded connection cannot continue sending accepted events.

### Broker restart

- Existing agents can reconnect.
- Missing panes and lost runs are reconciled.
- No duplicate orchestrator is created.

### Security

- Specialist spawn request is rejected by broker.
- Cross-project message is rejected.
- Expired one-time registration token cannot claim an agent ID.

---

## 26. Architecture decisions for Version 1

Use these defaults unless implementation evidence requires a change:

| Decision | Version 1 choice |
|---|---|
| Broker transport | Unix domain socket |
| Persistence | SQLite with WAL |
| Runtime | Pi CLI + orchestration extension |
| Terminal presentation | One cmux pane per agent |
| Delivery guarantee | At least once + idempotent consumers |
| Orchestrator exclusivity | Lease + fencing token |
| Writer isolation | Git worktree per writer agent |
| Agent concurrency | One active task per specialist |
| Spawn authority | Orchestrator only, broker enforced |
| Agent status authority | Structured Pi lifecycle events |
| Important outputs | Durable artifact + structured task result |
| Auto merge | Not supported |
| Full pipelines | Deferred |

---

## 27. Open decisions to resolve during implementation

1. Whether the Pi CLI extension provides every required control operation or a Pi SDK worker is needed.
2. Whether a human message to a busy specialist creates a new task or attaches to the active task.
3. Whether completed agents remain idle for reuse or are released by default.
4. How long completed worktrees are retained.
5. Whether model usage and token budgets can be enforced reliably across providers.
6. Whether progress events are model-authored, runtime-derived, or both.
7. Whether artifacts live inside the project or in a user-level state directory.
8. How a future integration agent applies worktree changes safely.

Record each resolved item as an Architecture Decision Record.

---

## 28. Instruction to the implementation agent

Build this system incrementally. Do not start by creating every package and class in the final diagram.

For each milestone:

1. Implement the smallest end-to-end vertical slice.
2. Keep external dependencies behind interfaces.
3. Validate all wire messages and YAML with runtime schemas.
4. Persist state transitions before reporting success.
5. Make commands idempotent.
6. Add failure-injection tests, not only happy-path tests.
7. Emit structured events for every lifecycle transition.
8. Preserve useful diagnostics and partial outputs.
9. Keep the current working implementation available behind a fallback path during migration.
10. Update the blueprint and add an ADR when real Pi or cmux behaviour differs from an assumption.

### First production-worthy milestone

The first production-worthy milestone is complete when:

- one project has exactly one authoritative orchestrator;
- the orchestrator can spawn two independently visible specialists;
- each specialist has a resolved persona and isolated policy;
- writer agents receive separate Git worktrees;
- messages are routed and acknowledged reliably;
- statuses are lifecycle-derived rather than inferred from terminal output;
- each task produces a structured result;
- either specialist can be gracefully or forcibly released;
- broker restart and agent reconnect do not duplicate identities or lose durable task state.

---

## 29. Implementation references

- Pi extension lifecycle, tools, commands, user-message injection, and runtime controls: **Pi Extensions documentation**.
- Pi SDK runtime, sessions, persistence, and interactive/runtime architecture: **Pi SDK documentation**.
- Pi project trust and extension security boundaries: **Pi Security documentation**.
- Pi persisted session model: **Pi Sessions documentation**.
- cmux pane creation, identification, sending commands, closing surfaces, and socket API: **cmux CLI/API documentation**.

Use the current official documentation while implementing; do not copy API signatures from this blueprint without verifying the installed Pi and cmux versions.

---

## Mandatory Code Quality and Modularity Rules

The implementation must also comply with the companion document:

`multi-agent-code-writing-guidelines.md`

At minimum:

- Every major component must have a separate interface and implementation.
- Broker, registry, task, message, runtime, cmux, persona, workspace, artifact, and Pi tool logic must remain in separate modules.
- Source files should normally remain under 200 lines and must not exceed 350 lines without a documented reason.
- Functions must remain focused, with a default maximum complexity of 10.
- Pi-, cmux-, persistence-, and transport-specific code must remain behind adapters.
- Application services must contain use-case logic; transport and tool handlers must remain thin.
- Each component must include unit tests when introduced.
- Interchangeable implementations must share contract test suites.
- CI must reject circular dependencies, forbidden dependency directions, oversized source files, excessive complexity, and untested application logic.
- The implementation agent must propose files, interfaces, failure cases, and tests before coding each slice.

