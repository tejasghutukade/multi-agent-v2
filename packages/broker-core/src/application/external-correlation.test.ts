import { describe, expect, it } from "vitest";

/**
 * U7 / KTD8: opaque externalReference round-trips through getSpawn and
 * task.terminal so an external router can correlate stage completion.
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
import { InMemoryRunResultRepository } from "../infrastructure/in-memory/in-memory-run-result-repository";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { ScopedArtifactStore } from "@contracts/artifact-scope";
import { Broker } from "./broker";
import { EventType } from "@contracts/events";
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
import type { AgentId } from "@contracts/ids";
import type { AgentRecord } from "@contracts/agents";
import type { ExternalReference } from "@contracts/ports/broker-client";
import type { SpawnRequestRecord } from "@contracts/ports/spawn-request-repository";
import { isNeedsPriorStage } from "@contracts/wire/run-result-data";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { PersonaDefinition } from "@contracts/persona";

const KEY = "idem-ext-corr-1";
const EXT_REF: ExternalReference = {
  system: "external-board",
  entityType: "ticket",
  entityId: "T-42",
  executionId: "exec-9",
};

const writerPersona: PersonaDefinition = {
  id: parsePersonaId("writer-p"),
  version: "1",
  name: "writer",
  role: "specialist",
  description: "writer",
  writer: true,
  workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
};

const reviewerPersona: PersonaDefinition = {
  id: parsePersonaId("reviewer"),
  version: "1",
  name: "Reviewer",
  role: "specialist",
  description: "Reviews",
  communication: {
    canSpawn: false,
    canMessageAgents: true,
    canMessageOrchestrator: false,
    canMessageHuman: false,
  },
};

function build() {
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
  personas.seed(writerPersona);
  personas.seed(reviewerPersona);
  const spawnRequests = new InMemorySpawnRequestRepository();
  const projects = new InMemoryProjectRepository([
    { projectId: parseProjectId("p"), repoRoot: "/repo", baseBranch: "main" },
  ]);
  const artifacts = new InMemoryArtifactStore(clock);
  const artifactStore = new ScopedArtifactStore(artifacts, {
    resolver: projects,
    audit,
    clock,
    ids,
  });
  const runResults = new InMemoryRunResultRepository();
  const lease = new OrchestratorLeaseService(new InMemoryLeaseRepository(), clock, ids, audit);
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
    registry,
    taskManager,
    spawnRequests,
    audit,
    runResults,
    artifacts,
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

function spawnRecord(overrides: Partial<SpawnRequestRecord> = {}): SpawnRequestRecord {
  return {
    idempotencyKey: KEY,
    projectId: parseProjectId("p"),
    agentId: parseAgentId("p:reviewer:1"),
    persona: parsePersonaId("reviewer"),
    taskId: parseTaskId("task-1"),
    workspaceMode: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function agentRecord(agentId: string, taskId: string, runId: string): AgentRecord {
  return {
    agentId: parseAgentId(agentId),
    projectId: parseProjectId("p"),
    persona: parsePersonaId("reviewer"),
    role: "specialist",
    status: "ready",
    connectionId: null,
    sessionId: null,
    surfaceId: null,
    workspaceId: null,
    activeTaskId: parseTaskId(taskId),
    activeRunId: parseRunId(runId),
    reconnectCredential: null,
    supersededConnectionIds: [],
    persistent: false,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

async function releaseAuth(b: ReturnType<typeof build>) {
  const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
  return b.auth(held.fencingToken);
}

async function seedTask(
  b: ReturnType<typeof build>,
  taskId: ReturnType<typeof parseTaskId>,
  agentId: AgentId,
) {
  await b.taskManager.save({
    taskId,
    projectId: b.projectId,
    title: String(taskId),
    status: "running",
    assignedAgentId: agentId,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  });
}

async function registerWorkingAgent(
  b: ReturnType<typeof build>,
  agentId: AgentId,
  taskId: ReturnType<typeof parseTaskId>,
  runId: ReturnType<typeof parseRunId>,
  artifactId: ReturnType<typeof parseArtifactId>,
): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "art-ext-"));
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

describe("U7 external correlation: getSpawn", () => {
  it("round-trips externalReference as getSpawn.externalRef", async () => {
    const { client, registry, spawnRequests } = build();
    await spawnRequests.reserve(spawnRecord({ externalReference: EXT_REF }));
    await registry.register(agentRecord("p:reviewer:1", "task-1", "run-9"));

    const result = await client.getSpawn(KEY);
    expect(result).not.toBeNull();
    expect(result?.externalRef).toEqual(EXT_REF);
  });

  it("returns null externalRef when spawn had no externalReference", async () => {
    const { client, registry, spawnRequests } = build();
    await spawnRequests.reserve(spawnRecord());
    await registry.register(agentRecord("p:reviewer:1", "task-1", "run-9"));

    const result = await client.getSpawn(KEY);
    expect(result?.externalRef).toBeNull();
  });
});

describe("U7 external correlation: task.terminal", () => {
  it("includes externalReference on task.terminal when spawn had one", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:term-ext") as AgentId;
    const taskId = parseTaskId("task-term-ext");
    const runId = parseRunId("run-term-ext");
    const artifactId = parseArtifactId("art-term-ext");
    await b.spawnRequests.reserve(
      spawnRecord({
        idempotencyKey: "idem-term-ext",
        agentId,
        persona: parsePersonaId("writer-p"),
        taskId,
        externalReference: EXT_REF,
      }),
    );
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);
    await seedTask(b, taskId, agentId);

    await b.client.requestRelease(await releaseAuth(b), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });

    const terminal = b.audit.recorded().filter((e) => e.type === EventType.TaskTerminal);
    expect(terminal.length).toBe(1);
    const payload = terminal[0]?.payload as Record<string, unknown>;
    expect(payload.externalReference).toEqual(EXT_REF);
  });

  it("omits externalReference on task.terminal when spawn had none", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:term-none") as AgentId;
    const taskId = parseTaskId("task-term-none");
    const runId = parseRunId("run-term-none");
    const artifactId = parseArtifactId("art-term-none");
    await b.spawnRequests.reserve(
      spawnRecord({
        idempotencyKey: "idem-term-none",
        agentId,
        persona: parsePersonaId("writer-p"),
        taskId,
      }),
    );
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);
    await seedTask(b, taskId, agentId);

    await b.client.requestRelease(await releaseAuth(b), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });

    const terminal = b.audit.recorded().filter((e) => e.type === EventType.TaskTerminal);
    expect(terminal.length).toBe(1);
    const payload = terminal[0]?.payload as Record<string, unknown>;
    expect(payload.externalReference).toBeUndefined();
  });

  it("requestSpawn without taskId still binds spawn_keys and surfaces externalReference on task.terminal", async () => {
    const b = build();
    const auth = await releaseAuth(b);
    const idem = "idem-auto-taskid";

    const receipt = await b.client.requestSpawn(auth, {
      projectId: b.projectId,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: idem,
      externalReference: EXT_REF,
      initialTask: { title: "Auto task", description: "mint taskId path" },
    });

    const spawn = await b.client.getSpawn(idem);
    expect(spawn?.externalRef).toEqual(EXT_REF);
    expect(spawn?.taskId).not.toBeNull();
    expect(spawn?.taskId).toBeDefined();

    await b.registry.updateStatus(receipt.agentId, "connecting");
    await b.registry.updateStatus(receipt.agentId, "ready");
    await b.registry.updateStatus(receipt.agentId, "idle");
    await b.registry.updateStatus(receipt.agentId, "working");
    await b.client.requestRelease(auth, {
      projectId: b.projectId,
      agentId: receipt.agentId,
      mode: "forced",
    });

    const terminal = b.audit.recorded().filter((e) => e.type === EventType.TaskTerminal);
    expect(terminal.length).toBe(1);
    const payload = terminal[0]?.payload as Record<string, unknown>;
    expect(payload.externalReference).toEqual(EXT_REF);
  });
});

describe("U7 external correlation: needs-prior-stage via getRunResult", () => {
  it("retrieves needs-prior-stage data after publish", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:nps") as AgentId;
    const taskId = parseTaskId("task-nps");
    const runId = parseRunId("run-nps");
    const artifactId = parseArtifactId("art-nps");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);
    await seedTask(b, taskId, agentId);

    const needsPrior = {
      kind: "needs-prior-stage" as const,
      targetPersona: "scout",
      feedback: "missing keyPaths",
    };
    await b.client.publishRunResult({
      principal: {
        kind: "agent",
        agentId,
        projectId: b.projectId,
        connectionId: parseConnectionId("conn-nps"),
      },
      outcome: "partial",
      summary: "upstream insufficient",
      artifactIds: [],
      warnings: [],
      nextActions: [],
      data: needsPrior,
    });

    const result = await b.client.getRunResult(runId);
    expect(result).not.toBeNull();
    expect(isNeedsPriorStage(result?.data)).toBe(true);
    expect(result?.data).toEqual(needsPrior);
  });
});
