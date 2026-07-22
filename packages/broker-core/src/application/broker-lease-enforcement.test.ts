import { describe, it, expect } from "vitest";
import { Broker } from "./broker";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository";
import { createTestTaskManager } from "../test-support/test-task-manager";
import { InMemoryMessageBroker } from "../infrastructure/in-memory/in-memory-message-broker";
import { FakePiRuntimeAdapter } from "../infrastructure/in-memory/fake-pi-runtime-adapter";
import { FakeSurfaceManager } from "../infrastructure/in-memory/fake-surface-manager";
import { InMemoryLeaseRepository } from "../infrastructure/in-memory/in-memory-lease-repository";
import { InMemoryWorkspaceManager } from "../infrastructure/in-memory/in-memory-workspace-manager";
import { FakeGitBackend } from "../test-support/fake-git-backend";
import { InMemoryPersonaStore } from "../infrastructure/in-memory/in-memory-persona-store";
import { InMemoryProjectRepository } from "../infrastructure/in-memory/in-memory-project-repository";
import { InMemorySpawnRequestRepository } from "../infrastructure/in-memory/in-memory-spawn-request-repository";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import {
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  orchestratorAgentId,
} from "@contracts/ids";
import { parseAgentMessage } from "@contracts/messages";
import {
  DuplicateSpawnRequestError,
  MessageDeliveryRejectedError,
  OrchestratorLeaseNotHeldError,
  WriterAgentRequiresWorktreeError,
} from "@contracts/errors";
import type { OrchestratorAuth } from "@contracts/leases";

const INSTANCE = parseInstanceId("inst-1");

function build(allowWriterAgents = false) {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const messages = new InMemoryMessageRepository();
  const { taskManager } = createTestTaskManager();
  const broker = new InMemoryMessageBroker(messages, registry, clock, ids, audit);
  const runtime = new FakePiRuntimeAdapter(ids);
  const surfaces = new FakeSurfaceManager(ids);
  const repo = new InMemoryLeaseRepository();
  const workspaces = new InMemoryWorkspaceManager(ids, new FakeGitBackend());
  const personas = new InMemoryPersonaStore();
  personas.seed({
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
  });
  personas.seed({
    id: parsePersonaId("writer"),
    version: "1",
    name: "Writer",
    role: "specialist",
    description: "Writes code",
    writer: true,
    communication: {
      canSpawn: false,
      canMessageAgents: true,
      canMessageOrchestrator: false,
      canMessageHuman: false,
    },
  });
  const spawnRequests = new InMemorySpawnRequestRepository();
  const lease = new OrchestratorLeaseService(repo, clock, ids, audit);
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
    projects: new InMemoryProjectRepository([
      { projectId: parseProjectId("p"), repoRoot: "/repo/p", baseBranch: "main" },
    ]),
    artifacts: new InMemoryArtifactStore(clock),
    audit,
    clock,
    ids,
    lease,
    brokerSocketPath: "",
    allowWriterAgents,
  });
  const projectId = parseProjectId("p");
  const orchId = orchestratorAgentId(projectId);
  return {
    clock,
    ids,
    audit,
    registry,
    broker,
    runtime,
    surfaces,
    lease,
    client,
    projectId,
    orchId,
  };
}

function authOf(
  projectId: ReturnType<typeof parseProjectId>,
  orchId: ReturnType<typeof parseAgentId>,
  instanceId: ReturnType<typeof parseInstanceId>,
  token: number,
): OrchestratorAuth {
  return { projectId, holderAgentId: orchId, holderInstanceId: instanceId, fencingToken: token };
}

function sampleMessage(
  projectId: ReturnType<typeof parseProjectId>,
  from: ReturnType<typeof parseAgentId>,
  to: ReturnType<typeof parseAgentId>,
) {
  return parseAgentMessage({
    schemaVersion: 1,
    messageId: "m1",
    idempotencyKey: "i1",
    correlationId: "c",
    projectId,
    from,
    to,
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text: "hello" },
    createdAt: "2024-01-01T00:00:00.000Z",
  });
}

