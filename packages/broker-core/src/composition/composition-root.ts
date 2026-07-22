import type { Clock } from "@contracts/ports/clock";
import type { IdGenerator } from "@contracts/ports/id-generator";
import type { AuditLogger } from "@contracts/ports/audit-logger";
import type { AgentRegistry } from "@contracts/ports/agent-registry";
import type { TaskRepository } from "@contracts/ports/task-repository";
import type { TaskManager } from "@contracts/ports/task-manager";
import type { MessageRepository } from "@contracts/ports/message-repository";
import type { LeaseRepository } from "@contracts/ports/lease-repository";
import type { MessageBroker } from "@contracts/ports/message-broker";
import type { PersonaStore } from "@contracts/ports/persona-store";
import type { ProjectRepository } from "@contracts/ports/project-repository";
import type { ArtifactStore } from "@contracts/ports/artifact-store";
import type { WorkspaceManager } from "@contracts/ports/workspace-manager";
import type { SurfaceManager } from "@contracts/ports/surface-manager";
import type { SurfaceBackend } from "@contracts/ports/surface-backend";
import type { PiRuntimeAdapter as PiRuntimeAdapterPort } from "@contracts/ports/pi-runtime-adapter";
import type { SpawnRequestRepository } from "@contracts/ports/spawn-request-repository";
import type { RunResultRepository } from "@contracts/ports/run-result-repository";
import type { PersonaDefinition } from "@contracts/persona";
import type { ProjectConfig } from "@contracts/ports/project-repository";
import type { AgentId, InstanceId, ProjectId } from "@contracts/ids";
import { parseInstanceId } from "@contracts/ids";
import { OrchestratorLeaseConflictError } from "@contracts/errors";
import type { OrchestratorLease } from "@contracts/leases";

import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
import { InMemoryTaskRepository } from "../infrastructure/in-memory/in-memory-task-repository";
import { RepositoryTaskManager } from "../infrastructure/task/repository-task-manager";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository";
import { InMemoryLeaseRepository } from "../infrastructure/in-memory/in-memory-lease-repository";
import { InMemorySpawnRequestRepository } from "../infrastructure/in-memory/in-memory-spawn-request-repository";
import { InMemoryRunResultRepository } from "../infrastructure/in-memory/in-memory-run-result-repository";
import { InMemoryPersonaStore } from "../infrastructure/in-memory/in-memory-persona-store";
import { InMemoryProjectRepository } from "../infrastructure/in-memory/in-memory-project-repository";
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { ScopedArtifactStore } from "@contracts/artifact-scope";
import { InMemoryWorkspaceManager } from "../infrastructure/in-memory/in-memory-workspace-manager";
import { FakeGitBackend } from "../test-support/fake-git-backend";
import { FakeSurfaceManager } from "../infrastructure/in-memory/fake-surface-manager";
import { DelegatingSurfaceManager } from "../infrastructure/surface/delegating-surface-manager";
import { SafeSurfaceBackend } from "../infrastructure/surface/safe-surface-backend";
import { FakePiRuntimeAdapter } from "../infrastructure/in-memory/fake-pi-runtime-adapter";
import { InMemoryMessageBroker } from "../infrastructure/in-memory/in-memory-message-broker";
import { OrchestratorLeaseService } from "../application/orchestrator-lease-service";
import { OrchestratorService } from "../application/orchestrator-service";
import { ArtifactReuseDecider } from "../application/artifact-reuse-decider";
import { TaskRetryService } from "../application/task-retry-service";
import { Broker } from "../application/broker";
import { BrokerAgentMessagingPolicy } from "../application/agent-messaging-policy";
import { BrokerControlPlanePolicy } from "../application/control-plane-policy";
import { HeartbeatMonitor } from "../application/heartbeat-monitor";
import { ReconciliationLoop } from "../application/reconciliation-loop";
import { BrokerServer } from "../application/broker-server";
import {
  createSqliteStores,
  openSqlite,
  RandomIdGenerator,
  SystemClock,
  type SqliteStoresConfig,
} from "@broker/persistence-sqlite";
import { GitCliBackend } from "../infrastructure/git/git-cli-backend";
import { PiRuntimeAdapter, ProcessPiCli, SafePiCli } from "@broker/runtime";
import type { BrokerClient } from "@contracts/ports/broker-client";

