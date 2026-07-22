import { describe, expect, it } from "vitest";

/**
 * M6-4 (WB-0034): specialist-collaboration acceptance tests.
 *
 * Final acceptance gate for M6 specialist collaboration — broker messaging
 * behaviour ONLY. This is the in-broker acceptance harness proving the full
 * §11.4 specialist-to-specialist contract end-to-end using the SAME fakes and
 * registered doubles as M5/M6 (no real Pi, no cmux, no native runtime). It does
 * NOT prove real Pi execution, native cmux execution, structured runtime
 * results, or external runtime readiness — those belong to M6R.
 *
 * Every scenario re-uses the M2–M5 e2e + in-memory fakes via the real `Broker`,
 * and exercises each M6 build item:
 *   - WB-0031 (M6-0) policy allow/deny, with stable reason codes
 *   - WB-0030 (M6-1) direct question -> reply routing
 *   - WB-0032 (M6-2) correlation/causation chain tracking
 *   - WB-0033 (M6-3) control-plane privilege-escalation blocking
 *
 * The external `pi-workboard` consumer (which integrates via `BrokerClient`) is
 * out of scope here: this ticket proves only the broker-side collaboration
 * contract.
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
import { BrokerControlPlanePolicy } from "./control-plane-policy";
import { Broker } from "./broker";
import { ControlPlaneViolationError } from "@contracts/errors";
import type { OrchestratorAuth } from "@contracts/leases";

import {
  orchestratorAgentId,
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  parseWorkspaceId,
} from "@contracts/ids";
import type { AgentId, ConnectionId, ProjectId, SessionId, WorkspaceId } from "@contracts/ids";
import type { AgentMessage, MessageType } from "@contracts/messages";
import type { PersonaDefinition } from "@contracts/persona";
import { EventType } from "@contracts/events";
import type { MessageLifecyclePayload } from "@contracts/events";

const INSTANCE = parseInstanceId("inst-a");

interface Built {
  clock: FakeClock;
  ids: DeterministicIdGenerator;
  audit: RecordingAuditLogger;
  registry: InMemoryAgentRegistry;
  personas: InMemoryPersonaStore;
  projects: InMemoryProjectRepository;
  messages: InMemoryMessageRepository;
  workspaces: InMemoryWorkspaceManager;
  lease: OrchestratorLeaseService;
  client: Broker;
  projectId: ProjectId;
  askerId: AgentId;
  responderId: AgentId;
  orchId: AgentId;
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
  const workspaces = new InMemoryWorkspaceManager(ids, new FakeGitBackend());
  // Workspace manager wired so message events are enriched with worktree/branch.
  const broker = new InMemoryMessageBroker(messages, registry, clock, ids, audit, workspaces);
  const runtime = new FakePiRuntimeAdapter(ids);
  const surfaces = new FakeSurfaceManager(ids);
  const personas = new InMemoryPersonaStore();
  const spawnRequests = new InMemorySpawnRequestRepository();
  const projectId = parseProjectId("p");
  const projects = new InMemoryProjectRepository([
    {
      projectId,
      repoRoot: "/repo",
      baseBranch: "main",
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
    // Control-plane boundary is injected into the acceptance harness so the
    // privilege-escalation scenario exercises the real, composed broker.
    controlPlanePolicy: new BrokerControlPlanePolicy(),
  });

  const askerId = parseAgentId(`${projectId}:asker:a1`);
  const responderId = parseAgentId(`${projectId}:responder:a2`);
  const orchId = orchestratorAgentId(projectId);
  const conn = parseConnectionId("conn-1");
  const sessionId = parseSessionId("sess-1");

  return { clock, ids, audit, registry, personas, projects, messages, workspaces, lease, client, projectId, askerId, responderId, orchId, conn, sessionId };
}

function registerAgent(b: Built, agentId: AgentId, personaId: string, conn: ConnectionId, workspaceId: WorkspaceId, projectId: ProjectId = b.projectId): Promise<void> {
  return b.registry.register({
    agentId,
    projectId,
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

function message(b: Built, from: AgentId, to: AgentId, type: MessageType, opts: Partial<AgentMessage> = {}): AgentMessage {
  const base: AgentMessage = {
    schemaVersion: 1,
    messageId: parseMessageId(b.ids.generate("msg")),
    idempotencyKey: b.ids.generate("idem"),
    correlationId: opts.correlationId ?? "c1",
    projectId: b.projectId,
    from,
    to,
    type,
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: opts.expectsReply ?? false,
    body: opts.body ?? { text: `${type} message` },
    createdAt: b.clock.now(),
  };
  // exactOptionalPropertyTypes: only set causationId when actually provided.
  if (opts.causationId !== undefined) {
    base.causationId = opts.causationId;
  }
  return base;
}

const agentPrincipal = (b: Built, agentId: AgentId, conn: ConnectionId) =>
  ({ kind: "agent" as const, agentId, projectId: b.projectId, connectionId: conn });

function messageEvents(b: Built) {
  return b.audit.recorded().filter((e) =>
    e.type === EventType.MessageAccepted ||
    e.type === EventType.MessageDelivered ||
    e.type === EventType.MessageAcknowledged,
  );
}

/** Acquire the lease and authenticate the orchestrator so it is a registered orchestrator-role agent. */
async function bootstrapOrchestrator(b: Built): Promise<OrchestratorAuth> {
  const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, INSTANCE);
  const auth: OrchestratorAuth = {
    projectId: b.projectId,
    holderAgentId: b.orchId,
    holderInstanceId: INSTANCE,
    fencingToken: held.fencingToken,
  };
  await b.client.authenticate({
    projectId: b.projectId,
    holderAgentId: b.orchId,
    holderInstanceId: INSTANCE,
    fencingToken: held.fencingToken,
  });
  return auth;
}

