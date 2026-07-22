import { describe, expect, it } from "vitest";

/**
 * M5.x correlation (WB-0036): the generic spawn idempotency key is queryable
 * through the public broker boundary (`getSpawn`) and surfaced on `getTask`.
 *
 * These tests seed the durable spawn repository + agent registry directly
 * (the spawn persistence path itself is covered by spawn-request-repository
 * and m2 e2e tests) and assert the correlation resolution behaviour.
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
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { ScopedArtifactStore } from "@contracts/artifact-scope";
import { Broker } from "./broker";

import {
  parseAgentId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseTaskId,
} from "@contracts/ids";
import type { AgentRecord } from "@contracts/agents";
import type { SpawnRequestRecord } from "@contracts/ports/spawn-request-repository";
import type { TaskRecord } from "@contracts/tasks";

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
  const spawnRequests = new InMemorySpawnRequestRepository();
  const projects = new InMemoryProjectRepository([]);
  const artifactStore = new ScopedArtifactStore(new InMemoryArtifactStore(clock), {
    resolver: projects,
    audit,
    clock,
    ids,
  });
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
    audit,
    clock,
    ids,
    lease,
    brokerSocketPath: "",
  });
  return { client, registry, taskManager, spawnRequests, clock };
}

const KEY = "idem-abc-123";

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

describe("M5.x correlation: getSpawn", () => {
  it("returns the spawn's agentId/taskId/runId/idempotencyKey for a known key", async () => {
    const { client, registry, spawnRequests } = build();
    await spawnRequests.reserve(spawnRecord());
    await registry.register(agentRecord("p:reviewer:1", "task-1", "run-9"));

    const result = await client.getSpawn(KEY);
    expect(result).not.toBeNull();
    expect(result?.agentId).toBe(parseAgentId("p:reviewer:1"));
    expect(result?.taskId).toBe(parseTaskId("task-1"));
    expect(result?.runId).toBe(parseRunId("run-9"));
    expect(result?.idempotencyKey).toBe(KEY);
    expect(result?.externalRef).toBeNull();
  });

  it("returns null for an unknown key", async () => {
    const { client } = build();
    expect(await client.getSpawn("does-not-exist")).toBeNull();
  });

  it("resolves runId as null when the agent has no active run", async () => {
    const { client, registry, spawnRequests } = build();
    await spawnRequests.reserve(spawnRecord({ taskId: null }));
    await registry.register({
      ...agentRecord("p:reviewer:1", "task-1", "run-9"),
      activeTaskId: null,
      activeRunId: null,
    });
    const result = await client.getSpawn(KEY);
    expect(result?.taskId).toBeNull();
    expect(result?.runId).toBeNull();
  });
});

describe("M5.x correlation: getTask enrichment", () => {
  it("attaches the spawn idempotencyKey to a retrieved task", async () => {
    const { client, taskManager, spawnRequests } = build();
    await spawnRequests.reserve(spawnRecord());
    const task: TaskRecord = {
      taskId: parseTaskId("task-1"),
      projectId: parseProjectId("p"),
      title: "do the thing",
      status: "running",
      assignedAgentId: parseAgentId("p:reviewer:1"),
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
    };
    await taskManager.save(task);

    const fetched = await client.getTask(parseTaskId("task-1"));
    expect(fetched?.idempotencyKey).toBe(KEY);
  });

  it("leaves idempotencyKey absent when no spawn is associated with the task", async () => {
    const { client, taskManager } = build();
    const task: TaskRecord = {
      taskId: parseTaskId("task-2"),
      projectId: parseProjectId("p"),
      title: "other",
      status: "created",
      assignedAgentId: null,
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
    };
    await taskManager.save(task);
    const fetched = await client.getTask(parseTaskId("task-2"));
    expect(fetched?.idempotencyKey).toBeUndefined();
  });
});