describe("Broker lease enforcement (M1.6)", () => {
  it("rejects spawn with an invalid fencing token", async () => {
    const { client, projectId, orchId, lease } = build();
    const held = await lease.acquireOrchestrator(projectId, orchId, INSTANCE);
    await expect(
      client.requestSpawn(authOf(projectId, orchId, INSTANCE, held.fencingToken + 1), {
        projectId,
        persona: parsePersonaId("reviewer"),
        idempotencyKey: "k",
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
  });

  it("allows spawn with a valid auth", async () => {
    const { client, projectId, orchId, lease } = build();
    const held = await lease.acquireOrchestrator(projectId, orchId, INSTANCE);
    const receipt = await client.requestSpawn(
      authOf(projectId, orchId, INSTANCE, held.fencingToken),
      {
        projectId,
        persona: parsePersonaId("reviewer"),
        idempotencyKey: "k",
      },
    );
    expect(receipt.agentId).toBeDefined();
  });

  it("rejects release with a wrong token", async () => {
    const { client, projectId, orchId, lease } = build();
    const held = await lease.acquireOrchestrator(projectId, orchId, INSTANCE);
    const spawn = await client.requestSpawn(
      authOf(projectId, orchId, INSTANCE, held.fencingToken),
      {
        projectId,
        persona: parsePersonaId("reviewer"),
        idempotencyKey: "k",
      },
    );
    await expect(
      client.requestRelease(authOf(projectId, orchId, INSTANCE, held.fencingToken + 5), {
        projectId,
        agentId: spawn.agentId,
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
  });

  it("rejects orchestrator send with a stale token", async () => {
    const { client, projectId, orchId, lease } = build();
    const held = await lease.acquireOrchestrator(projectId, orchId, INSTANCE);
    const msg = sampleMessage(projectId, orchId, parseAgentId("p:x"));
    await expect(
      client.send(msg, {
        kind: "orchestrator",
        auth: authOf(projectId, orchId, INSTANCE, held.fencingToken + 1),
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
  });

  it("rejects agent send when the message `from` does not match the connection principal", async () => {
    const { client, projectId, registry } = build();
    const agentA = parseAgentId(`${projectId}:reviewer:a1`);
    const agentB = parseAgentId(`${projectId}:reviewer:b1`);
    for (const a of [agentA, agentB]) {
      await registry.register({
        agentId: a,
        projectId,
        persona: parsePersonaId("reviewer"),
        role: "specialist",
        status: "idle",
        connectionId: null,
        sessionId: null,
        surfaceId: null,
        workspaceId: null,
        activeTaskId: null,
        activeRunId: null,
        persistent: false,
        reconnectCredential: null,
        supersededConnectionIds: [],
        createdAt: "2024-01-01T00:00:00.000Z",
        updatedAt: "2024-01-01T00:00:00.000Z",
      });
    }
    const msg = sampleMessage(projectId, agentA, parseAgentId("p:x"));
    // principal claims to be agentB but message is from agentA -> mismatch
    await expect(
      client.send(msg, {
        kind: "agent",
        agentId: agentB,
        projectId,
        connectionId: parseConnectionId("c1"),
      }),
    ).rejects.toBeInstanceOf(MessageDeliveryRejectedError);
  });

  it("allows agent send when identity matches and recipient exists", async () => {
    const { client, projectId, registry } = build();
    const agentA = parseAgentId(`${projectId}:reviewer:a1`);
    const recipient = parseAgentId(`${projectId}:reviewer:r1`);
    await registry.register({
      agentId: agentA,
      projectId,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "idle",
      connectionId: null,
      sessionId: null,
      surfaceId: null,
      workspaceId: null,
      activeTaskId: null,
      activeRunId: null,
      persistent: false,
      reconnectCredential: null,
      supersededConnectionIds: [],
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
    });
    await registry.register({
      agentId: recipient,
      projectId,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "idle",
      connectionId: parseConnectionId("c1"),
      sessionId: null,
      surfaceId: null,
      workspaceId: null,
      activeTaskId: null,
      activeRunId: null,
      persistent: false,
      reconnectCredential: null,
      supersededConnectionIds: [],
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
    });
    const msg = sampleMessage(projectId, agentA, recipient);
    const receipt = await client.send(msg, {
      kind: "agent",
      agentId: agentA,
      projectId,
      connectionId: parseConnectionId("c1"),
    });
    expect(receipt.status).toBe("delivered");
  });

  it("enforces durable idempotency: same key returns same agent, different data is rejected", async () => {
    const { client, projectId, orchId, lease } = build();
    const held = await lease.acquireOrchestrator(projectId, orchId, INSTANCE);
    const a = await client.requestSpawn(authOf(projectId, orchId, INSTANCE, held.fencingToken), {
      projectId,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "idem-1",
    });
    const b = await client.requestSpawn(authOf(projectId, orchId, INSTANCE, held.fencingToken), {
      projectId,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "idem-1",
    });
    expect(b.agentId).toBe(a.agentId);
    await expect(
      client.requestSpawn(authOf(projectId, orchId, INSTANCE, held.fencingToken), {
        projectId,
        persona: parsePersonaId("reviewer"),
        workspaceMode: "git-worktree",
        idempotencyKey: "idem-1",
      }),
    ).rejects.toBeInstanceOf(DuplicateSpawnRequestError);
  });

  it("rejects writer personas in the shared checkout", async () => {
    const { client, projectId, orchId, lease } = build(false);
    const held = await lease.acquireOrchestrator(projectId, orchId, INSTANCE);
    await expect(
      client.requestSpawn(authOf(projectId, orchId, INSTANCE, held.fencingToken), {
        projectId,
        persona: parsePersonaId("writer"),
        idempotencyKey: "w1",
      }),
    ).rejects.toBeInstanceOf(WriterAgentRequiresWorktreeError);
  });
});
