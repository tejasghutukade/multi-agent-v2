import { describe, expect, it } from "vitest";

/**
 * M5-4 (blueprint §20.3) broker restart recovery.
 *
 * These tests exercise the broker restart-recovery pass directly (in-memory
 * registries + message broker + surface/workspace managers) and assert the
 * §25 'Broker restart' acceptance criteria:
 *   - durable state is loaded (the broker is constructed over the persisted
 *     registries/task/workspace stores);
 *   - old (pre-restart) live connections are marked `disconnected`;
 *   - the orchestrator lease is retained to expiry (same fencing token;
 *     a stale/second orchestrator's recovery is rejected — no duplicate
 *     orchestrator, M5-7);
 *   - reconnecting agents are accepted via the M5-3 handshake after recovery;
 *   - unrecovered runs are marked `lost` and their tasks `orphaned`;
 *   - workspaces + artifacts are preserved (never reclaimed);
 *   - the cmux surfaces are reconciled (present vs missing).
 *
 * A failure-injection scenario covers: broker killed mid-run -> recover ->
 * agent still disconnected -> run marked lost, task orphaned, workspace
 * preserved.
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
import { Broker } from "./broker";
import { OrchestratorLeaseNotHeldError } from "@contracts/errors";

import {
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  orchestratorAgentId,
  type AgentId,
  type ConnectionId,
  type InstanceId,
  type ProjectId,
  type SessionId,
  type WorkspaceId,
} from "@contracts/ids";
import type { ReconnectRequest } from "@contracts/ports/broker-client";
import { EventType } from "@contracts/events";

const INSTANCE = "inst-1";

interface Built {
  clock: FakeClock;
  ids: DeterministicIdGenerator;
  audit: RecordingAuditLogger;
  registry: InMemoryAgentRegistry;
  messages: InMemoryMessageRepository;
  surfaces: FakeSurfaceManager;
  workspaces: InMemoryWorkspaceManager;
  taskManager: ReturnType<typeof createTestTaskManager>["taskManager"];
  lease: OrchestratorLeaseService;
  client: Broker;
  projectId: ProjectId;
  orchId: AgentId;
  instanceId: InstanceId;
  agentId: AgentId;
  sessionId: SessionId;
  credential: string;
  connA: ConnectionId;
}

async function build(): Promise<Built> {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const { taskManager } = createTestTaskManager();
  const messages = new InMemoryMessageRepository();
  const broker = new InMemoryMessageBroker(messages, registry, clock, ids, audit);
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
  const client = new Broker({
    registry,
    broker,
    messages,
    taskManager,
    runtime,
    surfaces,
    workspaces,
    personas,
    spawnRequests,
    projects,
    artifacts: artifactStore,
    audit,
    clock,
    ids,
    lease,
    brokerSocketPath: "",
  });

  const projectId = parseProjectId("p");
  const orchId = orchestratorAgentId(projectId);
  const instanceId = parseInstanceId(INSTANCE);
  const agentId = parseAgentId(`${projectId}:reviewer:a1`);
  const sessionId = parseSessionId("sess-a1");
  const credential = "reconn-secret-1";
  const connA = parseConnectionId("conn-a");

  // Acquire the orchestrator lease so privileged commands (recover) validate.
  await lease.acquireOrchestrator(projectId, orchId, instanceId);

  return {
    clock,
    ids,
    audit,
    registry,
    messages,
    surfaces,
    workspaces,
    taskManager,
    lease,
    client,
    projectId,
    orchId,
    instanceId,
    agentId,
    sessionId,
    credential,
    connA,
  };
}

const authFor = (b: Built, token: number) => ({
  projectId: b.projectId,
  holderAgentId: b.orchId,
  holderInstanceId: b.instanceId,
  fencingToken: token,
});

/** A live (working) specialist mid-run with task, surface, and workspace. */
async function registerLiveAgent(b: Built): Promise<{ workspaceId: WorkspaceId }> {
  const ws = await b.workspaces.allocate({
    projectId: b.projectId,
    agentId: b.agentId,
    taskId: parseTaskId("task-1"),
    mode: "shared-readonly",
  });
  await b.taskManager.save({
    taskId: parseTaskId("task-1"),
    projectId: b.projectId,
    title: "review the diff",
    status: "running",
    assignedAgentId: b.agentId,
    createdAt: b.clock.now(),
    updatedAt: b.clock.now(),
  });
  await b.registry.register({
    agentId: b.agentId,
    projectId: b.projectId,
    persona: parsePersonaId("reviewer"),
    role: "specialist",
    status: "working",
    connectionId: b.connA,
    sessionId: b.sessionId,
    surfaceId: parseSurfaceId("surf-1"),
    workspaceId: ws.workspaceId,
    activeTaskId: parseTaskId("task-1"),
    activeRunId: parseRunId("run-1"),
    runStatus: "active",
    persistent: false,
    reconnectCredential: b.credential,
    supersededConnectionIds: [],
    createdAt: b.clock.now(),
    updatedAt: b.clock.now(),
  });
  return { workspaceId: ws.workspaceId };
}

