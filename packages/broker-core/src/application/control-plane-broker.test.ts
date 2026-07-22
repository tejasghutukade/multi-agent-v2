import { describe, expect, it } from "vitest";

/**
 * WB-0033 control-plane boundary integration through {@link Broker} (§21).
 *
 * These tests drive the real broker (with {@link BrokerControlPlanePolicy}
 * injected) to confirm the orchestrator identity-binding holds at the API
 * surface — not just inside the policy unit:
 *   - §21 (a): an orchestrator-kind principal whose holder is registered as a
 *     *specialist* (or in another project) is rejected — on top of fencing — for
 *     both `send` and the five privileged commands (spawn / release / reconcile
 *     / recover / retry).
 *   - a properly registered orchestrator passes the binding (green paths).
 *
 * Agent-principal authorization (AC-1 privileged `control` denial, §21 (b)/(c))
 * is owned by the broker's existing specialist-messaging policy and send flow;
 * those contracts are covered by `agent-messaging-policy.test.ts`.
 */

import { Broker } from "./broker";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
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
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { BrokerControlPlanePolicy } from "./control-plane-policy";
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
  parseWorkspaceId,
} from "@contracts/ids";
import { parseAgentMessage } from "@contracts/messages";
import type { MessageType } from "@contracts/messages";
import { ControlPlaneViolationError } from "@contracts/errors";
import { EventType } from "@contracts/events";
import type { OrchestratorAuth } from "@contracts/leases";
import type { AgentId, ConnectionId, ProjectId } from "@contracts/ids";

const INSTANCE = parseInstanceId("inst-a");

interface Built {
  clock: FakeClock;
  audit: RecordingAuditLogger;
  registry: InMemoryAgentRegistry;
  personas: InMemoryPersonaStore;
  client: Broker;
  lease: OrchestratorLeaseService;
  projectId: ProjectId;
  orchId: AgentId;
}

async function build(): Promise<Built> {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const messages = new InMemoryMessageRepository();
  const { taskManager } = createTestTaskManager();
  const broker = new InMemoryMessageBroker(messages, registry, clock, ids, audit);
  const runtime = new FakePiRuntimeAdapter(ids);
  const surfaces = new FakeSurfaceManager(ids);
  const lease = new OrchestratorLeaseService(new InMemoryLeaseRepository(), clock, ids, audit);
  const workspaces = new InMemoryWorkspaceManager(ids, new FakeGitBackend());
  const personas = new InMemoryPersonaStore();
  const spawnRequests = new InMemorySpawnRequestRepository();
  const projectId = parseProjectId("p");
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
      { projectId, repoRoot: "/repo/p", baseBranch: "main" },
    ]),
    audit,
    clock,
    ids,
    lease,
    artifacts: new InMemoryArtifactStore(clock),
    brokerSocketPath: "/tmp/broker.sock",
    controlPlanePolicy: new BrokerControlPlanePolicy(),
  });
  const orchId = orchestratorAgentId(projectId);
  return { clock, audit, registry, personas, client, lease, projectId, orchId };
}

