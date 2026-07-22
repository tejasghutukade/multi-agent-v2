import { describe, expect, it } from "vitest";

/**
 * M6-1 (WB-0030): direct questions and replies between specialists.
 *
 * A specialist asks another specialist a direct `question` (expectsReply: true).
 * The recipient constructs a `reply` whose `causationId` points at the question
 * and whose `to` is the original asking specialist (the question's `from`). The
 * broker validates the reply against the originating question and routes it back
 * to the asking specialist via `senderAgentId`. Forged or mismatched reply
 * destinations are rejected with a stable reason code.
 *
 * The reply is explicitly constructed by the caller (to = original sender); the
 * broker only VALIDATES it. It does not derive routing from a global pending
 * map. Messaging never grants implicit privilege — the M6-0 policy still gates
 * every send, so a reply cannot bypass spawn/workspace/tool policy.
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
  parseWorkspaceId,
} from "@contracts/ids";
import type { AgentId, ConnectionId, MessageId, ProjectId, SessionId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { PersonaDefinition } from "@contracts/persona";

interface Built {
  clock: FakeClock;
  ids: DeterministicIdGenerator;
  audit: RecordingAuditLogger;
  registry: InMemoryAgentRegistry;
  personas: InMemoryPersonaStore;
  projects: InMemoryProjectRepository;
  messages: InMemoryMessageRepository;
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

async function build(opts: { allowSpecialistMessaging?: boolean } = {}): Promise<Built> {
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
  const projectId = parseProjectId("p");
  const projects = new InMemoryProjectRepository([
    {
      projectId,
      repoRoot: "/repo",
      ...(opts.allowSpecialistMessaging !== undefined
        ? { allowSpecialistMessaging: opts.allowSpecialistMessaging }
        : {}),
    },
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

  return { clock, ids, audit, registry, personas, projects, messages, client, projectId, askerId, responderId, conn, sessionId };
}

function registerAgent(b: Built, agentId: AgentId, personaId: string, conn: ConnectionId): Promise<void> {
  return b.registry.register({
    agentId,
    projectId: b.projectId,
    persona: parsePersonaId(personaId),
    role: "specialist",
    status: "ready",
    connectionId: conn,
    sessionId: b.sessionId,
    surfaceId: parseSurfaceId("surf-1"),
    workspaceId: parseWorkspaceId("ws-1"),
    activeTaskId: null,
    activeRunId: null,
    persistent: false,
    reconnectCredential: null,
    supersededConnectionIds: [],
    createdAt: b.clock.now(),
    updatedAt: b.clock.now(),
  });
}

function question(b: Built, from: AgentId, to: AgentId, expectsReply = true): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(b.ids.generate("msg")),
    idempotencyKey: b.ids.generate("idem"),
    correlationId: "c1",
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

function reply(b: Built, from: AgentId, to: AgentId, causationId: MessageId, expectsReply = false): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(b.ids.generate("msg")),
    idempotencyKey: b.ids.generate("idem"),
    correlationId: "c1",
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

describe("M6-1 direct question and reply (WB-0030)", () => {
  it("delivers a specialist question to the recipient and records the asker as senderAgentId", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    await registerAgent(b, b.askerId, "asker", b.conn);
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"));

    const q = question(b, b.askerId, b.responderId);
    const receipt = await b.client.send(q, principal(b, b.askerId, b.conn));
    expect(receipt.status).toBe("delivered");

    const stored = await b.messages.findById(q.messageId);
    expect(stored).not.toBeNull();
    // The asking specialist is recorded so the reply can route back to them.
    expect(stored?.message.senderAgentId).toBe(b.askerId);
  });

  it("routes the reply back to the asking specialist via senderAgentId", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    await registerAgent(b, b.askerId, "asker", b.conn);
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"));

    const q = question(b, b.askerId, b.responderId);
    await b.client.send(q, principal(b, b.askerId, b.conn));

    // Responder constructs a reply to the asking specialist (q.from).
    const r = reply(b, b.responderId, b.askerId, q.messageId);
    const receipt = await b.client.send(r, principal(b, b.responderId, parseConnectionId("conn-2")));
    expect(receipt.status).toBe("delivered");

    const stored = await b.messages.findById(r.messageId);
    expect(stored).not.toBeNull();
    // Reply routes back to the asking specialist; senderAgentId = original asker.
    expect(stored?.message.to).toBe(b.askerId);
    expect(stored?.message.senderAgentId).toBe(b.askerId);
  });

  it("rejects a reply whose destination does not match the asking specialist (forged reply)", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    const third = parseAgentId(`${b.projectId}:other:a3`);
    await registerAgent(b, b.askerId, "asker", b.conn);
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"));
    await registerAgent(b, third, "asker", parseConnectionId("conn-3"));

    const q = question(b, b.askerId, b.responderId);
    await b.client.send(q, principal(b, b.askerId, b.conn));

    // Responder tries to forge a reply addressed to a third party instead of
    // the asking specialist — the broker must reject this.
    const forged = reply(b, b.responderId, third, q.messageId);
    const receipt = await b.client.send(forged, principal(b, b.responderId, parseConnectionId("conn-2")));
    expect(receipt.status).toBe("rejected");
    expect(receipt.reason).toBe("REPLY_DESTINATION_MISMATCH");

    const rejected = b.audit
      .recorded()
      .find((e) => e.type === "message.rejected" && e.payload.reason === "REPLY_DESTINATION_MISMATCH");
    expect(rejected).toBeDefined();
    expect(rejected?.payload.policy).toBe("question-reply-routing");
  });

  it("rejects a reply that does not reference an originating question", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    await registerAgent(b, b.askerId, "asker", b.conn);
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"));

    const orphan = reply(b, b.responderId, b.askerId, parseMessageId("does-not-exist"));
    const receipt = await b.client.send(orphan, principal(b, b.responderId, parseConnectionId("conn-2")));
    expect(receipt.status).toBe("rejected");
    expect(receipt.reason).toBe("REPLY_TO_NON_QUESTION");
  });

  it("rejects a reply to a question that did not expect a reply (preserve expectsReply)", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    await registerAgent(b, b.askerId, "asker", b.conn);
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"));

    const q = question(b, b.askerId, b.responderId, false); // expectsReply: false
    await b.client.send(q, principal(b, b.askerId, b.conn));

    const r = reply(b, b.responderId, b.askerId, q.messageId);
    const receipt = await b.client.send(r, principal(b, b.responderId, parseConnectionId("conn-2")));
    expect(receipt.status).toBe("rejected");
    expect(receipt.reason).toBe("REPLY_TO_NON_REPLYING_QUESTION");
  });

  it("supports agents_list discovery so a specialist can find who to ask", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    await registerAgent(b, b.askerId, "asker", b.conn);
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"));

    const agents = await b.client.listAgents({ projectId: b.projectId });
    const ids = agents.map((a) => a.agentId).sort();
    expect(ids).toEqual([b.askerId, b.responderId].sort());

    // The discovered responder can be messaged directly.
    const q = question(b, b.askerId, b.responderId);
    const receipt = await b.client.send(q, principal(b, b.askerId, b.conn));
    expect(receipt.status).toBe("delivered");
  });

  it("cannot bypass the M6-0 messaging policy: a reply is still gated by spawn/workspace/tool policy", async () => {
    // The M6-0 project flag disables specialist messaging entirely. Even a
    // well-formed reply (correct causation + destination) must be rejected,
    // proving messaging never grants implicit privilege.
    const b = await build({ allowSpecialistMessaging: false });
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    await registerAgent(b, b.askerId, "asker", b.conn);
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"));

    const q = question(b, b.askerId, b.responderId);
    const qReceipt = await b.client.send(q, principal(b, b.askerId, b.conn));
    expect(qReceipt.status).toBe("rejected");
    expect(qReceipt.reason).toBe("PROJECT_POLICY_DENIED");

    const r = reply(b, b.responderId, b.askerId, q.messageId);
    const rReceipt = await b.client.send(r, principal(b, b.responderId, parseConnectionId("conn-2")));
    expect(rReceipt.status).toBe("rejected");
    expect(rReceipt.reason).toBe("PROJECT_POLICY_DENIED");
  });

  it("rejects a reply sent by a non-live (terminated) agent even with valid routing", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("asker"));
    b.personas.seed(specialistPersona("responder"));
    await registerAgent(b, b.askerId, "asker", b.conn);
    await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"));
    // Terminate the responder before it replies.
    await b.registry.updateStatus(b.responderId, "terminated");

    const q = question(b, b.askerId, b.responderId);
    await b.client.send(q, principal(b, b.askerId, b.conn));

    const r = reply(b, b.responderId, b.askerId, q.messageId);
    await expect(b.client.send(r, principal(b, b.responderId, parseConnectionId("conn-2")))).rejects.toThrow();
  });
});
