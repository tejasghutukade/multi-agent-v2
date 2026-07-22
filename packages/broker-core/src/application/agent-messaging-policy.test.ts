import { describe, expect, it } from "vitest";

/**
 * M6-0 (§14.3) specialist-to-specialist messaging authorization.
 *
 * Verifies the broker-authoritative {@link BrokerAgentMessagingPolicy} and its
 * delegation from {@link Broker.send} for agent principals:
 *   - allowed same-project path (all conditions pass);
 *   - cross-project rejected (CROSS_PROJECT);
 *   - sender persona denied (SENDER_PERSONA_DENIED, canMessageAgents false);
 *   - recipient-role denied (RECIPIENT_ROLE_DENIED);
 *   - project-policy denied (PROJECT_POLICY_DENIED, allowSpecialistMessaging false);
 *   - privileged control message denied (PRIVILEGED_MESSAGE_DENIED);
 *   - deny-wins (any single failing condition denies);
 *   - authorization is evaluated against the authenticated principal, not the
 *     message `from` field (PRINCIPAL_MISMATCH is still enforced upstream);
 *   - the rejected receipt carries a stable, machine-readable reason code.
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
import { BrokerAgentMessagingPolicy } from "./agent-messaging-policy";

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
import type { AgentId, ConnectionId, ProjectId, SessionId } from "@contracts/ids";
import type { AgentMessage, MessageType } from "@contracts/messages";
import type { PersonaDefinition } from "@contracts/persona";
import type { MessagingAuthorizationRequest } from "@contracts/ports/messaging-policy";

interface Built {
  clock: FakeClock;
  ids: DeterministicIdGenerator;
  audit: RecordingAuditLogger;
  registry: InMemoryAgentRegistry;
  personas: InMemoryPersonaStore;
  projects: InMemoryProjectRepository;
  client: Broker;
  projectId: ProjectId;
  senderId: AgentId;
  recipientId: AgentId;
  conn: ConnectionId;
  sessionId: SessionId;
}

function specialistPersona(
  id: string,
  overrides: Partial<PersonaDefinition> = {},
): PersonaDefinition {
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

  const senderId = parseAgentId(`${projectId}:sender:a1`);
  const recipientId = parseAgentId(`${projectId}:recipient:a2`);
  const conn = parseConnectionId("conn-1");
  const sessionId = parseSessionId("sess-1");

  return { clock, ids, audit, registry, personas, projects, client, projectId, senderId, recipientId, conn, sessionId };
}

function registerAgent(
  b: Built,
  agentId: AgentId,
  personaId: string,
  conn: ConnectionId,
  sessionId: SessionId,
): Promise<void> {
  return b.registry.register({
    agentId,
    projectId: b.projectId,
    persona: parsePersonaId(personaId),
    role: "specialist",
    status: "ready",
    connectionId: conn,
    sessionId,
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

function message(b: Built, from: AgentId, to: AgentId, type: MessageType = "question"): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(b.ids.generate("msg")),
    idempotencyKey: b.ids.generate("idem"),
    correlationId: "c1",
    projectId: b.projectId,
    from,
    to,
    type,
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text: "hi" },
    createdAt: b.clock.now(),
  };
}

/** Build a {@link MessagingAuthorizationRequest} directly against the policy. */
function request(b: Built, overrides: Partial<MessagingAuthorizationRequest> = {}): MessagingAuthorizationRequest {
  return {
    sender: {
      agentId: b.senderId,
      projectId: b.projectId,
      personaId: parsePersonaId("sender"),
      persona: { id: parsePersonaId("sender"), role: "specialist", communication: { canSpawn: false, canMessageAgents: true, canMessageOrchestrator: true, canMessageHuman: true } },
      role: "specialist",
    },
    recipient: {
      agentId: b.recipientId,
      projectId: b.projectId,
      persona: { id: parsePersonaId("recipient"), role: "specialist", communication: { canSpawn: false, canMessageAgents: true, canMessageOrchestrator: true, canMessageHuman: true } },
      role: "specialist",
    },
    messageType: "question",
    projectAllowsSpecialistMessaging: true,
    ...overrides,
  };
}