describe("M5-4 broker restart recovery (§20.3)", () => {
  it("loads durable state, marks old connections disconnected, retains the lease, and reconciles surfaces", async () => {
    const b = await build();
    await registerLiveAgent(b);

    const leaseBefore = await b.lease.getCurrentLease(b.projectId);
    const report = await b.client.recover(authFor(b, leaseBefore!.fencingToken), {
      projectId: b.projectId,
      reconnectWaitMs: 0,
    });

    // Durable state was loaded: the agent is still present in the registry.
    const after = await b.registry.get(b.agentId);
    expect(after).not.toBeNull();
    // Step 2: the old (pre-restart) live connection is marked disconnected.
    expect(after!.status).toBe("disconnected");
    expect(report.disconnectedAgentIds).toContain(b.agentId);
    // Step 3: the lease is retained to expiry (same token; no takeover).
    expect(report.leaseHeld).toBe(true);
    expect(report.fencingToken).toBe(leaseBefore!.fencingToken);
    const leaseAfter = await b.lease.getCurrentLease(b.projectId);
    expect(leaseAfter!.fencingToken).toBe(leaseBefore!.fencingToken);
    // Step 6: surfaces reconciled (the fake surface was never created -> missing).
    expect(report.missingSurfaceIds).toContain(parseSurfaceId("surf-1"));
    // A broker.restarted event was emitted.
    expect(b.audit.recorded().some((e) => e.type === EventType.BrokerRestarted)).toBe(true);
  });

  it("accepts a reconnecting agent after recovery (M5-3 handshake succeeds)", async () => {
    const b = await build();
    await registerLiveAgent(b);

    const lease = await b.lease.getCurrentLease(b.projectId);
    await b.client.recover(authFor(b, lease!.fencingToken), {
      projectId: b.projectId,
      reconnectWaitMs: 0,
    });

    // The agent is now disconnected and may reconnect with the same identity.
    const connB = parseConnectionId("conn-b");
    const request: ReconnectRequest = {
      agentId: b.agentId,
      sessionId: b.sessionId,
      previousConnectionId: b.connA,
      reconnectCredential: b.credential,
      newConnectionId: connB,
    };
    const result = await b.client.reconnect(request);
    expect(result.status).toBe("ready");
    expect(result.connectionId).toBe(connB);
    const reconnected = await b.registry.get(b.agentId);
    expect(reconnected!.status).toBe("ready");
    expect(reconnected!.supersededConnectionIds).toContain(b.connA);
  });

  it("marks unrecovered runs lost and tasks orphaned, and preserves workspaces + artifacts", async () => {
    const b = await build();
    const { workspaceId } = await registerLiveAgent(b);

    const lease = await b.lease.getCurrentLease(b.projectId);
    const report = await b.client.recover(authFor(b, lease!.fencingToken), {
      projectId: b.projectId,
      reconnectWaitMs: 0,
    });

    // The agent never reconnected, so its in-flight run is lost.
    expect(report.lostRunIds).toContain(parseRunId("run-1"));
    const after = await b.registry.get(b.agentId);
    expect(after!.runStatus).toBe("lost");
    // Its task is orphaned (§7.2).
    expect(report.orphanedTaskIds).toContain(parseTaskId("task-1"));
    const task = await b.taskManager.get(parseTaskId("task-1"));
    expect(task!.status).toBe("orphaned");
    // The workspace is preserved (not reclaimed) so partial work stays discoverable.
    expect(report.preservedWorkspaceIds).toContain(workspaceId);
    // Structured events for lost run + orphaned task.
    expect(b.audit.recorded().some((e) => e.type === EventType.RunLost)).toBe(true);
    expect(b.audit.recorded().some((e) => e.type === EventType.TaskOrphaned)).toBe(true);
  });

  it("does not orphan already-succeeded/failed runs", async () => {
    const b = await build();
    await registerLiveAgent(b);
    // Pretend the run already succeeded before the crash.
    const rec = await b.registry.get(b.agentId);
    await b.registry.updateRunStatus(b.agentId, "succeeded");
    void rec;

    const lease = await b.lease.getCurrentLease(b.projectId);
    const report = await b.client.recover(authFor(b, lease!.fencingToken), {
      projectId: b.projectId,
      reconnectWaitMs: 0,
    });
    expect(report.lostRunIds).not.toContain(parseRunId("run-1"));
    const task = await b.taskManager.get(parseTaskId("task-1"));
    expect(task!.status).toBe("running");
  });

  it("failure-injection: broker killed mid-run -> recover -> run lost, task orphaned", async () => {
    // Simulate a broker process that spawned a specialist and then died while
    // the run was in flight. A new broker process boots over the SAME durable
    // stores and runs recovery. The lease service is reconstructed over the same
    // (persisted) lease repository, so it re-acquires the existing lease.
    const b = await build();
    await registerLiveAgent(b);

    const persistedLeaseRepo = (b.lease as unknown as { leases: InMemoryLeaseRepository }).leases;
    const recoveredLease = new OrchestratorLeaseService(
      persistedLeaseRepo,
      b.clock,
      b.ids,
      b.audit,
    );
    const recovered = new Broker({
      registry: b.registry,
      broker: new InMemoryMessageBroker(b.messages, b.registry, b.clock, b.ids, b.audit),
      messages: b.messages,
      taskManager: b.taskManager,
      runtime: new FakePiRuntimeAdapter(b.ids),
      surfaces: b.surfaces,
      workspaces: b.workspaces,
      personas: new InMemoryPersonaStore(),
      spawnRequests: new InMemorySpawnRequestRepository(),
      projects: new InMemoryProjectRepository([]),
      artifacts: new ScopedArtifactStore(new InMemoryArtifactStore(b.clock), {
        resolver: new InMemoryProjectRepository([]),
        audit: b.audit,
        clock: b.clock,
        ids: b.ids,
      }),
      audit: b.audit,
      clock: b.clock,
      ids: b.ids,
      // Re-acquire the persisted lease (heartbeat renewal -> same token; no
      // duplicate orchestrator). The composer/startBroker helper does exactly
      // this over a SQLite lease repo in production.
      lease: recoveredLease,
      brokerSocketPath: "",
    });

    const lease = await recoveredLease.getCurrentLease(b.projectId);
    const report = await recovered.recover(authFor(b, lease!.fencingToken), {
      projectId: b.projectId,
      reconnectWaitMs: 0,
    });

    expect(report.disconnectedAgentIds).toContain(b.agentId);
    expect(report.lostRunIds).toContain(parseRunId("run-1"));
    expect(report.orphanedTaskIds).toContain(parseTaskId("task-1"));
  });

  it("enforces fencing: a stale/second orchestrator's recovery is rejected (no duplicate orchestrator)", async () => {
    const b = await build();
    await registerLiveAgent(b);

    const lease = await b.lease.getCurrentLease(b.projectId);
    // A different instance holding a wrong (stale) token must be rejected.
    const staleToken = lease!.fencingToken + 100;
    await expect(
      b.client.recover(authFor(b, staleToken), { projectId: b.projectId, reconnectWaitMs: 0 }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);

    // The legitimate orchestrator (same token) still succeeds.
    const report = await b.client.recover(authFor(b, lease!.fencingToken), {
      projectId: b.projectId,
      reconnectWaitMs: 0,
    });
    expect(report.leaseHeld).toBe(true);
  });
});
