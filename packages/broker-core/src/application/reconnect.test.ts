import { describe, expect, it } from "vitest";

/**
 * M5-3 (blueprint §20.2) agent reconnect + message replay.
 *
 * These tests exercise the broker reconnect handshake directly (in-memory
 * registries + message broker) and assert the §25 acceptance criteria:
 *   - an agent reconnects with the same logical identity;
 *   - unacknowledged messages are replayed (at-least-once, §26);
 *   - a superseded connection cannot continue sending accepted events;
 *   - current task context is restored and runtime/pane/workspace reconciled.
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
  parseConnectionId,
  parseInstanceId,
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  parseWorkspaceId,
} from "@contracts/ids";
import type { AgentId, ConnectionId, ProjectId, SessionId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { ReconnectRequest } from "@contracts/ports/broker-client";
import type { PersonaDefinition } from "@contracts/persona";
import { EventType } from "@contracts/events";
import {
  AgentNotDisconnectedError,
  MessageDeliveryRejectedError,
  ReconnectCredentialError,
  UnknownConnectionError,
} from "@contracts/errors";

interface Built {
  clock: FakeClock;
  ids: DeterministicIdGenerator;
  audit: RecordingAuditLogger;
  registry: InMemoryAgentRegistry;
  messages: InMemoryMessageRepository;
  personas: InMemoryPersonaStore;
  client: Broker;
  projectId: ProjectId;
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
  const projectId = parseProjectId("p");
  const agentId = parseAgentId(`${projectId}:reviewer:a1`);
  const sessionId = parseSessionId("sess-a1");
  const credential = "reconn-secret-1";
  const connA = parseConnectionId("conn-a");

  // Acquire an orchestrator lease so orchestrator-sent replay messages validate.
  await lease.acquireOrchestrator(
    projectId,
    parseAgentId(`${projectId}:orchestrator`),
    parseInstanceId("inst-1"),
  );

  return {
    clock,
    ids,
    audit,
    registry,
    messages,
    personas,
    client,
    projectId,
    agentId,
    sessionId,
    credential,
    connA,
  };
}

/** Register a connected, working agent with task/runtime/pane/workspace context. */
async function registerWorkingAgent(b: Built, status: "working" | "idle" | "ready" = "working") {
  await b.registry.register({
    agentId: b.agentId,
    projectId: b.projectId,
    persona: parsePersonaId("reviewer"),
    role: "specialist",
    status,
    connectionId: b.connA,
    sessionId: b.sessionId,
    surfaceId: parseSurfaceId("surf-1"),
    workspaceId: parseWorkspaceId("ws-1"),
    activeTaskId: parseTaskId("task-1"),
    activeRunId: parseRunId("run-1"),
    persistent: false,
    reconnectCredential: b.credential,
    supersededConnectionIds: [],
    createdAt: b.clock.now(),
    updatedAt: b.clock.now(),
  });
}

function sampleMessage(b: Built, from: AgentId, to: AgentId, messageId: string): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(messageId),
    idempotencyKey: `idem-${messageId}`,
    correlationId: "c1",
    projectId: b.projectId,
    from,
    to,
    type: "task",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text: "do the thing" },
    createdAt: b.clock.now(),
  };
}

function reconnectRequest(b: Built, overrides: Partial<ReconnectRequest> = {}): ReconnectRequest {
  return {
    agentId: b.agentId,
    sessionId: b.sessionId,
    previousConnectionId: b.connA,
    reconnectCredential: b.credential,
    ...overrides,
  };
}