describe("BrokerAgentMessagingPolicy (§14.3 unit)", () => {
  const policy = new BrokerAgentMessagingPolicy();

  it("allows a same-project specialist-to-specialist message when all conditions pass", async () => {
    const b = await build();
    const decision = await policy.authorize(request(b));
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBeUndefined();
  });

  it("rejects cross-project messages with CROSS_PROJECT", async () => {
    const b = await build();
    const decision = await policy.authorize(
      request(b, { recipient: { ...request(b).recipient, projectId: parseProjectId("other") } }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe("CROSS_PROJECT");
  });

  it("rejects when the sender persona cannot message agents (SENDER_PERSONA_DENIED)", async () => {
    const b = await build();
    const decision = await policy.authorize(
      request(b, {
        sender: {
          ...request(b).sender,
          persona: { id: parsePersonaId("sender"), role: "specialist", communication: { canSpawn: false, canMessageAgents: false, canMessageOrchestrator: true, canMessageHuman: true } },
        },
      }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe("SENDER_PERSONA_DENIED");
  });

  it("rejects when the recipient role is not in allowedRecipientRoles (RECIPIENT_ROLE_DENIED)", async () => {
    const b = await build();
    const decision = await policy.authorize(
      request(b, {
        sender: {
          ...request(b).sender,
          persona: {
            id: parsePersonaId("sender"),
            role: "specialist",
            communication: { canSpawn: false, canMessageAgents: true, canMessageOrchestrator: true, canMessageHuman: true, allowedRecipientRoles: ["orchestrator"] },
          },
        },
      }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe("RECIPIENT_ROLE_DENIED");
  });

  it("allows when the recipient role is in allowedRecipientRoles", async () => {
    const b = await build();
    const decision = await policy.authorize(
      request(b, {
        sender: {
          ...request(b).sender,
          persona: {
            id: parsePersonaId("sender"),
            role: "specialist",
            communication: { canSpawn: false, canMessageAgents: true, canMessageOrchestrator: true, canMessageHuman: true, allowedRecipientRoles: ["specialist"] },
          },
        },
      }),
    );
    expect(decision.allowed).toBe(true);
  });

  it("rejects when the project policy disables specialist messaging (PROJECT_POLICY_DENIED)", async () => {
    const b = await build();
    const decision = await policy.authorize(request(b, { projectAllowsSpecialistMessaging: false }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe("PROJECT_POLICY_DENIED");
  });

  it("rejects privileged control messages with PRIVILEGED_MESSAGE_DENIED", async () => {
    const b = await build();
    const decision = await policy.authorize(request(b, { messageType: "control" }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe("PRIVILEGED_MESSAGE_DENIED");
  });

  it("deny-wins: a cross-project message is denied even if project policy would otherwise allow", async () => {
    const b = await build();
    const decision = await policy.authorize(
      request(b, {
        recipient: { ...request(b).recipient, projectId: parseProjectId("other") },
        projectAllowsSpecialistMessaging: true,
      }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe("CROSS_PROJECT");
  });
});

describe("Broker.send specialist-to-specialist authorization (M6-0)", () => {
  it("delivers a same-project specialist-to-specialist message when allowed", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("sender"));
    b.personas.seed(specialistPersona("recipient"));
    await registerAgent(b, b.senderId, "sender", b.conn, b.sessionId);
    await registerAgent(b, b.recipientId, "recipient", parseConnectionId("conn-2"), b.sessionId);

    const receipt = await b.client.send(message(b, b.senderId, b.recipientId), {
      kind: "agent",
      agentId: b.senderId,
      projectId: b.projectId,
      connectionId: b.conn,
    });
    expect(receipt.status).toBe("delivered");
  });

  it("returns a structured rejected receipt with CROSS_PROJECT when recipients differ by project", async () => {
    const b = await build();
    const other = parseProjectId("other");
    const otherRecipient = parseAgentId(`${other}:recipient:z`);
    b.personas.seed(specialistPersona("sender"));
    b.personas.seed(specialistPersona("recipient"));
    await registerAgent(b, b.senderId, "sender", b.conn, b.sessionId);
    // Recipient registered under a different project.
    await b.registry.register({
      agentId: otherRecipient,
      projectId: other,
      persona: parsePersonaId("recipient"),
      role: "specialist",
      status: "ready",
      connectionId: parseConnectionId("conn-3"),
      sessionId: b.sessionId,
      surfaceId: parseSurfaceId("surf-2"),
      workspaceId: parseWorkspaceId("ws-2"),
      activeTaskId: null,
      activeRunId: null,
      persistent: false,
      reconnectCredential: null,
      supersededConnectionIds: [],
      createdAt: b.clock.now(),
      updatedAt: b.clock.now(),
    });

    const receipt = await b.client.send(message(b, b.senderId, otherRecipient), {
      kind: "agent",
      agentId: b.senderId,
      projectId: b.projectId,
      connectionId: b.conn,
    });
    expect(receipt.status).toBe("rejected");
    expect(receipt.reason).toBe("CROSS_PROJECT");
  });

  it("returns SENDER_PERSONA_DENIED when the sender persona cannot message agents", async () => {
    const b = await build();
    b.personas.seed(
      specialistPersona("sender", {
        communication: { canSpawn: false, canMessageAgents: false, canMessageOrchestrator: true, canMessageHuman: true },
      }),
    );
    b.personas.seed(specialistPersona("recipient"));
    await registerAgent(b, b.senderId, "sender", b.conn, b.sessionId);
    await registerAgent(b, b.recipientId, "recipient", parseConnectionId("conn-2"), b.sessionId);

    const receipt = await b.client.send(message(b, b.senderId, b.recipientId), {
      kind: "agent",
      agentId: b.senderId,
      projectId: b.projectId,
      connectionId: b.conn,
    });
    expect(receipt.status).toBe("rejected");
    expect(receipt.reason).toBe("SENDER_PERSONA_DENIED");
  });

  it("returns RECIPIENT_ROLE_DENIED when the recipient role is not allowed", async () => {
    const b = await build();
    b.personas.seed(
      specialistPersona("sender", {
        communication: { canSpawn: false, canMessageAgents: true, canMessageOrchestrator: true, canMessageHuman: true, allowedRecipientRoles: ["orchestrator"] },
      }),
    );
    b.personas.seed(specialistPersona("recipient"));
    await registerAgent(b, b.senderId, "sender", b.conn, b.sessionId);
    await registerAgent(b, b.recipientId, "recipient", parseConnectionId("conn-2"), b.sessionId);

    const receipt = await b.client.send(message(b, b.senderId, b.recipientId), {
      kind: "agent",
      agentId: b.senderId,
      projectId: b.projectId,
      connectionId: b.conn,
    });
    expect(receipt.status).toBe("rejected");
    expect(receipt.reason).toBe("RECIPIENT_ROLE_DENIED");
  });

  it("returns PROJECT_POLICY_DENIED when the project disables specialist messaging", async () => {
    const b = await build({ allowSpecialistMessaging: false });
    b.personas.seed(specialistPersona("sender"));
    b.personas.seed(specialistPersona("recipient"));
    await registerAgent(b, b.senderId, "sender", b.conn, b.sessionId);
    await registerAgent(b, b.recipientId, "recipient", parseConnectionId("conn-2"), b.sessionId);

    const receipt = await b.client.send(message(b, b.senderId, b.recipientId), {
      kind: "agent",
      agentId: b.senderId,
      projectId: b.projectId,
      connectionId: b.conn,
    });
    expect(receipt.status).toBe("rejected");
    expect(receipt.reason).toBe("PROJECT_POLICY_DENIED");
  });

  it("returns PRIVILEGED_MESSAGE_DENIED for control-type messages", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("sender"));
    b.personas.seed(specialistPersona("recipient"));
    await registerAgent(b, b.senderId, "sender", b.conn, b.sessionId);
    await registerAgent(b, b.recipientId, "recipient", parseConnectionId("conn-2"), b.sessionId);

    const receipt = await b.client.send(message(b, b.senderId, b.recipientId, "control"), {
      kind: "agent",
      agentId: b.senderId,
      projectId: b.projectId,
      connectionId: b.conn,
    });
    expect(receipt.status).toBe("rejected");
    expect(receipt.reason).toBe("PRIVILEGED_MESSAGE_DENIED");
  });

  it("authorizes against the authenticated principal, not the message from field (principal mismatch still enforced)", async () => {
    const b = await build();
    b.personas.seed(specialistPersona("sender"));
    b.personas.seed(specialistPersona("recipient"));
    await registerAgent(b, b.senderId, "sender", b.conn, b.sessionId);
    await registerAgent(b, b.recipientId, "recipient", parseConnectionId("conn-2"), b.sessionId);

    // The principal is `senderId`, but the message claims to be from a different agent.
    // This is rejected by the upstream principal-identity check (PRINCIPAL_MISMATCH),
    // proving authorization uses the authenticated principal, not the message `from`.
    await expect(
      b.client.send(message(b, parseAgentId(`${b.projectId}:imposter:x`), b.recipientId), {
        kind: "agent",
        agentId: b.senderId,
        projectId: b.projectId,
        connectionId: b.conn,
      }),
    ).rejects.toThrow();
  });

  it("emits a message.rejected audit event carrying the stable reason code", async () => {
    const b = await build({ allowSpecialistMessaging: false });
    b.personas.seed(specialistPersona("sender"));
    b.personas.seed(specialistPersona("recipient"));
    await registerAgent(b, b.senderId, "sender", b.conn, b.sessionId);
    await registerAgent(b, b.recipientId, "recipient", parseConnectionId("conn-2"), b.sessionId);

    await b.client.send(message(b, b.senderId, b.recipientId), {
      kind: "agent",
      agentId: b.senderId,
      projectId: b.projectId,
      connectionId: b.conn,
    });

    const rejected = b.audit
      .recorded()
      .find((e) => e.type === "message.rejected" && e.payload.reason === "PROJECT_POLICY_DENIED");
    expect(rejected).toBeDefined();
    expect(rejected?.payload.policy).toBe("specialist-messaging");
  });
});
