import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import type { AgentId, ProjectId, TaskId } from "@contracts/ids";
import {
  parseAgentId,
  parseArtifactId,
  parseConnectionId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseTaskId,
  orchestratorAgentId,
  parseInstanceId,
} from "@contracts/ids";
import { EventType } from "@contracts/events";
import type { WorkspaceManager } from "@contracts/ports/workspace-manager";
import type { ProjectRepository } from "@contracts/ports/project-repository";
import type { BrokerClient } from "@contracts/ports/broker-client";

import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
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
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { InMemoryWorkspaceManager } from "../infrastructure/in-memory/in-memory-workspace-manager";
import { FakeGitBackend } from "../test-support/fake-git-backend";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { InMemorySpawnRequestRepository } from "../infrastructure/in-memory/in-memory-spawn-request-repository";
import { Broker } from "./broker";

interface Built {
  client: BrokerClient;
  audit: RecordingAuditLogger;
  artifacts: InMemoryArtifactStore;
  taskManager: ReturnType<typeof createTestTaskManager>["taskManager"];
  registry: InMemoryAgentRegistry;
  projectId: ProjectId;
  orchId: AgentId;
  lease: OrchestratorLeaseService;
}

function build(): Built {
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
  const workspaces: WorkspaceManager = new InMemoryWorkspaceManager(
    ids,
    git,
    mkdtempSync(join(tmpdir(), "wt-m4-3-")),
  );
  const personas = new InMemoryPersonaStore();
  const spawnRequests = new InMemorySpawnRequestRepository();
  const lease = new OrchestratorLeaseService(new InMemoryLeaseRepository(), clock, ids, audit);
  const projects: ProjectRepository = new InMemoryProjectRepository([]);
  const artifacts = new InMemoryArtifactStore(clock);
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
    artifacts,
    audit,
    clock,
    ids,
    lease,
    brokerSocketPath: "",
  });
  const projectId = parseProjectId("p");
  return {
    client,
    audit,
    artifacts,
    taskManager,
    registry,
    projectId,
    orchId: orchestratorAgentId(projectId),
    lease,
  };
}

async function seedTask(
  taskManager: Built["taskManager"],
  taskId: TaskId,
  projectId: ProjectId,
) {
  await taskManager.save({
    taskId,
    projectId,
    title: "deliver",
    status: "running",
    assignedAgentId: parseAgentId(`${projectId}:writer:seed`),
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  });
}

async function registerWorkingAgent(
  client: BrokerClient,
  agentId: AgentId,
  taskId: TaskId,
  projectId: ProjectId,
) {
  await client.register({
    projectId,
    agentId,
    persona: parsePersonaId("writer"),
    role: "specialist",
    status: "working",
    activeTaskId: taskId,
    activeRunId: parseRunId(`run-${taskId}`),
    connectionId: parseConnectionId("conn-1"),
  });
}

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("waitFor timed out");
}

async function gracefulReleaseWithSettle(
  client: BrokerClient,
  auth: {
    projectId: ProjectId;
    holderAgentId: AgentId;
    holderInstanceId: ReturnType<typeof parseInstanceId>;
    fencingToken: number;
  },
  agentId: AgentId,
  projectId: ProjectId,
  registryGet: () => Promise<{ status: string } | null | undefined>,
) {
  const releasePromise = client.requestRelease(auth, {
    projectId,
    agentId,
    mode: "graceful",
  });
  await waitFor(async () => (await registryGet())?.status === "draining", 2000);
  await client.heartbeat({
    agentId,
    connectionId: parseConnectionId("conn-1"),
    status: "settled",
  });
  return releasePromise;
}

