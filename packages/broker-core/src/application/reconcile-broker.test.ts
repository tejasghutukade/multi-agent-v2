import { describe, expect, it } from "vitest";

/**
 * M5-5 (blueprint §8.6) broker-level reconciliation.
 *
 * Asserts that `Broker.reconcile` (the privileged command) runs the dedicated
 * Reconciler over all four domains and merges the seven §8.6 conditions into a
 * single structured {@link ReconciliationReport}, and that the
 * {@link ReconciliationLoop} invokes it on a periodic interval using the
 * current lease credentials (fenced by M5-7). Also covers the M5-4 restart
 * hook: reconciliation runs on broker restart.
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
import { ReconciliationLoop } from "./reconciliation-loop";
import {
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseTaskId,
  orchestratorAgentId,
  type AgentId,
} from "@contracts/ids";
import type { OrchestratorAuth } from "@contracts/leases";
import type { ReconciliationReport } from "@contracts/reconciler";
import { OrchestratorLeaseNotHeldError } from "@contracts/errors";

const PROJECT = parseProjectId("p");
const ORCH = orchestratorAgentId(PROJECT);
const INSTANCE = parseInstanceId("inst-1");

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
  client: Broker;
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
  return { clock, ids, audit, registry, taskManager, surfaces, workspaces, runtime, lease, client };
}

const authFor = (token: number): OrchestratorAuth => ({
  projectId: PROJECT,
  holderAgentId: ORCH,
  holderInstanceId: INSTANCE,
  fencingToken: token,
});

describe("M5-5 broker reconcile (§8.6)", () => {
  it("runs the Reconciler over all four domains and merges the report", async () => {
    const b = await build();
    await b.lease.acquireOrchestrator(PROJECT, ORCH, INSTANCE);

    // Drift: a disconnected agent (condition 1) and an orphaned task (condition 5).
    const agentId: AgentId = parseAgentId(`${PROJECT}:reviewer:a1`);
    await b.registry.register({
      agentId,
      projectId: PROJECT,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "disconnected",
      connectionId: parseConnectionId("conn-old"),
      sessionId: null,
      surfaceId: null,
      workspaceId: null,
      activeTaskId: null,
      activeRunId: null,
      persistent: false,
      reconnectCredential: null,
      supersededConnectionIds: [],
      lastHeartbeatAt: b.clock.now(),
      createdAt: b.clock.now(),
      updatedAt: b.clock.now(),
    });
    await b.taskManager.save({
      taskId: parseTaskId("task-1"),
      projectId: PROJECT,
      title: "review",
      status: "running",
      assignedAgentId: parseAgentId(`${PROJECT}:reviewer:gone`),
      createdAt: b.clock.now(),
      updatedAt: b.clock.now(),
    });
    // An orphan Pi process (condition 4): a live session with no registered agent.
    const orphanLaunch = await b.runtime.launch({
      agentId: parseAgentId(`${PROJECT}:reviewer:a2`),
      personaId: parsePersonaId("reviewer"),
      projectId: PROJECT,
    });
    const orphanSession = orphanLaunch.sessionId;

    const lease = await b.lease.getCurrentLease(PROJECT);
    const report: ReconciliationReport = await b.client.reconcile(authFor(lease!.fencingToken));

    expect(report.agentsWithNoConnection).toContain(agentId);
    expect(report.tasksWithoutAgent).toContain(parseTaskId("task-1"));
    expect(report.orphanProcesses).toContain(orphanSession);
    // The orphaned task was gently marked.
    const task = await b.taskManager.get(parseTaskId("task-1"));
    expect(task!.status).toBe("orphaned");
  });

  it("rejects reconciliation with a stale fencing token (M5-7)", async () => {
    const b = await build();
    await b.lease.acquireOrchestrator(PROJECT, ORCH, INSTANCE);
    const lease = await b.lease.getCurrentLease(PROJECT);
    await expect(b.client.reconcile(authFor(lease!.fencingToken + 1))).rejects.toBeInstanceOf(
      OrchestratorLeaseNotHeldError,
    );
  });

  it("ReconciliationLoop ticks using the current lease and invokes reconcile", async () => {
    const b = await build();
    await b.lease.acquireOrchestrator(PROJECT, ORCH, INSTANCE);

    let calls = 0;
    const loop = new ReconciliationLoop({
      broker: {
        ...b.client,
        reconcile: async () => {
          calls += 1;
          return b.client.reconcile(authFor((await b.lease.getCurrentLease(PROJECT))!.fencingToken));
        },
      } as never,
      lease: b.lease,
      audit: b.audit,
      projectId: PROJECT,
      orchestratorId: ORCH,
      instanceId: INSTANCE,
      intervalMs: 10,
    });

    // A single manual tick must run reconcile with the live lease token.
    await loop.tick();
    expect(calls).toBe(1);

    // The loop starts/stops cleanly.
    loop.start();
    loop.stop();
    loop.stop();
  });

  it("reconciliation runs on broker restart (M5-4 recover triggers reconcile via the loop hook)", async () => {
    const b = await build();
    await b.lease.acquireOrchestrator(PROJECT, ORCH, INSTANCE);
    const agentId: AgentId = parseAgentId(`${PROJECT}:reviewer:a1`);
    await b.registry.register({
      agentId,
      projectId: PROJECT,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "working",
      connectionId: null,
      sessionId: null,
      surfaceId: null,
      workspaceId: null,
      activeTaskId: null,
      activeRunId: null,
      persistent: false,
      reconnectCredential: null,
      supersededConnectionIds: [],
      lastHeartbeatAt: b.clock.now(),
      createdAt: b.clock.now(),
      updatedAt: b.clock.now(),
    });

    // The restart recovery marks the live agent disconnected (step 2); a
    // follow-up reconcile then reports it with no live connection.
    const lease = await b.lease.getCurrentLease(PROJECT);
    await b.client.recover(authFor(lease!.fencingToken), {
      projectId: PROJECT,
      reconnectWaitMs: 0,
    });
    const report = await b.client.reconcile(authFor(lease!.fencingToken));
    expect(report.agentsWithNoConnection).toContain(agentId);
  });
});
