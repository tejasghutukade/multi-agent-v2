import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import type { AgentId, ProjectId, WorkspaceId } from "@contracts/ids";
import {
  parseAgentId,
  parseArtifactId,
  parseConnectionId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseTaskId,
  orchestratorAgentId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type {
  AttachRequest,
  WorkspaceHandle,
  WorkspaceManager,
  WorkspacePatch,
  WorkspaceRequest,
} from "@contracts/ports/workspace-manager";
import type { ProjectConfig, ProjectRepository } from "@contracts/ports/project-repository";
import { AgentNotSettledError } from "@contracts/errors";
import { EventType } from "@contracts/events";

import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { createTestTaskManager } from "../test-support/test-task-manager";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository";
import { InMemoryLeaseRepository } from "../infrastructure/in-memory/in-memory-lease-repository";
import { InMemoryPersonaStore } from "../infrastructure/in-memory/in-memory-persona-store";
import { FakeSurfaceManager } from "../infrastructure/in-memory/fake-surface-manager";
import { FakePiRuntimeAdapter } from "../infrastructure/in-memory/fake-pi-runtime-adapter";
import { InMemoryMessageBroker } from "../infrastructure/in-memory/in-memory-message-broker";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { InMemoryProjectRepository } from "../infrastructure/in-memory/in-memory-project-repository";
import { InMemoryWorkspaceManager } from "../infrastructure/in-memory/in-memory-workspace-manager";
import { FakeGitBackend } from "../test-support/fake-git-backend";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { InMemorySpawnRequestRepository } from "../infrastructure/in-memory/in-memory-spawn-request-repository";
import { Broker } from "./broker";
import type { BrokerClient } from "@contracts/ports/broker-client";

const writerPersona: PersonaDefinition = {
  id: parsePersonaId("writer-p"),
  version: "1",
  name: "writer",
  role: "specialist",
  description: "writer",
  writer: true,
  workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
};

/** Records every collectChangeSet call so tests can assert M3-6 settle happened. */
class SpyWorkspaceManager implements WorkspaceManager {
  collectCalls = 0;
  lastHandle?: WorkspaceHandle;
  constructor(private readonly inner: WorkspaceManager) {}
  async allocate(input: WorkspaceRequest): Promise<WorkspaceHandle> {
    const handle = await this.inner.allocate(input);
    this.lastHandle = handle;
    return handle;
  }
  update(id: WorkspaceId, patch: WorkspacePatch): Promise<WorkspaceHandle> {
    return this.inner.update(id, patch);
  }
  release(id: WorkspaceId): Promise<void> {
    return this.inner.release(id);
  }
  async collectChangeSet(id: WorkspaceId): Promise<WorkspaceHandle> {
    this.collectCalls += 1;
    const handle = await this.inner.collectChangeSet(id);
    this.lastHandle = handle;
    return handle;
  }
  preserveWorkspace(id: WorkspaceId): Promise<WorkspaceHandle> {
    return this.inner.preserveWorkspace(id).then((h) => {
      this.lastHandle = h;
      return h;
    });
  }
  releaseWorkspace(id: WorkspaceId): Promise<void> {
    return this.inner.releaseWorkspace(id);
  }
  async attach(input: AttachRequest): Promise<WorkspaceHandle> {
    return this.inner.attach(input);
  }
  list(projectId: ProjectId): Promise<WorkspaceHandle[]> {
    return this.inner.list(projectId);
  }
  reconcileMissingPaths(projectId: ProjectId): Promise<WorkspaceId[]> {
    return this.inner.reconcileMissingPaths(projectId);
  }
}

interface Built {
  client: BrokerClient;
  spy: SpyWorkspaceManager;
  git: FakeGitBackend;
  artifacts: InMemoryArtifactStore;
  registry: InMemoryAgentRegistry;
  audit: RecordingAuditLogger;
  projectId: ReturnType<typeof parseProjectId>;
  orchId: AgentId;
  instanceId: ReturnType<typeof parseInstanceId>;
  lease: OrchestratorLeaseService;
  auth: (token: number) => {
    projectId: ReturnType<typeof parseProjectId>;
    holderAgentId: AgentId;
    holderInstanceId: ReturnType<typeof parseInstanceId>;
    fencingToken: number;
  };
}

interface BuildOptions {
  project?: ProjectConfig;
  allowWriterAgents?: boolean;
  personas?: PersonaDefinition[];
  gracefulReleaseTimeoutMs?: number;
}

function build(options: BuildOptions = {}): Built {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const { taskManager } = createTestTaskManager();
  const messages = new InMemoryMessageRepository();
  const broker = new InMemoryMessageBroker(messages, registry, clock, ids, audit);
  const runtime = new FakePiRuntimeAdapter(ids);
  const surfaces = new FakeSurfaceManager(ids);
  const git = new FakeGitBackend();
  const inner = new InMemoryWorkspaceManager(ids, git, mkdtempSync(join(tmpdir(), "wt-m5-")));
  const spy = new SpyWorkspaceManager(inner);
  const personas = new InMemoryPersonaStore();
  for (const definition of options.personas ?? []) personas.seed(definition);
  const spawnRequests = new InMemorySpawnRequestRepository();
  const lease = new OrchestratorLeaseService(new InMemoryLeaseRepository(), clock, ids, audit);
  const artifacts = new InMemoryArtifactStore(clock);
  const projects: ProjectRepository = new InMemoryProjectRepository(
    options.project ? [options.project] : [],
  );
  const client = new Broker({
    registry,
    broker,
    messages,
    taskManager,
    runtime,
    surfaces,
    workspaces: spy,
    personas,
    spawnRequests,
    projects,
    artifacts,
    audit,
    clock,
    ids,
    lease,
    brokerSocketPath: "",
    ...(options.allowWriterAgents !== undefined
      ? { allowWriterAgents: options.allowWriterAgents }
      : {}),
    ...(options.gracefulReleaseTimeoutMs !== undefined
      ? { gracefulReleaseTimeoutMs: options.gracefulReleaseTimeoutMs }
      : {}),
  });
  const projectId = parseProjectId("p");
  const orchId = orchestratorAgentId(projectId);
  const instanceId = parseInstanceId("inst-1");
  return {
    client,
    spy,
    git,
    artifacts,
    registry,
    audit,
    projectId,
    orchId,
    instanceId,
    lease,
    auth: (token: number) => ({
      projectId,
      holderAgentId: orchId,
      holderInstanceId: instanceId,
      fencingToken: token,
    }),
  };
}

/** Spawn a writer agent so it owns a real git-worktree workspace we can settle. */
async function spawnWriter(b: Built): Promise<{ agentId: AgentId; workspaceId: WorkspaceId }> {
  b.git.seedRepo("/repo/wb0020", { "README.md": "# repo" });
  const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
  const receipt = await b.client.requestSpawn(b.auth(held.fencingToken), {
    projectId: b.projectId,
    persona: parsePersonaId("writer-p"),
    idempotencyKey: "sp-writer",
  });
  // Simulate the agent connecting and starting a task so it is in a drainable
  // (working) state — requestSpawn only registers it as `starting`.
  await b.client.heartbeat({ agentId: receipt.agentId, connectionId: parseConnectionId("conn-1") });
  await b.registry.updateStatus(receipt.agentId, "connecting");
  await b.registry.updateStatus(receipt.agentId, "ready");
  await b.registry.updateStatus(receipt.agentId, "idle");
  await b.registry.updateStatus(receipt.agentId, "working");
  return { agentId: receipt.agentId, workspaceId: receipt.workspaceId };
}

function eventTypes(b: Built): string[] {
  return b.audit.recorded().map((e) => e.type);
}

describe("M5-1 graceful release flow (blueprint §17.3 / §25)", () => {
  it("AC-1: draining -> settle -> publish -> close pane + release workspace -> terminated", async () => {
    const b = build({
      allowWriterAgents: true,
      personas: [writerPersona],
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0020", baseBranch: "main" },
      gracefulReleaseTimeoutMs: 4000,
    });
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
    const { agentId } = await spawnWriter(b);

    // Agent is mid-task (working). Make a real change on its worktree so the
    // M3-6 change-set has something to collect.
    const workspace = b.spy.lastHandle!;
    b.git.stageFile(workspace.path, "feature.ts", "export const x = 1;");

    // Orchestrator requests a graceful release.
    const releasePromise = b.client.requestRelease(b.auth(held.fencingToken), {
      projectId: b.projectId,
      agentId,
      mode: "graceful",
    });

    // Agent finishes its turn and reports settled (Pi lifecycle signal).
    await waitFor(async () => (await b.registry.get(agentId))?.status === "draining", 2000);
    await b.client.heartbeat({
      agentId,
      connectionId: parseConnectionId("conn-1"),
      status: "settled",
    });

    const receipt = await releasePromise;
    expect(receipt.mode).toBe("graceful");

    const record = await b.registry.get(agentId);
    expect(record?.status).toBe("terminated");

    // M3-6: the change-set was collected before termination.
    expect(b.spy.collectCalls).toBeGreaterThanOrEqual(1);
    const settledWorkspace = b.spy.lastHandle!;
    expect(settledWorkspace.changeSet).toBeDefined();
    expect(settledWorkspace.changeSet?.added).toContain("feature.ts");

    // M5-1: workspace is preserved (default), not deleted.
    expect(settledWorkspace.status).toBe("preserved");
  });

  it("AC-2: emits structured lifecycle events for drain/settle/publish/close", async () => {
    const b = build({
      allowWriterAgents: true,
      personas: [writerPersona],
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0020", baseBranch: "main" },
      gracefulReleaseTimeoutMs: 4000,
    });
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
    const { agentId } = await spawnWriter(b);

    const releasePromise = b.client.requestRelease(b.auth(held.fencingToken), {
      projectId: b.projectId,
      agentId,
      mode: "graceful",
    });
    await waitFor(async () => (await b.registry.get(agentId))?.status === "draining", 2000);
    await b.client.heartbeat({
      agentId,
      connectionId: parseConnectionId("conn-1"),
      status: "settled",
    });
    await releasePromise;

    const types = eventTypes(b);
    expect(types).toContain(EventType.AgentDraining);
    expect(types).toContain(EventType.AgentSettled);
    expect(types).toContain(EventType.ReleaseResultPublished);
    expect(types).toContain(EventType.ReleasePaneClosed);
    expect(types).toContain(EventType.ReleaseCompleted);
    // Ordered: draining before settled before publish before close before completed.
    const order = [
      EventType.AgentDraining,
      EventType.AgentSettled,
      EventType.ReleaseResultPublished,
      EventType.ReleasePaneClosed,
      EventType.ReleaseCompleted,
    ].map((t) => types.indexOf(t));
    expect(order.every((idx, i) => i === 0 || idx > (order[i - 1] ?? -1))).toBe(true);
  });

  it("publishes the structured result (M4-3) when the agent has an active task", async () => {
    const b = build({
      allowWriterAgents: true,
      personas: [writerPersona],
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0020", baseBranch: "main" },
      gracefulReleaseTimeoutMs: 4000,
    });
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
    b.git.seedRepo("/repo/wb0020", { "README.md": "# repo" });

    // Allocate a workspace, then register a working agent bound to an active task.
    const ws = await b.spy.allocate({
      projectId: b.projectId,
      agentId: parseAgentId("p:writer-p:pub"),
      taskId: parseTaskId("task-pub"),
      mode: "git-worktree",
      repoRoot: "/repo/wb0020",
      baseRef: "main",
    });
    const agentId = parseAgentId("p:writer-p:pub");
    const taskId = parseTaskId("task-pub");
    const runId = parseRunId("run-pub");
    await b.client.register({
      projectId: b.projectId,
      agentId,
      persona: parsePersonaId("writer-p"),
      role: "specialist",
      status: "working",
      workspaceId: ws.workspaceId,
      activeTaskId: taskId,
      activeRunId: runId,
    });

    // Record a non-empty deliverable so M4-3 attestation passes.
    const artifactId = parseArtifactId("art-pub");
    await b.artifacts.create({
      artifactId,
      projectId: b.projectId,
      taskId,
      producerAgentId: String(agentId),
      type: "file",
    });
    const tmp = mkdtempSync(join(tmpdir(), "art-m5-"));
    const filePath = join(tmp, "result.txt");
    writeFileSync(filePath, "done");
    await b.artifacts.recordArtifact({
      artifactId,
      path: filePath,
      size: 4,
      hash: "h",
      runId,
    });

    const releasePromise = b.client.requestRelease(b.auth(held.fencingToken), {
      projectId: b.projectId,
      agentId,
      mode: "graceful",
    });
    await waitFor(async () => (await b.registry.get(agentId))?.status === "draining", 2000);
    await b.client.heartbeat({
      agentId,
      connectionId: parseConnectionId("conn-1"),
      status: "settled",
    });
    await releasePromise;

    const types = eventTypes(b);
    expect(types).toContain(EventType.ReleaseResultPublished);
    expect(types).toContain(EventType.ArtifactAttestation);
  });

  it("is idempotent: releasing an already-terminated agent returns immediately", async () => {
    const b = build({
      allowWriterAgents: true,
      personas: [writerPersona],
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0020", baseBranch: "main" },
      gracefulReleaseTimeoutMs: 4000,
    });
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
    const { agentId } = await spawnWriter(b);

    const releasePromise = b.client.requestRelease(b.auth(held.fencingToken), {
      projectId: b.projectId,
      agentId,
      mode: "graceful",
    });
    await waitFor(async () => (await b.registry.get(agentId))?.status === "draining", 2000);
    await b.client.heartbeat({
      agentId,
      connectionId: parseConnectionId("conn-1"),
      status: "settled",
    });
    await releasePromise;

    // Second release should be a no-op (does not throw).
    const again = await b.client.requestRelease(b.auth(held.fencingToken), {
      projectId: b.projectId,
      agentId,
    });
    expect(again.agentId).toBe(agentId);
  });

  it("AC-2 failure-injection: agent dies mid-drain falls through to forced termination", async () => {
    const b = build({
      allowWriterAgents: true,
      personas: [writerPersona],
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0020", baseBranch: "main" },
      // Short timeout so the mid-drain death is detected quickly.
      gracefulReleaseTimeoutMs: 300,
    });
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
    const { agentId } = await spawnWriter(b);

    const releasePromise = b.client.requestRelease(b.auth(held.fencingToken), {
      projectId: b.projectId,
      agentId,
      mode: "graceful",
    });

    // Agent is marked draining, but then dies (disconnected) before settling.
    await waitFor(async () => (await b.registry.get(agentId))?.status === "draining", 2000);
    await b.client.disconnect({ agentId, reason: "process crashed mid-drain" });

    // Graceful release must throw AgentNotSettledError and force-terminate.
    await expect(releasePromise).rejects.toBeInstanceOf(AgentNotSettledError);

    const record = await b.registry.get(agentId);
    expect(record?.status).toBe("terminated");

    const types = eventTypes(b);
    expect(types).toContain(EventType.AgentDraining);
    expect(types).toContain(EventType.ReleaseFailed);
    // Fall-through to forced termination closes the pane and completes.
    expect(types).toContain(EventType.ReleasePaneClosed);
    expect(types).toContain(EventType.ReleaseCompleted);
  });

  it("rejects graceful release of a non-drainable agent by degrading to forced termination", async () => {
    const b = build({ gracefulReleaseTimeoutMs: 300 });
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
    // `starting` is not a drainable state (canDrain(starting) === false).
    const agentId = parseAgentId("p:starting:1");
    await b.client.register({
      projectId: b.projectId,
      agentId,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "starting",
    });
    await expect(
      b.client.requestRelease(b.auth(held.fencingToken), {
        projectId: b.projectId,
        agentId,
        mode: "graceful",
      }),
    ).rejects.toBeInstanceOf(AgentNotSettledError);
    // Degraded to forced termination: pane closed, agent terminated.
    const record = await b.registry.get(agentId);
    expect(record?.status).toBe("terminated");
    expect(eventTypes(b)).toContain(EventType.ReleasePaneClosed);
  });
});

async function waitFor(
  fn: () => Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}