export interface CompositionRoot {
  instanceId: InstanceId;
  clock: Clock;
  ids: IdGenerator;
  audit: AuditLogger;
  registry: AgentRegistry;
  taskRepository: TaskRepository;
  taskManager: TaskManager;
  messageRepository: MessageRepository;
  leaseRepository: LeaseRepository;
  spawnRequestRepository: SpawnRequestRepository;
  runResults: RunResultRepository;
  personaStore: PersonaStore;
  projectRepository: ProjectRepository;
  artifactStore: ArtifactStore;
  workspaceManager: WorkspaceManager;
  surfaceManager: SurfaceManager;
  runtime: PiRuntimeAdapterPort;
  leaseService: OrchestratorLeaseService;
  broker: MessageBroker;
  orchestrator: OrchestratorService;
  /** M5-6: lost-run task retry (idempotent reuse + §18 budget + §22 events). */
  taskRetry: TaskRetryService;
  /** M4-2: re-run reuse decision, made in the orchestrator layer from the manifest. */
  artifactReuse: ArtifactReuseDecider;
}

export function createInMemoryCompositionRoot(
  seedPersonas: PersonaDefinition[] = [],
  seedProjects: ProjectConfig[] = [],
): CompositionRoot {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const taskRepository = new InMemoryTaskRepository();
  const taskManager = new RepositoryTaskManager(taskRepository);
  const messageRepository = new InMemoryMessageRepository();
  const leaseRepository = new InMemoryLeaseRepository();
  const personaStore = new InMemoryPersonaStore();
  for (const persona of seedPersonas) {
    personaStore.seed(persona);
  }
  const projectRepository = new InMemoryProjectRepository(seedProjects);
  const artifactStore = new ScopedArtifactStore(new InMemoryArtifactStore(clock), {
    resolver: projectRepository,
    audit,
    clock,
    ids,
  });
  const workspaceManager = new InMemoryWorkspaceManager(ids, new FakeGitBackend());
  const surfaceManager = new FakeSurfaceManager(ids);
  const runtime = new FakePiRuntimeAdapter(ids);
  const spawnRequests = new InMemorySpawnRequestRepository();
  const runResults = new InMemoryRunResultRepository();
  const leaseService = new OrchestratorLeaseService(leaseRepository, clock, ids, audit);
  const broker = new InMemoryMessageBroker(messageRepository, registry, clock, ids, audit);
  const orchestrator = new OrchestratorService(
    registry,
    leaseService,
    broker,
    personaStore,
    audit,
    clock,
    ids,
    new ArtifactReuseDecider(artifactStore),
    new TaskRetryService(
      taskManager,
      new ArtifactReuseDecider(artifactStore),
      audit,
      clock,
      ids,
    ),
  );
  return {
    instanceId: parseInstanceId(ids.generate("instance")),
    clock,
    ids,
    audit,
    registry,
    taskRepository,
    taskManager,
    messageRepository,
    leaseRepository,
    spawnRequestRepository: spawnRequests,
    runResults,
    personaStore,
    projectRepository,
    artifactStore,
    workspaceManager,
    surfaceManager,
    runtime,
    leaseService,
    broker,
    orchestrator,
    taskRetry: new TaskRetryService(
      taskManager,
      new ArtifactReuseDecider(artifactStore),
      audit,
      clock,
      ids,
    ),
    artifactReuse: new ArtifactReuseDecider(artifactStore),
  };
}

export interface RealCompositionOptions {
  dbPath: string;
  live?: boolean;
  socketPath?: string;
  personaSeed?: PersonaDefinition[];
  projectSeed?: ProjectConfig[];
  workspaceBaseDir?: string;
  /** M1.6 #11: allow writer personas (disabled by default; requires isolated worktrees). */
  allowWriterAgents?: boolean;
  /** M3-4: max concurrent writable worktrees per (project, baseRef). Default 4. */
  maxWriterWorktrees?: number;
  /** M2.6: heartbeat staleness threshold before an agent is marked `disconnected`. */
  heartbeatTimeoutMs?: number;
  /** Terminal driver (cmux, tmux, etc.). Defaults to {@link SafeSurfaceBackend}. */
  surfaceBackend?: SurfaceBackend;
  /** Override the full surface manager (rare; prefer surfaceBackend). */
  surfaceManager?: SurfaceManager;
}

