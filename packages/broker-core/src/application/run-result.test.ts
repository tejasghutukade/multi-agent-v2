import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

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
import type { BrokerClient } from "@contracts/ports/broker-client";
import type { AgentId } from "@contracts/ids";
import type { ProjectRepository } from "@contracts/ports/project-repository";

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
import { InMemoryRunResultRepository } from "../infrastructure/in-memory/in-memory-run-result-repository";
import { Broker } from "./broker";
import { EventType } from "@contracts/events";

const writerPersona: PersonaDefinition = {
  id: parsePersonaId("writer-p"),
  version: "1",
  name: "writer",
  role: "specialist",
  description: "writer",
  writer: true,
  workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
};

interface Built {
  client: BrokerClient;
  runResults: InMemoryRunResultRepository;
  artifacts: InMemoryArtifactStore;
  registry: InMemoryAgentRegistry;
  audit: RecordingAuditLogger;
  git: FakeGitBackend;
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
  const workspaces = new InMemoryWorkspaceManager(ids, git, mkdtempSync(join(tmpdir(), "wt-rr-")));
  const personas = new InMemoryPersonaStore();
  personas.seed(writerPersona);
  const spawnRequests = new InMemorySpawnRequestRepository();
  const lease = new OrchestratorLeaseService(new InMemoryLeaseRepository(), clock, ids, audit);
  const artifacts = new InMemoryArtifactStore(clock);
  const projects: ProjectRepository = new InMemoryProjectRepository([
    { projectId: parseProjectId("p"), repoRoot: "/repo/wb0037", baseBranch: "main" },
  ]);
  const runResults = new InMemoryRunResultRepository();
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
    runResults,
    audit,
    clock,
    ids,
    lease,
    brokerSocketPath: "",
    gracefulReleaseTimeoutMs: 4000,
  });
  const projectId = parseProjectId("p");
  const orchId = orchestratorAgentId(projectId);
  const instanceId = parseInstanceId("inst-1");
  return {
    client,
    runResults,
    artifacts,
    registry,
    audit,
    git,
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

/** Allocate a workspace + register a working agent already bound to a task/run. */
async function registerWorkingAgent(
  b: Built,
  agentId: AgentId,
  taskId: ReturnType<typeof parseTaskId>,
  runId: ReturnType<typeof parseRunId>,
  artifactId: ReturnType<typeof parseArtifactId>,
): Promise<void> {
  b.git.seedRepo("/repo/wb0037", { "README.md": "# repo" });
  // Seed a non-empty on-disk deliverable so M4-3 attestation passes (graceful path).
  const tmp = mkdtempSync(join(tmpdir(), "art-rr-"));
  const filePath = join(tmp, "result.txt");
  writeFileSync(filePath, "done");
  await b.artifacts.create({
    artifactId,
    projectId: b.projectId,
    taskId,
    producerAgentId: String(agentId),
    type: "file",
  });
  await b.artifacts.recordArtifact({ artifactId, path: filePath, size: 4, hash: "h", runId });
  await b.client.register({
    projectId: b.projectId,
    agentId,
    persona: parsePersonaId("writer-p"),
    role: "specialist",
    status: "working",
    activeTaskId: taskId,
    activeRunId: runId,
  });
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

describe("M5.x run results (WB-0037)", () => {
  it("AC-4/AC-5: graceful release persists a completed RunResult queryable via getRunResult/listTaskRuns/getTaskResult", async () => {
    const b = build();
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
    const agentId = parseAgentId("p:writer-p:g");
    const taskId = parseTaskId("task-g");
    const runId = parseRunId("run-g");
    const artifactId = parseArtifactId("art-g");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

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

    expect(b.audit.recorded().map((e) => e.type)).toContain(EventType.ReleaseResultPublished);
    const result = await b.client.getRunResult(runId);
    expect(result).not.toBeNull();
    expect(result?.outcome).toBe("completed");
    expect(result?.artifactIds).toContain(String(artifactId));

    const byTask = await b.client.listTaskRuns(taskId);
    expect(byTask).toHaveLength(1);
    expect(await b.client.getTaskResult(taskId)).not.toBeNull();
  });

  it("AC-4/AC-5: forced release persists a partial/failed RunResult with artifactIds", async () => {
    const b = build();
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
    const agentId = parseAgentId("p:writer-p:f");
    const taskId = parseTaskId("task-f");
    const runId = parseRunId("run-f");
    const artifactId = parseArtifactId("art-f");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

    await b.client.requestRelease(b.auth(held.fencingToken), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });

    const result = await b.client.getRunResult(runId);
    expect(result).not.toBeNull();
    expect(["partial", "failed"]).toContain(result?.outcome);
    expect(result?.artifactIds).toContain(String(artifactId));
  });

  it("AC-3: a result cannot be published after the run is terminal", async () => {
    const b = build();
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
    const agentId = parseAgentId("p:writer-p:t");
    const taskId = parseTaskId("task-t");
    const runId = parseRunId("run-t");
    const artifactId = parseArtifactId("art-t");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

    // Forced release marks the run terminal and publishes a result.
    await b.client.requestRelease(b.auth(held.fencingToken), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });
    expect((await b.registry.get(agentId))?.runStatus).toBeDefined();

    // A second forced release attempt (terminal run) must not publish a new result.
    const before = await b.runResults.listByTaskId(taskId);
    await b.client.requestRelease(b.auth(held.fencingToken), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });
    const after = await b.runResults.listByTaskId(taskId);
    expect(after).toHaveLength(before.length);
  });

  it("AC-7: a task with multiple runs yields multiple RunResults; getTaskResult returns the final one", async () => {
    const b = build();
    const taskId = parseTaskId("task-multi");
    await b.runResults.save({
      runId: parseRunId("run-a"),
      taskId,
      agentId: parseAgentId("p:writer-p:a"),
      outcome: "completed",
      summary: "first",
      artifactIds: [],
      warnings: [],
      nextActions: [],
      completedAt: "2024-01-01T00:00:00.000Z",
    });
    await b.runResults.save({
      runId: parseRunId("run-b"),
      taskId,
      agentId: parseAgentId("p:writer-p:b"),
      outcome: "failed",
      summary: "second",
      artifactIds: [],
      warnings: [],
      nextActions: [],
      completedAt: "2024-02-01T00:00:00.000Z",
    });
    const list = await b.client.listTaskRuns(taskId);
    expect(list).toHaveLength(2);
    const final = await b.client.getTaskResult(taskId);
    expect(final?.runId).toBe(parseRunId("run-b"));
  });
});
