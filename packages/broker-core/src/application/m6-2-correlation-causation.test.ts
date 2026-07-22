import { describe, expect, it } from "vitest";

/**
 * M6-2 (WB-0032): correlation and causation tracking.
 *
 * Covers two acceptance criteria:
 *
 *  AC-1: replies propagate the originating correlationId and set causationId to
 *        the triggering message; the fields are persisted on the record (so the
 *        chain survives a broker restart via SQLite / the message repository).
 *
 *  AC-2: the normalized message lifecycle events (§22 — MessageAccepted /
 *        MessageDelivered / MessageAcknowledged) expose the full causation chain
 *        (messageId, correlationId, causationId, senderAgentId, recipientAgentId,
 *        messageType, expectsReply) plus the originating agent's worktree +
 *        branch (enriched from the sender's session, never the message body).
 *        Tests verify correlation/causation across a question -> reply ->
 *        follow-up sequence.
 *
 * Kept distinct from WB-0036 ExternalReference (no shared field coupling): the
 * correlation/causation here links runtime messages to one another, not to an
 * external product/system.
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
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  parseWorkspaceId,
} from "@contracts/ids";
import type { AgentId, ConnectionId, MessageId, ProjectId, SessionId, WorkspaceId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { PersonaDefinition } from "@contracts/persona";
import { EventType } from "@contracts/events";
import type { MessageLifecyclePayload } from "@contracts/events";

interface Built {
  clock: FakeClock;
  ids: DeterministicIdGenerator;
  audit: RecordingAuditLogger;
  registry: InMemoryAgentRegistry;
  personas: InMemoryPersonaStore;
  projects: InMemoryProjectRepository;
  messages: InMemoryMessageRepository;
  workspaces: InMemoryWorkspaceManager;
  client: Broker;
  projectId: ProjectId;
  askerId: AgentId;
  responderId: AgentId;
  conn: ConnectionId;
  sessionId: SessionId;
}

function specialistPersona(id: string, overrides: Partial<PersonaDefinition> = {}): PersonaDefinition {
  return {
    id: parsePersonaId(id),
    version: "1.0.0",
    name: id,
    role: "specialist",
    description: `${id} persona`,
    communication: { canSpawn: false, canMessageAgents: true, canMessageOrchestrator: true, canMessageHuman: true },
    ...overrides,
  };
}

async function build(): Promise<Built> {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const { taskManager } = createTestTaskManager();
  const messages = new InMemoryMessageRepository();
  const workspaces = new InMemoryWorkspaceManager(ids, new FakeGitBackend());
  // Wire the workspace manager so message events are enriched with worktree/branch.
  const broker = new InMemoryMessageBroker(messages, registry, clock, ids, audit, workspaces);
  const runtime = new FakePiRuntimeAdapter(ids);
  const surfaces = new FakeSurfaceManager(ids);
  const personas = new InMemoryPersonaStore();
  const spawnRequests = new InMemorySpawnRequestRepository();
  const projectId = parseProjectId("p");
  const projects = new InMemoryProjectRepository([
    { projectId, repoRoot: "/repo", baseBranch: "main" },
  ]);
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

  const askerId = parseAgentId(`${projectId}:asker:a1`);
  const responderId = parseAgentId(`${projectId}:responder:a2`);
  const conn = parseConnectionId("conn-1");
  const sessionId = parseSessionId("sess-1");

  return { clock, ids, audit, registry, personas, projects, messages, workspaces, client, projectId, askerId, responderId, conn, sessionId };
}

function registerAgent(b: Built, agentId: AgentId, personaId: string, conn: ConnectionId, workspaceId: WorkspaceId): Promise<void> {
  return b.registry.register({
    agentId,
    projectId: b.projectId,
    persona: parsePersonaId(personaId),
    role: "specialist",
    status: "ready",
    connectionId: conn,
    sessionId: b.sessionId,
    surfaceId: parseSurfaceId("surf-1"),
    workspaceId,
    activeTaskId: null,
    activeRunId: null,
    persistent: false,
    reconnectCredential: null,
    supersededConnectionIds: [],
    createdAt: b.clock.now(),
    updatedAt: b.clock.now(),
  });
}

function question(b: Built, from: AgentId, to: AgentId, correlationId = "c1", expectsReply = true): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(b.ids.generate("msg")),
    idempotencyKey: b.ids.generate("idem"),
    correlationId,
    projectId: b.projectId,
    from,
    to,
    type: "question",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply,
    body: { text: "what is the diff?" },
    createdAt: b.clock.now(),
  };
}

function reply(b: Built, from: AgentId, to: AgentId, causationId: MessageId, correlationId = "c1", expectsReply = false): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(b.ids.generate("msg")),
    idempotencyKey: b.ids.generate("idem"),
    correlationId,
    causationId,
    projectId: b.projectId,
    from,
    to,
    type: "reply",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply,
    body: { text: "the diff is clean" },
    createdAt: b.clock.now(),
  };
}

function principal(b: Built, agentId: AgentId, conn: ConnectionId) {
  return { kind: "agent" as const, agentId, projectId: b.projectId, connectionId: conn };
}

function messageEvents(b: Built) {
  return b.audit.recorded().filter((e) =>
    e.type === EventType.MessageAccepted ||
    e.type === EventType.MessageDelivered ||
    e.type === EventType.MessageAcknowledged,
  );
}

describe("M6-2 correlation and causation tracking (WB-0032)", () => {
  it("AC-1: a reply propagates the question's correlationId and sets causationId to the question", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    const askerWsHandle = await b.workspaces.allocate({ projectId: b.projectId, agentId: b.askerId, taskId: parseTaskId("t1"), mode: "shared-readonly", repoRoot: "/repo", baseRef: "feat/asker" });
    const askerWs = askerWsHandle.workspaceId;
    const responderWsHandle = await b.workspaces.allocate({ projectId: b.projectId, agentId: b.responderId, taskId: parseTaskId("t2"), mode: "shared-readonly", repoRoot: "/repo", baseRef: "feat/responder" });
    const responderWs = responderWsHandle.workspaceId;
    await registerAgent(b, b.askerId, "asker", b.conn, askerWs);
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), responderWs);

    const q = question(b, b.askerId, b.responderId, "corr-1");
    await b.client.send(q, principal(b, b.askerId, b.conn));

    const r = reply(b, b.responderId, b.askerId, q.messageId, "corr-1");
    const receipt = await b.client.send(r, principal(b, b.responderId, parseConnectionId("conn-2")));
    expect(receipt.status).toBe("delivered");

    const stored = await b.messages.findById(r.messageId);
    expect(stored).not.toBeNull();
    // AC-1: correlationId propagated, causationId set to the triggering question.
    expect(stored?.message.correlationId).toBe("corr-1");
    expect(stored?.message.causationId).toBe(q.messageId);
    // The reply routes back to the asking specialist.
    expect(stored?.message.to).toBe(b.askerId);
    expect(stored?.message.senderAgentId).toBe(b.askerId);
  });

  it("AC-1: correlation/causation survive persistence (round-trip via the message repository)", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

    const q = question(b, b.askerId, b.responderId, "corr-persist");
    await b.client.send(q, principal(b, b.askerId, b.conn));
    const r = reply(b, b.responderId, b.askerId, q.messageId, "corr-persist");
    await b.client.send(r, principal(b, b.responderId, parseConnectionId("conn-2")));

    // The persisted record keeps both fields; a fresh lookup proves durability.
    const stored = await b.messages.findById(r.messageId);
    expect(stored?.message.correlationId).toBe("corr-persist");
    expect(stored?.message.causationId).toBe(q.messageId);
  });

  it("AC-2: message lifecycle events expose the full causation chain for a question", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    const askerWsHandle = await b.workspaces.allocate({ projectId: b.projectId, agentId: b.askerId, taskId: parseTaskId("t1"), mode: "shared-readonly", repoRoot: "/repo", baseRef: "feat/asker" });
    const askerWs = askerWsHandle.workspaceId;
    await registerAgent(b, b.askerId, "asker", b.conn, askerWs);
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

    const q = question(b, b.askerId, b.responderId, "corr-q");
    await b.client.send(q, principal(b, b.askerId, b.conn));

    const accepted = messageEvents(b).find(
      (e) => e.type === EventType.MessageAccepted && e.payload.messageId === q.messageId,
    );
    expect(accepted).toBeDefined();
    expect(accepted?.payload.correlationId).toBe("corr-q");
    // A root question has no causative message.
    expect(accepted?.payload.causationId ?? null).toBeNull();
    expect(accepted?.payload.senderAgentId).toBe(b.askerId);
    expect(accepted?.payload.recipientAgentId).toBe(b.responderId);
    expect(accepted?.payload.messageType).toBe("question");
    expect(accepted?.payload.expectsReply).toBe(true);
    // Enriched from the originating agent's session, never the message body.
    expect(typeof accepted?.payload.worktree).toBe("string");
    expect(accepted?.payload.branch).toBe("feat/asker");
  });

  it("AC-2: reply + follow-up events trace the causation chain back through the question", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    const askerWsHandle = await b.workspaces.allocate({ projectId: b.projectId, agentId: b.askerId, taskId: parseTaskId("t1"), mode: "shared-readonly", repoRoot: "/repo", baseRef: "feat/asker" });
    const askerWs = askerWsHandle.workspaceId;
    const responderWsHandle = await b.workspaces.allocate({ projectId: b.projectId, agentId: b.responderId, taskId: parseTaskId("t2"), mode: "shared-readonly", repoRoot: "/repo", baseRef: "feat/responder" });
    const responderWs = responderWsHandle.workspaceId;
    await registerAgent(b, b.askerId, "asker", b.conn, askerWs);
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), responderWs);

    // 1) asker -> responder (question)
    const q = question(b, b.askerId, b.responderId, "corr-chain");
    await b.client.send(q, principal(b, b.askerId, b.conn));

    // 2) responder -> asker (reply, causationId = question)
    const r = reply(b, b.responderId, b.askerId, q.messageId, "corr-chain");
    await b.client.send(r, principal(b, b.responderId, parseConnectionId("conn-2")));

    // 3) asker -> responder (follow-up question, shares correlationId, new causation = reply)
    const followUp = question(b, b.askerId, b.responderId, "corr-chain");
    followUp.causationId = r.messageId;
    await b.client.send(followUp, principal(b, b.askerId, b.conn));

    const replyEvent = messageEvents(b).find(
      (e) => e.type === EventType.MessageAccepted && e.payload.messageId === r.messageId,
    );
    const followUpEvent = messageEvents(b).find(
      (e) => e.type === EventType.MessageAccepted && e.payload.messageId === followUp.messageId,
    );

    expect(replyEvent).toBeDefined();
    expect(replyEvent?.payload.messageType).toBe("reply");
    expect(replyEvent?.payload.correlationId).toBe("corr-chain");
    expect(replyEvent?.payload.causationId).toBe(q.messageId);

    expect(followUpEvent).toBeDefined();
    expect(followUpEvent?.payload.messageType).toBe("question");
    expect(followUpEvent?.payload.correlationId).toBe("corr-chain");
    // The follow-up is caused by the reply, which is caused by the question:
    // the full chain is reconstructable from causationId alone.
    expect(followUpEvent?.payload.causationId).toBe(r.messageId);

    // Reconstruct the chain from the events: followUp -> reply -> question.
    const byMessageId = new Map(
      messageEvents(b).map((e) => [e.payload.messageId as string, e.payload as unknown as MessageLifecyclePayload]),
    );
    const chain: string[] = [];
    let cursor: string | null | undefined = (followUpEvent?.payload as unknown as MessageLifecyclePayload).causationId ?? null;
    while (cursor) {
      chain.push(cursor);
      const node = byMessageId.get(cursor);
      cursor = node?.causationId ?? null;
    }
    expect(chain).toEqual([r.messageId, q.messageId]);
  });

  it("AC-2: a message acknowledgment event carries the causation chain", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

    const q = question(b, b.askerId, b.responderId, "corr-ack");
    await b.client.send(q, principal(b, b.askerId, b.conn));

    await b.client.acknowledge(q.messageId);

    const acked = messageEvents(b).find(
      (e) => e.type === EventType.MessageAcknowledged && e.payload.messageId === q.messageId,
    );
    expect(acked).toBeDefined();
    expect(acked?.payload.correlationId).toBe("corr-ack");
    expect(acked?.payload.causationId ?? null).toBeNull();
    expect(acked?.payload.senderAgentId).toBe(b.askerId);
    expect(acked?.payload.recipientAgentId).toBe(b.responderId);
    expect(acked?.payload.messageType).toBe("question");
  });

  it("AC-2: events stay backward-compatible — messageId is always present even without a workspace manager", async () => {
    // A broker constructed without a workspace manager must still emit the new
    // structured payload (with null worktree/branch) and keep messageId.
    const clock = new FakeClock();
    const ids = new DeterministicIdGenerator();
    const audit = new RecordingAuditLogger();
    const registry = new InMemoryAgentRegistry(clock);
    const messages = new InMemoryMessageRepository();
    const broker = new InMemoryMessageBroker(messages, registry, clock, ids, audit);
    const from = parseAgentId("p:asker:a1");
    const to = parseAgentId("p:resp:a2");
    await registry.register({
      agentId: to,
      projectId: parseProjectId("p"),
      persona: parsePersonaId("responder"),
      role: "specialist",
      status: "ready",
      connectionId: null,
      sessionId: null,
      surfaceId: null,
      workspaceId: null,
      activeTaskId: null,
      activeRunId: null,
      persistent: false,
      reconnectCredential: null,
      supersededConnectionIds: [],
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });
    const msg: AgentMessage = {
      schemaVersion: 1,
      messageId: parseMessageId("m-x"),
      idempotencyKey: "idem-x",
      correlationId: "cx",
      projectId: parseProjectId("p"),
      from,
      to,
      type: "task",
      requestedDelivery: "nextTurn",
      urgency: "normal",
      expectsReply: false,
      body: { text: "hi" },
      createdAt: clock.now(),
    };
    await broker.send(msg);
    const evt = audit.recorded().find((e) => e.type === EventType.MessageAccepted) as
      | { type: string; payload: MessageLifecyclePayload }
      | undefined;
    expect(evt?.payload.messageId).toBe("m-x");
    expect(evt?.payload.correlationId).toBe("cx");
    // No workspace manager -> worktree/branch resolve to null (no crash).
    expect(evt?.payload.worktree ?? null).toBeNull();
    expect(evt?.payload.branch ?? null).toBeNull();
  });
});