export interface BrokerCompositionRoot extends CompositionRoot {
  brokerClient: Broker;
  heartbeatMonitor: HeartbeatMonitor;
  /** M5-5 (§8.6): periodic reconciliation loop (created + started by {@link startBroker}). */
  reconciliationLoop?: ReconciliationLoop;
}

export function createBrokerCompositionRoot(
  options: RealCompositionOptions,
): BrokerCompositionRoot {
  const clock = new SystemClock();
  const ids = new RandomIdGenerator();
  const audit = new RecordingAuditLogger();
  const storeConfig: SqliteStoresConfig = { clock, ids, git: new GitCliBackend() };
  if (options.personaSeed) storeConfig.personaSeed = options.personaSeed;
  if (options.projectSeed) storeConfig.projectSeed = options.projectSeed;
  if (options.workspaceBaseDir) storeConfig.workspaceBaseDir = options.workspaceBaseDir;
  if (options.maxWriterWorktrees !== undefined)
    storeConfig.maxWriterWorktrees = options.maxWriterWorktrees;
  const db = openSqlite(options.dbPath);
  const stores = createSqliteStores(db, storeConfig);
  const surfaceBackend = options.surfaceBackend ?? new SafeSurfaceBackend();
  const surfaceManager =
    options.surfaceManager ?? new DelegatingSurfaceManager(surfaceBackend);
  const runtime = new PiRuntimeAdapter(
    options.live ? new ProcessPiCli(surfaceBackend) : new SafePiCli(),
  );
  const leaseService = new OrchestratorLeaseService(stores.leases, clock, ids, audit);
  const broker = new InMemoryMessageBroker(stores.messages, stores.registry, clock, ids, audit);
  const messagingPolicy = new BrokerAgentMessagingPolicy();
  const controlPlanePolicy = new BrokerControlPlanePolicy();
  const artifactStore = new ScopedArtifactStore(stores.artifacts, {
    resolver: stores.projects,
    audit,
    clock,
    ids,
  });
  const taskManager = new RepositoryTaskManager(stores.tasks);
  const orchestrator = new OrchestratorService(
    stores.registry,
    leaseService,
    broker,
    stores.personas,
    audit,
    clock,
    ids,
    new ArtifactReuseDecider(artifactStore),
    new TaskRetryService(taskManager, new ArtifactReuseDecider(artifactStore), audit, clock, ids),
  );
  const brokerClient = new Broker({
    registry: stores.registry,
    broker,
    messages: stores.messages,
    taskManager,
    runtime,
    surfaces: surfaceManager,
    workspaces: stores.workspaces,
    personas: stores.personas,
    spawnRequests: stores.spawnRequests,
    projects: stores.projects,
    artifacts: artifactStore,
    runResults: stores.runResults,
    audit,
    clock,
    ids,
    lease: leaseService,
    allowWriterAgents: options.allowWriterAgents ?? false,
    brokerSocketPath: options.socketPath ?? "",
    messagingPolicy,
    controlPlanePolicy,
  });
  const heartbeatMonitor = new HeartbeatMonitor(
    stores.registry,
    clock,
    options.heartbeatTimeoutMs ?? 5000,
  );
  heartbeatMonitor.start();
  return {
    instanceId: parseInstanceId(ids.generate("instance")),
    clock,
    ids,
    audit,
    registry: stores.registry,
    taskRepository: stores.tasks,
    taskManager,
    messageRepository: stores.messages,
    leaseRepository: stores.leases,
    spawnRequestRepository: stores.spawnRequests,
    runResults: stores.runResults,
    personaStore: stores.personas,
    projectRepository: stores.projects,
    artifactStore,
    workspaceManager: stores.workspaces,
    surfaceManager,
    runtime,
    leaseService,
    broker,
    orchestrator,
    artifactReuse: new ArtifactReuseDecider(artifactStore),
    taskRetry: new TaskRetryService(
      taskManager,
      new ArtifactReuseDecider(artifactStore),
      audit,
      clock,
      ids,
    ),
    brokerClient,
    heartbeatMonitor,
  };
}

