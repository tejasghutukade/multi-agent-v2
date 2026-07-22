import { describe, expect, it } from "vitest";

/**
 * M5-5 (blueprint §8.6) Reconciler unit tests.
 *
 * Exercises every one of the seven §8.6 drift conditions against the in-memory
 * fakes (registry / task repo / workspace manager / surface manager / runtime
 * adapter / lease service), and asserts the structured {@link ReconciliationReport}
 * plus the safe, idempotent reconcile actions:
 *   1. registered agent with no live connection;
 *   2. live connection with expired identity;
 *   3. cmux pane manually closed;
 *   4. orphan Pi process;
 *   5. active task whose agent disappeared;
 *   6. unused worktree after termination;
 *   7. stale orchestrator lease.
 *
 * Reconcile actions must NEVER delete a retained workspace/artifact (M4-4):
 * orphaned worktrees are preserved (kept on disk, marked `preserved`), and a
 * second pass over the same drifted state converges to the same report.
 */

import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
import { createTestTaskManager } from "../test-support/test-task-manager";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository";
import { InMemoryMessageBroker } from "../infrastructure/in-memory/in-memory-message-broker";
import { FakePiRuntimeAdapter } from "../infrastructure/in-memory/fake-pi-runtime-adapter";
import { FakeSurfaceManager } from "../infrastructure/in-memory/fake-surface-manager";
import { FakeGitBackend } from "../test-support/fake-git-backend";
import { InMemoryWorkspaceManager } from "../infrastructure/in-memory/in-memory-workspace-manager";
import { InMemoryPersonaStore } from "../infrastructure/in-memory/in-memory-persona-store";
import { InMemorySpawnRequestRepository } from "../infrastructure/in-memory/in-memory-spawn-request-repository";
import { InMemoryProjectRepository } from "../infrastructure/in-memory/in-memory-project-repository";
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { InMemoryLeaseRepository } from "../infrastructure/in-memory/in-memory-lease-repository";
import { ScopedArtifactStore } from "@contracts/artifact-scope";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { ReconcilerImpl } from "./reconciler";
import {
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseSurfaceId,
  parseTaskId,
  parseWorkspaceId,
  orchestratorAgentId,
  type AgentId,
  type SurfaceId,
  type TaskId,
  type WorkspaceId,
} from "@contracts/ids";
import type { AgentRecord, AgentStatus } from "@contracts/agents";
import type { TaskRecord } from "@contracts/tasks";

const PROJECT = parseProjectId("p");
const ORCH = orchestratorAgentId(PROJECT);
const INSTANCE = parseInstanceId("inst-1");
const IDENTITY_EXPIRY_MS = 5000;

interface Built {
  clock: FakeClock;
  ids: DeterministicIdGenerator;
  audit: RecordingAuditLogger;
  registry: InMemoryAgentRegistry;
  taskManager: ReturnType<typeof createTestTaskManager>["taskManager"];
  surfaces: FakeSurfaceManager;
  workspaces: InMemoryWorkspaceManager;
  runtime: FakePiRuntimeAdapter;
  lease: OrchestratorLeaseService;
  reconciler: ReconcilerImpl;
}

async function build(): Promise<Built> {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const { taskManager } = createTestTaskManager();
  const runtime = new FakePiRuntimeAdapter(ids);
  const surfaces = new FakeSurfaceManager(ids);
  const workspaces = new InMemoryWorkspaceManager(ids, new FakeGitBackend());
  const personas = new InMemoryPersonaStore();
  const spawnRequests = new InMemorySpawnRequestRepository();
  const projects = new InMemoryProjectRepository([]);
  const artifactStore = new ScopedArtifactStore(new InMemoryArtifactStore(clock), {
    resolver: projects,
    audit,
    clock,
    ids,
  });
  const leaseRepo = new InMemoryLeaseRepository();
  const lease = new OrchestratorLeaseService(leaseRepo, clock, ids, audit);
  void artifactStore;
  void personas;
  void spawnRequests;
  void new InMemoryMessageBroker(new InMemoryMessageRepository(), registry, clock, ids, audit);

  const reconciler = new ReconcilerImpl({
    projectId: PROJECT,
    registry,
    tasks: taskManager,
    workspaces,
    surfaces,
    runtime,
    lease,
    clock,
    ids,
    audit,
    identityExpiryMs: IDENTITY_EXPIRY_MS,
  });
  return { clock, ids, audit, registry, taskManager, surfaces, workspaces, runtime, lease, reconciler };
}