describe("M5-3 agent reconnect (§20.2)", () => {
  it("reconnects with the same logical identity and issues a new connection ID", async () => {
    const b = await build();
    await registerWorkingAgent(b);
    // Force the agent into the disconnected state (M5-0 transition).
    await b.registry.updateStatus(b.agentId, "disconnected");

    const result = await b.client.reconnect(reconnectRequest(b));

    expect(result.agentId).toBe(b.agentId);
    expect(result.connectionId).not.toBe(b.connA);
    expect(result.status).toBe("ready");

    const record = await b.registry.get(b.agentId);
    expect(record?.connectionId).toBe(result.connectionId);
    expect(record?.status).toBe("ready");
    // The credential is rotated so a stale process cannot reconnect again.
    expect(record?.reconnectCredential).not.toBe(b.credential);
    expect(record?.supersededConnectionIds).toContain(b.connA);
  });

  it("replays unacknowledged messages to the reconnected agent (at-least-once, §26)", async () => {
    const b = await build();
    await registerWorkingAgent(b);
    const orchestrator = parseAgentId(`${b.projectId}:orchestrator`);

    // Two messages delivered to the agent, neither acknowledged.
    const m1 = sampleMessage(b, orchestrator, b.agentId, "m1");
    const m2 = sampleMessage(b, orchestrator, b.agentId, "m2");
    await b.client.send(m1, { kind: "orchestrator", auth: makeOrchAuth(b) });
    await b.client.send(m2, { kind: "orchestrator", auth: makeOrchAuth(b) });

    // The agent acks m1; m2 stays unacknowledged.
    await b.client.acknowledge(m1.messageId);
    await b.registry.updateStatus(b.agentId, "disconnected");

    const replayed: AgentMessage[] = [];
    b.client.setDeliverySink((m) => replayed.push(m));

    const result = await b.client.reconnect(reconnectRequest(b));

    expect(result.replayedMessageIds).toEqual([m2.messageId]);
    // Push is deferred to BrokerServer.onClientConnected; domain reconnect only reports owed ids.
    expect(replayed).toEqual([]);
    // m2 is still unacknowledged after reconnect (at-least-once: replay does not ack).
    const stored = await b.messages.findById(m2.messageId);
    expect(stored?.acknowledgedAt).toBeNull();
  });

  it("does not re-call deliverySink on duplicate idempotency send", async () => {
    const b = await build();
    await registerWorkingAgent(b);
    const orchestrator = parseAgentId(`${b.projectId}:orchestrator`);
    const pushed: AgentMessage[] = [];
    b.client.setDeliverySink((m) => pushed.push(m));

    const msg = sampleMessage(b, orchestrator, b.agentId, "dup-sink");
    const first = await b.client.send(msg, { kind: "orchestrator", auth: makeOrchAuth(b) });
    expect(first.status).toBe("delivered");
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.messageId).toBe(msg.messageId);

    const second = await b.client.send(msg, { kind: "orchestrator", auth: makeOrchAuth(b) });
    expect(second.status).toBe("duplicate");
    expect(pushed).toHaveLength(1);
  });

  it("rejects sends from a superseded connection after reconnect", async () => {
    const b = await build();
    // Seed the `reviewer` persona granting specialist-to-specialist messaging
    // (§14.3) so the connection-supersession assertion is the only gate here.
    const reviewerPersona: PersonaDefinition = {
      id: parsePersonaId("reviewer"),
      version: "1.0.0",
      name: "reviewer",
      role: "specialist",
      description: "reviewer persona",
      communication: { canSpawn: false, canMessageAgents: true, canMessageOrchestrator: true, canMessageHuman: true },
    };
    b.personas.seed(reviewerPersona);
    await registerWorkingAgent(b);
    // Register a live recipient so the agent's send has a known target.
    const recipient = parseAgentId(`${b.projectId}:reviewer:r2`);
    await b.registry.register({
      agentId: recipient,
      projectId: b.projectId,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "idle",
      connectionId: parseConnectionId("conn-r2"),
      sessionId: b.sessionId,
      surfaceId: null,
      workspaceId: null,
      activeTaskId: null,
      activeRunId: null,
      persistent: false,
      reconnectCredential: null,
      supersededConnectionIds: [],
      createdAt: b.clock.now(),
      updatedAt: b.clock.now(),
    });
    await b.registry.updateStatus(b.agentId, "disconnected");
    await b.client.reconnect(reconnectRequest(b));

    // A send presented with the OLD (superseded) connection must be rejected.
    const msg = sampleMessage(b, b.agentId, parseAgentId(`${b.projectId}:reviewer:r2`), "m3");
    await expect(
      b.client.send(msg, {
        kind: "agent",
        agentId: b.agentId,
        projectId: b.projectId,
        connectionId: b.connA,
      }),
    ).rejects.toBeInstanceOf(MessageDeliveryRejectedError);

    // A send with the NEW connection succeeds.
    const newConn = (await b.registry.get(b.agentId))?.connectionId;
    expect(newConn).toBeDefined();
    const ok = await b.client.send(
      sampleMessage(b, b.agentId, parseAgentId(`${b.projectId}:reviewer:r2`), "m4"),
      { kind: "agent", agentId: b.agentId, projectId: b.projectId, connectionId: newConn! },
    );
    expect(ok.status).toBe("delivered");
  });

  it("restores task context and reconciles runtime/pane/workspace on reconnect", async () => {
    const b = await build();
    await registerWorkingAgent(b);
    await b.registry.updateStatus(b.agentId, "disconnected");

    const result = await b.client.reconnect(reconnectRequest(b));

    expect(result.restoredTaskId).toBe(parseTaskId("task-1"));
    expect(result.restoredRunId).toBe(parseRunId("run-1"));
    expect(result.surfaceId).toBe(parseSurfaceId("surf-1"));
    expect(result.workspaceId).toBe(parseWorkspaceId("ws-1"));
    expect(result.sessionId).toBe(b.sessionId);
  });

  it("emits an agent.reconnected audit event", async () => {
    const b = await build();
    await registerWorkingAgent(b);
    await b.registry.updateStatus(b.agentId, "disconnected");

    await b.client.reconnect(reconnectRequest(b));

    const events = b.audit.recorded().filter((e) => e.type === EventType.AgentReconnected);
    expect(events).toHaveLength(1);
    expect(events[0]?.agentId).toBe(b.agentId);
    expect(events[0]?.payload.previousConnectionId).toBe(b.connA);
  });

  it("rejects reconnect when the credential does not match", async () => {
    const b = await build();
    await registerWorkingAgent(b);
    await b.registry.updateStatus(b.agentId, "disconnected");

    await expect(
      b.client.reconnect(reconnectRequest(b, { reconnectCredential: "wrong" })),
    ).rejects.toBeInstanceOf(ReconnectCredentialError);
  });

  it("rejects reconnect when the agent is not disconnected", async () => {
    const b = await build();
    await registerWorkingAgent(b); // still 'working'

    await expect(b.client.reconnect(reconnectRequest(b))).rejects.toBeInstanceOf(
      AgentNotDisconnectedError,
    );
  });

  it("rejects reconnect when the previous connection ID is unknown", async () => {
    const b = await build();
    await registerWorkingAgent(b);
    await b.registry.updateStatus(b.agentId, "disconnected");

    await expect(
      b.client.reconnect(reconnectRequest(b, { previousConnectionId: parseConnectionId("ghost") })),
    ).rejects.toBeInstanceOf(UnknownConnectionError);
  });

  it("rejects reconnect for an unknown agent", async () => {
    const b = await build();
    await expect(
      b.client.reconnect({
        agentId: parseAgentId(`${b.projectId}:reviewer:missing`),
        sessionId: b.sessionId,
        previousConnectionId: b.connA,
        reconnectCredential: b.credential,
      }),
    ).rejects.toThrow();
  });
});

/** Minimal orchestrator auth for the in-memory lease service (no validation in tests). */
function makeOrchAuth(b: Built) {
  return {
    projectId: b.projectId,
    holderAgentId: parseAgentId(`${b.projectId}:orchestrator`),
    holderInstanceId: parseInstanceId("inst-1"),
    fencingToken: 1,
  };
}