describe("verifyArtifacts (M4-3)", () => {
  it("reports failure when expected deliverables are missing on disk (AC-1)", async () => {
    const { artifacts } = build();
    const taskId = parseTaskId("task-missing");
    // A manifest entry with no on-disk path => missing.
    await artifacts.create({
      artifactId: parseArtifactId("a1"),
      projectId: parseProjectId("p"),
      taskId,
      producerAgentId: "writer",
      type: "report",
    });
    const result = await artifacts.getManifest({ taskId });
    expect(result.length).toBe(1);
    // Direct fs-based verification helper:
    const { verifyArtifacts } = await import("./artifact-verification");
    const checked = await verifyArtifacts(artifacts, taskId);
    expect(checked.ok).toBe(false);
    expect(checked.missing.length).toBeGreaterThan(0);
  });

  it("reports failure when a deliverable artifact is empty (0 bytes) (AC-2)", async () => {
    const { artifacts } = build();
    const taskId = parseTaskId("task-empty");
    const dir = mkdtempSync(join(tmpdir(), "art-empty-"));
    const emptyPath = join(dir, "report.md");
    writeFileSync(emptyPath, "");
    await artifacts.create({
      artifactId: parseArtifactId("a2"),
      projectId: parseProjectId("p"),
      taskId,
      producerAgentId: "writer",
      type: "report",
    });
    await artifacts.recordArtifact({
      artifactId: parseArtifactId("a2"),
      path: emptyPath,
      size: 0,
      hash: "x",
    });
    const { verifyArtifacts } = await import("./artifact-verification");
    const checked = await verifyArtifacts(artifacts, taskId);
    expect(checked.ok).toBe(false);
    expect(checked.empty.length).toBeGreaterThan(0);
  });

  it("passes when all expected deliverables exist and are non-empty", async () => {
    const { artifacts } = build();
    const taskId = parseTaskId("task-ok");
    const dir = mkdtempSync(join(tmpdir(), "art-ok-"));
    const path = join(dir, "report.md");
    writeFileSync(path, "# done");
    await artifacts.create({
      artifactId: parseArtifactId("a3"),
      projectId: parseProjectId("p"),
      taskId,
      producerAgentId: "writer",
      type: "report",
    });
    await artifacts.recordArtifact({
      artifactId: parseArtifactId("a3"),
      path,
      size: 6,
      hash: "y",
    });
    const { verifyArtifacts } = await import("./artifact-verification");
    const checked = await verifyArtifacts(artifacts, taskId);
    expect(checked.ok).toBe(true);
    expect(checked.missing).toHaveLength(0);
    expect(checked.empty).toHaveLength(0);
  });
});

describe("Broker release gating on artifact verification (M4-3)", () => {
  it("records verification failure and marks the task failed when deliverables are missing (AC-3)", async () => {
    const { client, audit, artifacts, taskManager, registry, projectId, orchId, lease } = build();
    const taskId = parseTaskId("task-gate-missing");
    const agentId = parseAgentId(`${projectId}:writer:g1`);
    await seedTask(taskManager, taskId, projectId);
    await registerWorkingAgent(client, agentId, taskId, projectId);
    // Manifest entry with no on-disk path.
    await artifacts.create({
      artifactId: parseArtifactId("ga1"),
      projectId,
      taskId,
      producerAgentId: "writer",
      type: "report",
    });
    const held = await lease.acquireOrchestrator(projectId, orchId, parseInstanceId("i1"));

    await gracefulReleaseWithSettle(
      client,
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: parseInstanceId("i1"),
        fencingToken: held.fencingToken,
      },
      agentId,
      projectId,
      () => registry.get(agentId),
    );

    const failed = await taskManager.get(taskId);
    expect(failed?.status).toBe("failed");
    const types = audit.recorded().map((e) => e.type);
    expect(types).toContain(EventType.ArtifactVerificationFailed);
  });

  it("emits an attestation event on successful verification (AC-4)", async () => {
    const { client, audit, artifacts, taskManager, registry, projectId, orchId, lease } = build();
    const taskId = parseTaskId("task-gate-ok");
    const agentId = parseAgentId(`${projectId}:writer:g2`);
    await seedTask(taskManager, taskId, projectId);
    await registerWorkingAgent(client, agentId, taskId, projectId);
    const dir = mkdtempSync(join(tmpdir(), "art-gate-ok-"));
    const path = join(dir, "report.md");
    writeFileSync(path, "# shipped");
    await artifacts.create({
      artifactId: parseArtifactId("ga2"),
      projectId,
      taskId,
      producerAgentId: "writer",
      type: "report",
    });
    await artifacts.recordArtifact({
      artifactId: parseArtifactId("ga2"),
      path,
      size: 8,
      hash: "z",
    });
    const held = await lease.acquireOrchestrator(projectId, orchId, parseInstanceId("i1"));

    const receipt = await gracefulReleaseWithSettle(
      client,
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: parseInstanceId("i1"),
        fencingToken: held.fencingToken,
      },
      agentId,
      projectId,
      () => registry.get(agentId),
    );
    expect(receipt.agentId).toBe(agentId);
    const types = audit.recorded().map((e) => e.type);
    expect(types).toContain(EventType.ArtifactAttestation);
    expect(types).not.toContain(EventType.ArtifactVerificationFailed);
  });

  it("releases without verification when the agent has no active task", async () => {
    const { client, audit, taskManager, projectId, orchId, lease } = build();
    const taskId = parseTaskId("task-noagent");
    const agentId = parseAgentId(`${projectId}:writer:g3`);
    await seedTask(taskManager, taskId, projectId);
    await client.register({
      projectId,
      agentId,
      persona: parsePersonaId("writer"),
      role: "specialist",
      status: "settled",
    });
    const held = await lease.acquireOrchestrator(projectId, orchId, parseInstanceId("i1"));
    const receipt = await client.requestRelease(
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: parseInstanceId("i1"),
        fencingToken: held.fencingToken,
      },
      { projectId, agentId },
    );
    expect(receipt.agentId).toBe(agentId);
    const types = audit.recorded().map((e) => e.type);
    expect(types).not.toContain(EventType.ArtifactAttestation);
  });
});