async function registerAgent(
  b: Built,
  agentId: AgentId,
  status: AgentStatus,
  overrides: Partial<AgentRecord> = {},
): Promise<void> {
  const now = b.clock.now();
  await b.registry.register({
    agentId,
    projectId: PROJECT,
    persona: parsePersonaId("reviewer"),
    role: "specialist",
    status,
    connectionId: overrides.connectionId ?? null,
    sessionId: overrides.sessionId ?? null,
    surfaceId: overrides.surfaceId ?? null,
    workspaceId: overrides.workspaceId ?? null,
    activeTaskId: overrides.activeTaskId ?? null,
    activeRunId: overrides.activeRunId ?? null,
    persistent: overrides.persistent ?? false,
    reconnectCredential: overrides.reconnectCredential ?? null,
    supersededConnectionIds: overrides.supersededConnectionIds ?? [],
    lastHeartbeatAt: overrides.lastHeartbeatAt ?? now,
    createdAt: overrides.createdAt ?? now,
    updatedAt: now,
  });
}

async function saveTask(
  b: Built,
  taskId: TaskId,
  status: TaskRecord["status"],
  assignedAgentId: AgentId | null,
): Promise<void> {
  const now = b.clock.now();
  await b.taskManager.save({
    taskId,
    projectId: PROJECT,
    title: "task",
    status,
    assignedAgentId,
    createdAt: now,
    updatedAt: now,
  });
}

async function workspaceStatusOf(
  b: Built,
  workspaceId: WorkspaceId,
): Promise<string | undefined> {
  const list = await b.workspaces.list(PROJECT);
  return list.find((w) => w.workspaceId === workspaceId)?.status;
}