describe("M6-4 specialist collaboration acceptance (WB-0034)", () => {
  // ---------------------------------------------------------------------------
  // WB-0031 (M6-0): policy allow / deny
  // ---------------------------------------------------------------------------

  describe("WB-0031 policy allow/deny", () => {
    it("allows a same-project specialist-to-specialist question when policy permits", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const q = message(b, b.askerId, b.responderId, "question", { expectsReply: true, correlationId: "corr-policy" });
      const receipt = await b.client.send(q, agentPrincipal(b, b.askerId, b.conn));
      expect(receipt.status).toBe("delivered");
    });

    it("denies messaging when the project policy disables specialist messaging (PROJECT_POLICY_DENIED)", async () => {
      const b = await build({ allowSpecialistMessaging: false });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const q = message(b, b.askerId, b.responderId, "question", { expectsReply: true });
      const receipt = await b.client.send(q, agentPrincipal(b, b.askerId, b.conn));
      expect(receipt.status).toBe("rejected");
      expect(receipt.reason).toBe("PROJECT_POLICY_DENIED");
    });

    it("denies a recipient whose persona role is not in the sender's allowedRecipientRoles (RECIPIENT_ROLE_DENIED)", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      // Asker persona restricts messaging to the orchestrator role only.
      b.personas.seed(specialistPersona("asker", { communication: { canSpawn: false, canMessageAgents: true, canMessageOrchestrator: true, canMessageHuman: true, allowedRecipientRoles: ["orchestrator"] } }));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const q = message(b, b.askerId, b.responderId, "question", { expectsReply: true });
      const receipt = await b.client.send(q, agentPrincipal(b, b.askerId, b.conn));
      expect(receipt.status).toBe("rejected");
      expect(receipt.reason).toBe("RECIPIENT_ROLE_DENIED");
    });

    it("denies a sender whose persona cannot message agents (SENDER_PERSONA_DENIED)", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker", { communication: { canSpawn: false, canMessageAgents: false, canMessageOrchestrator: true, canMessageHuman: true } }));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const q = message(b, b.askerId, b.responderId, "question", { expectsReply: true });
      const receipt = await b.client.send(q, agentPrincipal(b, b.askerId, b.conn));
      expect(receipt.status).toBe("rejected");
      expect(receipt.reason).toBe("SENDER_PERSONA_DENIED");
    });

    it("denies a cross-project message (CROSS_PROJECT)", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      const otherProject = parseProjectId("other");
      const crossAgent = parseAgentId(`${otherProject}:responder:a2`);
      await registerAgent(b, crossAgent, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"), otherProject);

      const q = message(b, b.askerId, crossAgent, "question", { expectsReply: true });
      const receipt = await b.client.send(q, agentPrincipal(b, b.askerId, b.conn));
      expect(receipt.status).toBe("rejected");
      expect(receipt.reason).toBe("CROSS_PROJECT");
    });

    it("denies a privileged control-type message from a specialist (PRIVILEGED_MESSAGE_DENIED)", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const ctrl = message(b, b.askerId, b.responderId, "control");
      const receipt = await b.client.send(ctrl, agentPrincipal(b, b.askerId, b.conn));
      expect(receipt.status).toBe("rejected");
      expect(receipt.reason).toBe("PRIVILEGED_MESSAGE_DENIED");

      const rejected = b.audit
        .recorded()
        .find((e) => e.type === "message.rejected" && e.payload.reason === "PRIVILEGED_MESSAGE_DENIED");
      expect(rejected).toBeDefined();
    });

    it("emits a structured message.rejected audit event carrying the stable reason code", async () => {
      const b = await build({ allowSpecialistMessaging: false });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const q = message(b, b.askerId, b.responderId, "question", { expectsReply: true });
      const receipt = await b.client.send(q, agentPrincipal(b, b.askerId, b.conn));
      expect(receipt.status).toBe("rejected");
      expect(receipt.reason).toBe("PROJECT_POLICY_DENIED");

      const auditEntries = b.audit
        .recorded()
        .filter((e) => e.type === "message.rejected" && e.payload.reason === "PROJECT_POLICY_DENIED");
      expect(auditEntries).toHaveLength(1);
      const only = auditEntries[0]!;
      expect(only.payload.policy).toBe("specialist-messaging");
      expect(only.payload.to).toBe(b.responderId);
    });
  });

  // ---------------------------------------------------------------------------
  // WB-0030 (M6-1): direct question -> reply routing
  // ---------------------------------------------------------------------------

  describe("WB-0030 question -> reply routing", () => {
    it("delivers a question and routes the caller-constructed reply back to the asking specialist", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const q = message(b, b.askerId, b.responderId, "question", { expectsReply: true, correlationId: "corr-routing" });
      const qReceipt = await b.client.send(q, agentPrincipal(b, b.askerId, b.conn));
      expect(qReceipt.status).toBe("delivered");

      // Responder explicitly constructs the reply (to = original asker).
      const r = message(b, b.responderId, b.askerId, "reply", { causationId: q.messageId, correlationId: "corr-routing" });
      const rReceipt = await b.client.send(r, agentPrincipal(b, b.responderId, parseConnectionId("conn-2")));
      expect(rReceipt.status).toBe("delivered");

      const stored = await b.messages.findById(r.messageId);
      expect(stored).not.toBeNull();
      expect(stored?.message.to).toBe(b.askerId);
      expect(stored?.message.senderAgentId).toBe(b.askerId);
    });

    it("rejects a forged reply whose destination does not match the asking specialist", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      const third = parseAgentId(`${b.projectId}:other:a3`);
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));
      await registerAgent(b, third, "asker", parseConnectionId("conn-3"), parseWorkspaceId("ws-third"));

      const q = message(b, b.askerId, b.responderId, "question", { expectsReply: true });
      await b.client.send(q, agentPrincipal(b, b.askerId, b.conn));

      const forged = message(b, b.responderId, third, "reply", { causationId: q.messageId });
      const receipt = await b.client.send(forged, agentPrincipal(b, b.responderId, parseConnectionId("conn-2")));
      expect(receipt.status).toBe("rejected");
      expect(receipt.reason).toBe("REPLY_DESTINATION_MISMATCH");
    });

    it("rejects a reply that does not reference an originating question", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const orphan = message(b, b.responderId, b.askerId, "reply", { causationId: parseMessageId("does-not-exist") });
      const receipt = await b.client.send(orphan, agentPrincipal(b, b.responderId, parseConnectionId("conn-2")));
      expect(receipt.status).toBe("rejected");
      expect(receipt.reason).toBe("REPLY_TO_NON_QUESTION");
    });

    it("supports agents_list discovery so a specialist can find who to ask", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const agents = await b.client.listAgents({ projectId: b.projectId });
      const ids = agents.map((a) => a.agentId).sort();
      expect(ids).toEqual([b.askerId, b.responderId].sort());
    });

    it("proves messaging never grants implicit privilege: policy still gates the reply path", async () => {
      const b = await build({ allowSpecialistMessaging: false });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const q = message(b, b.askerId, b.responderId, "question", { expectsReply: true });
      expect((await b.client.send(q, agentPrincipal(b, b.askerId, b.conn))).status).toBe("rejected");

      const r = message(b, b.responderId, b.askerId, "reply", { causationId: q.messageId });
      const rReceipt = await b.client.send(r, agentPrincipal(b, b.responderId, parseConnectionId("conn-2")));
      expect(rReceipt.status).toBe("rejected");
      expect(rReceipt.reason).toBe("PROJECT_POLICY_DENIED");
    });
  });

  // ---------------------------------------------------------------------------
  // WB-0032 (M6-2): correlation / causation tracking
  // ---------------------------------------------------------------------------

  describe("WB-0032 correlation/causation tracking", () => {
    it("propagates correlationId and sets causationId across question -> reply -> follow-up", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      const askerWsHandle = await b.workspaces.allocate({ projectId: b.projectId, agentId: b.askerId, taskId: parseTaskId("t1"), mode: "shared-readonly", repoRoot: "/repo", baseRef: "feat/asker" });
      const responderWsHandle = await b.workspaces.allocate({ projectId: b.projectId, agentId: b.responderId, taskId: parseTaskId("t2"), mode: "shared-readonly", repoRoot: "/repo", baseRef: "feat/responder" });
      await registerAgent(b, b.askerId, "asker", b.conn, askerWsHandle.workspaceId);
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), responderWsHandle.workspaceId);

      const q = message(b, b.askerId, b.responderId, "question", { expectsReply: true, correlationId: "corr-chain" });
      await b.client.send(q, agentPrincipal(b, b.askerId, b.conn));

      const r = message(b, b.responderId, b.askerId, "reply", { causationId: q.messageId, correlationId: "corr-chain" });
      await b.client.send(r, agentPrincipal(b, b.responderId, parseConnectionId("conn-2")));

      const followUp = message(b, b.askerId, b.responderId, "question", { expectsReply: true, correlationId: "corr-chain" });
      followUp.causationId = r.messageId;
      await b.client.send(followUp, agentPrincipal(b, b.askerId, b.conn));

      // Reconstruct the chain from the lifecycle events: followUp -> reply -> question.
      const byMessageId = new Map(
        messageEvents(b).map((e) => [e.payload.messageId as string, e.payload as unknown as MessageLifecyclePayload]),
      );
      const chain: string[] = [];
      let cursor: string | null | undefined = (byMessageId.get(followUp.messageId) as unknown as MessageLifecyclePayload | undefined)?.causationId ?? null;
      while (cursor) {
        chain.push(cursor);
        const node = byMessageId.get(cursor);
        cursor = (node as unknown as MessageLifecyclePayload | undefined)?.causationId ?? null;
      }
      expect(chain).toEqual([r.messageId, q.messageId]);
    });

    it("exposes the full causation chain on normalized message lifecycle events", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      const askerWsHandle = await b.workspaces.allocate({ projectId: b.projectId, agentId: b.askerId, taskId: parseTaskId("t1"), mode: "shared-readonly", repoRoot: "/repo", baseRef: "feat/asker" });
      await registerAgent(b, b.askerId, "asker", b.conn, askerWsHandle.workspaceId);
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const q = message(b, b.askerId, b.responderId, "question", { expectsReply: true, correlationId: "corr-events" });
      await b.client.send(q, agentPrincipal(b, b.askerId, b.conn));

      const accepted = messageEvents(b).find(
        (e) => e.type === EventType.MessageAccepted && e.payload.messageId === q.messageId,
      );
      expect(accepted).toBeDefined();
      const acceptedPayload = accepted!.payload as unknown as MessageLifecyclePayload;
      expect(acceptedPayload.correlationId).toBe("corr-events");
      expect(acceptedPayload.causationId ?? null).toBeNull();
      expect(acceptedPayload.senderAgentId).toBe(b.askerId);
      expect(acceptedPayload.recipientAgentId).toBe(b.responderId);
      expect(accepted?.payload.messageType).toBe("question");
      // Enriched from the originating agent's session, never the message body.
      expect(typeof accepted?.payload.worktree).toBe("string");
      expect(accepted?.payload.branch).toBe("feat/asker");
    });

    it("persists correlationId and causationId on the stored record (restart-safe)", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const q = message(b, b.askerId, b.responderId, "question", { expectsReply: true, correlationId: "corr-persist" });
      await b.client.send(q, agentPrincipal(b, b.askerId, b.conn));
      const r = message(b, b.responderId, b.askerId, "reply", { causationId: q.messageId, correlationId: "corr-persist" });
      await b.client.send(r, agentPrincipal(b, b.responderId, parseConnectionId("conn-2")));

      const stored = await b.messages.findById(r.messageId);
      expect(stored?.message.correlationId).toBe("corr-persist");
      expect(stored?.message.causationId).toBe(q.messageId);
    });
  });

  // ---------------------------------------------------------------------------
  // WB-0033 (M6-3): control-plane privilege-escalation blocking
  // ---------------------------------------------------------------------------

  describe("WB-0033 privilege-escalation blocking", () => {
    it("blocks a specialist from sending a privileged control message (PRIVILEGED_MESSAGE_DENIED)", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("asker"));
      b.personas.seed(specialistPersona("responder"));
      await registerAgent(b, b.askerId, "asker", b.conn, parseWorkspaceId("ws-asker"));
      await registerAgent(b, b.responderId, "responder", parseConnectionId("conn-2"), parseWorkspaceId("ws-responder"));

      const ctrl = message(b, b.askerId, b.responderId, "control");
      const receipt = await b.client.send(ctrl, agentPrincipal(b, b.askerId, b.conn));
      expect(receipt.status).toBe("rejected");
      expect(receipt.reason).toBe("PRIVILEGED_MESSAGE_DENIED");
    });

    it("§21(a): rejects an orchestrator principal whose holder is registered as a specialist (ORCHESTRATOR_IMPERSONATION)", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      // The holder agent id is registered as a *specialist*, simulating a forged
      // orchestrator identity that passes fencing but not the role binding.
      await registerAgent(b, b.orchId, "orphan", parseConnectionId("conn-orph"), parseWorkspaceId("ws-orphan"));
      const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, INSTANCE);
      const auth: OrchestratorAuth = {
        projectId: b.projectId,
        holderAgentId: b.orchId,
        holderInstanceId: INSTANCE,
        fencingToken: held.fencingToken,
      };

      const ctrl = message(b, b.orchId, b.responderId, "control");
      const receipt = await b.client.send(ctrl, { kind: "orchestrator", auth });
      expect(receipt.status).toBe("rejected");
      expect(receipt.reason).toBe("ORCHESTRATOR_IMPERSONATION");

      const violations = b.audit.recorded().filter((e) => e.type === EventType.ControlPlaneViolation);
      expect(violations.some((v) => v.payload.reason === "ORCHESTRATOR_IMPERSONATION")).toBe(true);
    });

    it("blocks a specialist holder from issuing privileged orchestrator commands (ControlPlaneViolationError)", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, INSTANCE);
      await registerAgent(b, b.orchId, "orphan", parseConnectionId("conn-orph"), parseWorkspaceId("ws-orphan"));
      const auth: OrchestratorAuth = {
        projectId: b.projectId,
        holderAgentId: b.orchId,
        holderInstanceId: INSTANCE,
        fencingToken: held.fencingToken,
      };

      await expect(
        b.client.requestSpawn(auth, { projectId: b.projectId, persona: parsePersonaId("specialist"), idempotencyKey: "k1" }),
      ).rejects.toBeInstanceOf(ControlPlaneViolationError);
      await expect(
        b.client.reconcile(auth),
      ).rejects.toBeInstanceOf(ControlPlaneViolationError);
    });

    it("allows a properly registered orchestrator through the control-plane boundary", async () => {
      const b = await build({ allowSpecialistMessaging: true });
      b.personas.seed(specialistPersona("specialist"));
      const specId = parseAgentId(`${b.projectId}:specialist:a1`);
      await registerAgent(b, specId, "specialist", parseConnectionId("conn-1"), parseWorkspaceId("ws-spec"));
      const auth = await bootstrapOrchestrator(b);

      const receipt = await b.client.requestSpawn(auth, {
        projectId: b.projectId,
        persona: parsePersonaId("specialist"),
        idempotencyKey: "k-green",
      });
      expect(receipt.agentId).toBeDefined();
    });
  });
});