/** Acquire the lease and authenticate the orchestrator so it is a registered orchestrator-role agent. */
async function bootstrapOrchestrator(b: Built): Promise<OrchestratorAuth> {
  const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, INSTANCE);
  const auth = {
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

function registerSpecialist(
  b: Built,
  agentId: AgentId,
  conn: ConnectionId,
  personaId = "specialist",
): Promise<void> {
  b.personas.seed({
    id: parsePersonaId(personaId),
    version: "1",
    name: personaId,
    role: "specialist",
    description: personaId,
    communication: {
      canSpawn: false,
      canMessageAgents: true,
      canMessageOrchestrator: true,
      canMessageHuman: true,
    },
  });
  return b.registry.register({
    agentId,
    projectId: b.projectId,
    persona: parsePersonaId(personaId),
    role: "specialist",
    status: "ready",
    connectionId: conn,
    sessionId: parseSessionId("sess-1"),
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

function msg(
  b: Built,
  from: AgentId,
  to: AgentId,
  type: MessageType,
  idem = "idem-1",
): ReturnType<typeof parseAgentMessage> {
  return parseAgentMessage({
    schemaVersion: 1,
    messageId: `m-${idem}`,
    idempotencyKey: idem,
    correlationId: "c",
    projectId: b.projectId,
    from,
    to,
    type,
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text: "hi" },
    createdAt: b.clock.now(),
  });
}

describe("Broker control-plane boundary (WB-0033, §21)", () => {
  it("§21 (a): an orchestrator principal whose holder is a registered specialist is rejected (send)", async () => {
    const b = await build();
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, INSTANCE);
    // The holder agentId is registered as a *specialist* (not orchestrator),
    // simulating a forged orchestrator identity that passes fencing but not
    // the control-plane role binding.
    await registerSpecialist(b, b.orchId, parseConnectionId("conn-orph"), "orphan");
    const auth = {
      projectId: b.projectId,
      holderAgentId: b.orchId,
      holderInstanceId: INSTANCE,
      fencingToken: held.fencingToken,
    };

    const receipt = await b.client.send(msg(b, b.orchId, parseAgentId(`${b.projectId}:x`), "instruction"), {
      kind: "orchestrator",
      auth,
    });
    expect(receipt.status).toBe("rejected");
    expect(receipt.reason).toBe("ORCHESTRATOR_IMPERSONATION");
    const violations = b.audit.recorded().filter((e) => e.type === EventType.ControlPlaneViolation);
    expect(violations.some((v) => v.payload.reason === "ORCHESTRATOR_IMPERSONATION")).toBe(true);
  });

  it("allows a registered orchestrator to send a message (boundary green path)", async () => {
    const b = await build();
    const specId = parseAgentId(`${b.projectId}:specialist:a1`);
    const conn = parseConnectionId("conn-1");
    await registerSpecialist(b, specId, conn);
    const auth = await bootstrapOrchestrator(b);

    const receipt = await b.client.send(msg(b, b.orchId, specId, "instruction"), {
      kind: "orchestrator",
      auth,
    });
    expect(receipt.status).toBe("delivered");
  });

  describe("orchestrator-command binding (spawn/release/reconcile/recover/retry)", () => {
    it("rejects requestSpawn from a holder registered as a specialist", async () => {
      const b = await build();
      const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, INSTANCE);
      await registerSpecialist(b, b.orchId, parseConnectionId("conn-orph"), "orphan");
      const auth = {
        projectId: b.projectId,
        holderAgentId: b.orchId,
        holderInstanceId: INSTANCE,
        fencingToken: held.fencingToken,
      };

      await expect(
        b.client.requestSpawn(auth, { projectId: b.projectId, persona: parsePersonaId("specialist"), idempotencyKey: "k1" }),
      ).rejects.toBeInstanceOf(ControlPlaneViolationError);
    });

    it("rejects requestRelease from a holder registered as a specialist", async () => {
      const b = await build();
      const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, INSTANCE);
      await registerSpecialist(b, b.orchId, parseConnectionId("conn-orph"), "orphan");
      const auth = {
        projectId: b.projectId,
        holderAgentId: b.orchId,
        holderInstanceId: INSTANCE,
        fencingToken: held.fencingToken,
      };
      const target = parseAgentId(`${b.projectId}:specialist:target`);
      await registerSpecialist(b, target, parseConnectionId("conn-target"), "target");

      await expect(
        b.client.requestRelease(auth, { projectId: b.projectId, agentId: target }),
      ).rejects.toBeInstanceOf(ControlPlaneViolationError);
    });

    it("rejects reconcile from a holder registered as a specialist", async () => {
      const b = await build();
      const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, INSTANCE);
      await registerSpecialist(b, b.orchId, parseConnectionId("conn-orph"), "orphan");
      const auth = {
        projectId: b.projectId,
        holderAgentId: b.orchId,
        holderInstanceId: INSTANCE,
        fencingToken: held.fencingToken,
      };

      await expect(b.client.reconcile(auth)).rejects.toBeInstanceOf(ControlPlaneViolationError);
    });

    it("rejects recover from a holder registered as a specialist", async () => {
      const b = await build();
      const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, INSTANCE);
      await registerSpecialist(b, b.orchId, parseConnectionId("conn-orph"), "orphan");
      const auth = {
        projectId: b.projectId,
        holderAgentId: b.orchId,
        holderInstanceId: INSTANCE,
        fencingToken: held.fencingToken,
      };

      await expect(
        b.client.recover(auth, { projectId: b.projectId }),
      ).rejects.toBeInstanceOf(ControlPlaneViolationError);
    });

    it("rejects retryOrphanedTasks from a holder registered as a specialist", async () => {
      const b = await build();
      const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, INSTANCE);
      await registerSpecialist(b, b.orchId, parseConnectionId("conn-orph"), "orphan");
      const auth = {
        projectId: b.projectId,
        holderAgentId: b.orchId,
        holderInstanceId: INSTANCE,
        fencingToken: held.fencingToken,
      };

      await expect(
        b.client.retryOrphanedTasks(auth, { projectId: b.projectId, expectedArtifacts: [] }),
      ).rejects.toBeInstanceOf(ControlPlaneViolationError);
    });

    it("a registered orchestrator passes the control-plane binding (spawn green path)", async () => {
      const b = await build();
      b.personas.seed({
        id: parsePersonaId("specialist"),
        version: "1",
        name: "specialist",
        role: "specialist",
        description: "specialist",
        communication: {
          canSpawn: false,
          canMessageAgents: true,
          canMessageOrchestrator: true,
          canMessageHuman: true,
        },
      });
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

void parseMessageId;