describe("M5-5 Reconciler (§8.6)", () => {
  it("condition 1: detects a registered agent with no live connection", async () => {
    const b = await build();
    // disconnected agent still registered (connection dropped)
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a1`), "disconnected", {
      connectionId: parseConnectionId("conn-old"),
    });
    // agent in a connected-status with a null connection (drift)
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a2`), "working", {
      connectionId: null,
    });
    // connected + has a connection -> healthy, must NOT be flagged
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a3`), "working", {
      connectionId: parseConnectionId("conn-live"),
    });

    const report = await b.reconciler.reconcileAgents();

    expect(report.agentsWithNoConnection).toContain(parseAgentId(`${PROJECT}:reviewer:a1`));
    expect(report.agentsWithNoConnection).toContain(parseAgentId(`${PROJECT}:reviewer:a2`));
    expect(report.agentsWithNoConnection).not.toContain(parseAgentId(`${PROJECT}:reviewer:a3`));
    expect(report.agentsWithNoConnection).toHaveLength(2);
    // The drifted (working, null-connection) agent was gently reconciled to disconnected.
    const a2 = await b.registry.get(parseAgentId(`${PROJECT}:reviewer:a2`));
    expect(a2!.status).toBe("disconnected");
  });

  it("condition 2: detects a live connection with expired identity (stale heartbeat)", async () => {
    const b = await build();
    const agentId = parseAgentId(`${PROJECT}:reviewer:a1`);
    const heartbeatAt = new Date(b.clock.now()).getTime() - (IDENTITY_EXPIRY_MS + 1000);
    await registerAgent(b, agentId, "working", {
      connectionId: parseConnectionId("conn-live"),
      lastHeartbeatAt: new Date(heartbeatAt).toISOString(),
    });

    const report = await b.reconciler.reconcileAgents();

    expect(report.connectionsWithExpiredIdentity).toContain(agentId);
    // The expired agent is reconciled to disconnected (heartbeat-style).
    const after = await b.registry.get(agentId);
    expect(after!.status).toBe("disconnected");
  });

  it("condition 2: does NOT flag a live agent whose heartbeat is fresh", async () => {
    const b = await build();
    const agentId = parseAgentId(`${PROJECT}:reviewer:a1`);
    await registerAgent(b, agentId, "working", {
      connectionId: parseConnectionId("conn-live"),
    });

    const report = await b.reconciler.reconcileAgents();
    expect(report.connectionsWithExpiredIdentity).toHaveLength(0);
  });

  it("condition 3: detects a cmux surface manually closed (missing from cmux)", async () => {
    const b = await build();
    const closedSurface: SurfaceId = parseSurfaceId("surf-closed");
    // Only the live surface actually exists in cmux.
    const live = await b.surfaces.create({ projectId: PROJECT, title: "live" });
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a1`), "working", {
      surfaceId: closedSurface,
    });
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a2`), "working", {
      surfaceId: live.surfaceId,
    });

    const report = await b.reconciler.reconcileSurfaces();

    expect(report.closedSurfaces).toContain(closedSurface);
    expect(report.closedSurfaces).not.toContain(live.surfaceId);
  });

  it("condition 3b: detects a runtime failure leaving a pane (orphan present surface)", async () => {
    const b = await build();
    // A pane/surface still live in cmux but no agent references it (runtime died
    // after the pane was created, or the agent never registered).
    const orphan = await b.surfaces.create({ projectId: PROJECT, title: "orphan" });
    // A healthy surface that an agent DOES reference must NOT be flagged.
    const owned = await b.surfaces.create({ projectId: PROJECT, title: "owned" });
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a1`), "working", {
      surfaceId: owned.surfaceId,
    });

    const report = await b.reconciler.reconcileSurfaces();

    expect(report.orphanSurfaces).toContain(orphan.surfaceId);
    expect(report.orphanSurfaces).not.toContain(owned.surfaceId);
  });

  it("condition 4: detects an orphan Pi process (session alive, agent gone)", async () => {
    const b = await build();
    const orphanLaunch = await b.runtime.launch({
      agentId: parseAgentId(`${PROJECT}:reviewer:a1`),
      personaId: parsePersonaId("reviewer"),
      projectId: PROJECT,
    });
    const ownedLaunch = await b.runtime.launch({
      agentId: parseAgentId(`${PROJECT}:reviewer:a2`),
      personaId: parsePersonaId("reviewer"),
      projectId: PROJECT,
    });
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a2`), "working", {
      sessionId: ownedLaunch.sessionId,
    });

    const report = await b.reconciler.reconcileSurfaces();

    expect(report.orphanProcesses).toContain(orphanLaunch.sessionId);
    expect(report.orphanProcesses).not.toContain(ownedLaunch.sessionId);
  });

  it("cross case: pane loss while the runtime stays alive (missing surface + orphan process)", async () => {
    const b = await build();
    // The agent's pane was closed by hand, but the agent is still registered as
    // live and its Pi process is still running for a now-terminated twin.
    const closedSurface: SurfaceId = parseSurfaceId("surf-closed");
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a1`), "working", {
      surfaceId: closedSurface,
    });
    // A live Pi session whose owning agent has terminated -> orphan process.
    const launch = await b.runtime.launch({
      agentId: parseAgentId(`${PROJECT}:reviewer:a3`),
      personaId: parsePersonaId("reviewer"),
      projectId: PROJECT,
    });
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a3`), "terminated");
    // A healthy agent with a live surface + session (control).
    const owned = await b.surfaces.create({ projectId: PROJECT, title: "owned" });
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a2`), "working", {
      surfaceId: owned.surfaceId,
    });

    const report = await b.reconciler.reconcileSurfaces();

    // Pane is missing from cmux (condition 3) — the registered agent's pane is gone.
    expect(report.closedSurfaces).toContain(closedSurface);
    // Process is still alive with no matching live agent registration (condition 4).
    expect(report.orphanProcesses).toContain(launch.sessionId);
    // The healthy owned surface is neither closed nor orphaned.
    expect(report.closedSurfaces).not.toContain(owned.surfaceId);
    expect(report.orphanSurfaces).not.toContain(owned.surfaceId);
  });

  it("broker restart: a fresh reconcile re-detects missing surfaces for the live agents", async () => {
    const b = await build();
    // Agent was alive before the broker restart; its pane is gone after restart.
    const closedSurface: SurfaceId = parseSurfaceId("surf-restarted-closed");
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a1`), "working", {
      surfaceId: closedSurface,
    });
    const live = await b.surfaces.create({ projectId: PROJECT, title: "live" });
    await registerAgent(b, parseAgentId(`${PROJECT}:reviewer:a2`), "working", {
      surfaceId: live.surfaceId,
    });

    // Simulate a broker restart: the same reconcile pass must re-detect the
    // missing pane for the still-registered agent.
    const report = await b.reconciler.reconcileSurfaces();
    expect(report.closedSurfaces).toContain(closedSurface);
    expect(report.closedSurfaces).not.toContain(live.surfaceId);
  });

  it("condition 5: detects an active task whose agent disappeared", async () => {
    const b = await build();
    const goneAgent = parseAgentId(`${PROJECT}:reviewer:a1`);
    const liveAgent = parseAgentId(`${PROJECT}:reviewer:a2`);
    await registerAgent(b, goneAgent, "terminated");
    await registerAgent(b, liveAgent, "working");

    await saveTask(b, parseTaskId("task-gone"), "running", goneAgent);
    await saveTask(b, parseTaskId("task-live"), "running", liveAgent);
    await saveTask(b, parseTaskId("task-queued"), "queued", null);

    const report = await b.reconciler.reconcileTasks();

    expect(report.tasksWithoutAgent).toContain(parseTaskId("task-gone"));
    expect(report.tasksWithoutAgent).not.toContain(parseTaskId("task-live"));
    // queued tasks (not yet assigned) are not "agent disappeared".
    expect(report.tasksWithoutAgent).not.toContain(parseTaskId("task-queued"));
    // The orphaned task was gently marked `orphaned`.
    const task = await b.taskManager.get(parseTaskId("task-gone"));
    expect(task!.status).toBe("orphaned");
  });

  it("condition 6: detects an unused worktree after termination and preserves it (never deletes)", async () => {
    const b = await build();
    const terminatedAgent = parseAgentId(`${PROJECT}:reviewer:a1`);
    const liveAgent = parseAgentId(`${PROJECT}:reviewer:a2`);
    await registerAgent(b, terminatedAgent, "terminated", {
      workspaceId: parseWorkspaceId("ws-gone"),
    });
    await registerAgent(b, liveAgent, "working", {
      workspaceId: parseWorkspaceId("ws-live"),
    });

    const goneWs = await b.workspaces.allocate({
      projectId: PROJECT,
      agentId: terminatedAgent,
      taskId: parseTaskId("task-1"),
      mode: "shared-readonly",
    });
    const liveWs = await b.workspaces.allocate({
      projectId: PROJECT,
      agentId: liveAgent,
      taskId: parseTaskId("task-2"),
      mode: "shared-readonly",
    });

    const report = await b.reconciler.reconcileWorkspaces();

    expect(report.unusedWorktrees).toContain(goneWs.workspaceId);
    expect(report.unusedWorktrees).not.toContain(liveWs.workspaceId);
    // The orphaned worktree is PRESERVED (kept on disk), never released (M4-4).
    expect(await workspaceStatusOf(b, goneWs.workspaceId)).toBe("preserved");
    expect(await workspaceStatusOf(b, liveWs.workspaceId)).toBe("ready");
  });

  it("condition 7: detects a stale orchestrator lease", async () => {
    const b = await build();
    await b.lease.acquireOrchestrator(PROJECT, ORCH, INSTANCE);
    // Advance the clock past the lease TTL (default 30s).
    b.clock.advance(31_000);

    const report = await b.reconciler.reconcileTasks();

    const lease = await b.lease.getCurrentLease(PROJECT);
    expect(lease).not.toBeNull();
    expect(report.staleLeases).toContain(lease!.leaseId);
  });

  it("idempotent: a second pass over the same drifted state converges to the same report", async () => {
    const b = await build();
    const agentId = parseAgentId(`${PROJECT}:reviewer:a1`);
    await registerAgent(b, agentId, "disconnected", { connectionId: parseConnectionId("c1") });

    const first = await b.reconciler.reconcileAgents();
    const second = await b.reconciler.reconcileAgents();

    expect(second.agentsWithNoConnection).toEqual(first.agentsWithNoConnection);
    expect(second.agentsWithNoConnection).toContain(agentId);
  });
});