export function createBrokerServer(
  broker: BrokerClient,
  socketPath: string,
  deps: Pick<CompositionRoot, "messageRepository" | "clock">,
): BrokerServer {
  return new BrokerServer(broker, {
    socketPath,
    messages: deps.messageRepository,
    clock: deps.clock,
  });
}

/**
 * M5-4 (blueprint §20.3) broker startup / restart sequence. Runs the full
 * restart-recovery lifecycle for a broker process:
 *   - re-acquire the persisted orchestrator lease (heartbeat renewal if still
 *     valid -> same fencing token; a conflicting holder is rejected, so a
 *     restarted broker never spawns a second authoritative orchestrator —
 *     M5-7 split-brain prevention);
 *   - reopen the Unix socket (BrokerServer unlinks + re-listens);
 *   - run {@link Broker.recover}, which loads durable state, marks old
 *     connections disconnected, retains leases to expiry, reconciles cmux
 *     surfaces, waits for reconnecting agents, and marks unrecovered runs
 *     `lost`/`orphaned` while preserving artifacts + workspaces.
 *
 * Returns the acquired lease (with its fencing token) so the caller can drive
 * the renewal loop and issue privileged commands.
 */
export interface StartBrokerOptions {
  projectId: ProjectId;
  orchestratorId: AgentId;
  instanceId: InstanceId;
  /** How long recovery waits for agents to reconnect before orphaning runs. */
  reconnectWaitMs?: number;
  /** M5-5 (§8.6): interval between periodic reconciliation passes (ms). Default 30_000. */
  reconcileIntervalMs?: number;
  /**
   * When true, a conflict with a still-valid lease is treated as an orphaned
   * holder (previous broker process gone) and taken over. Use only when the
   * caller already verified no live broker socket exists — concurrent second
   * orchestrators must keep the default (conflict) fencing behavior.
   */
  orphanTakeover?: boolean;
}

export async function startBroker(
  root: BrokerCompositionRoot,
  server: BrokerServer,
  options: StartBrokerOptions,
): Promise<OrchestratorLease> {
  // Re-acquire the orchestrator lease. Same holder+instance -> heartbeat
  // renewal (token unchanged, lease retained to expiry). A different holder
  // while the lease is valid throws OrchestratorLeaseConflictError, fencing
  // any second orchestrator — unless orphanTakeover (fresh broker after a
  // dead socket) replaces the orphaned row.
  let lease: OrchestratorLease;
  try {
    lease = await root.leaseService.acquireOrchestrator(
      options.projectId,
      options.orchestratorId,
      options.instanceId,
    );
  } catch (error) {
    if (!(options.orphanTakeover && error instanceof OrchestratorLeaseConflictError)) {
      throw error;
    }
    lease = await root.leaseService.takeover(
      options.projectId,
      options.orchestratorId,
      options.instanceId,
    );
  }
  // Reopen the Unix socket (BrokerServer unlinks any stale socket and listens).
  await server.start();
  // Broker restart recovery (§20.3 steps 1-9).
  await root.brokerClient.recover(
    {
      projectId: options.projectId,
      holderAgentId: options.orchestratorId,
      holderInstanceId: options.instanceId,
      fencingToken: lease.fencingToken,
    },
    { projectId: options.projectId, reconnectWaitMs: options.reconnectWaitMs ?? 0 },
  );
  // M5-5 (§8.6): start the periodic reconciliation loop. It uses the freshly
  // acquired lease credentials each tick (fenced by M5-7) and the same
  // project/orchestrator identity as this broker instance.
  const reconciliationLoop = new ReconciliationLoop({
    broker: root.brokerClient,
    lease: root.leaseService,
    audit: root.audit,
    projectId: options.projectId,
    orchestratorId: options.orchestratorId,
    instanceId: options.instanceId,
    intervalMs: options.reconcileIntervalMs ?? 30_000,
  });
  root.reconciliationLoop = reconciliationLoop;
  reconciliationLoop.start();
  return lease;
}
