import { describe, it, expect } from "vitest";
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
import { parseAgentId, parseInstanceId, parsePersonaId, parseProjectId, orchestratorAgentId } from "@contracts/ids";
import { parseAgentMessage } from "@contracts/messages";
import {
  OrchestratorLeaseNotHeldError,
} from "@contracts/errors";
import { EventType } from "@contracts/events";
import type { OrchestratorAuth } from "@contracts/leases";

const INSTANCE_A = parseInstanceId("inst-a");
const INSTANCE_B = parseInstanceId("inst-b");

function build() {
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
    audit,
    clock,
    ids,
    lease,
    artifacts: new InMemoryArtifactStore(clock),
    brokerSocketPath: "/tmp/broker.sock",
  });
  const projectId = parseProjectId("p");
  const orchId = orchestratorAgentId(projectId);
  return { clock, ids, audit, registry, broker, runtime, surfaces, lease, client, projectId, orchId };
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

describe("Orchestrator fencing (M5-7, §20.4)", () => {
  it("AC-1: a second orchestrator is rejected while the first lease is valid", async () => {
    const { client, projectId, orchId, lease } = build();
    const first = await lease.acquireOrchestrator(projectId, orchId, INSTANCE_A);
    // Second instance tries to acquire the still-valid lease -> conflict.
    await expect(lease.acquireOrchestrator(projectId, orchId, INSTANCE_B)).rejects.toThrow();
    // And its privileged commands (with no lease / another instance) are rejected.
    await expect(
      client.requestSpawn(authOf(projectId, orchId, INSTANCE_B, first.fencingToken), {
        projectId,
        persona: parsePersonaId("reviewer"),
        idempotencyKey: "k1",
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
  });

  it("AC-1: every privileged command requires a valid fencing token (spawn/release/reconcile/send)", async () => {
    const { client, projectId, orchId, lease } = build();
    const held = await lease.acquireOrchestrator(projectId, orchId, INSTANCE_A);
    const spawn = await client.requestSpawn(authOf(projectId, orchId, INSTANCE_A, held.fencingToken), {
      projectId,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "k1",
    });
    // Each privileged op with a +1 token (stale/unknown) is rejected.
    await expect(
      client.requestSpawn(authOf(projectId, orchId, INSTANCE_A, held.fencingToken + 1), {
        projectId,
        persona: parsePersonaId("reviewer"),
        idempotencyKey: "k2",
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
    await expect(
      client.requestRelease(authOf(projectId, orchId, INSTANCE_A, held.fencingToken + 1), {
        projectId,
        agentId: spawn.agentId,
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
    await expect(
      client.reconcile(authOf(projectId, orchId, INSTANCE_A, held.fencingToken + 1)),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
    await expect(
      client.send(sampleMessage(projectId, orchId, parseAgentId("p:x")), {
        kind: "orchestrator",
        auth: authOf(projectId, orchId, INSTANCE_A, held.fencingToken + 1),
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
  });

  it("AC-2: after a lease takeover the old orchestrator's in-flight commands are rejected", async () => {
    const { client, projectId, orchId, lease } = build();
    const first = await lease.acquireOrchestrator(projectId, orchId, INSTANCE_A);
    const spawn = await client.requestSpawn(authOf(projectId, orchId, INSTANCE_A, first.fencingToken), {
      projectId,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "k1",
    });
    // Takeover: second instance fences the first; the token increments.
    const second = await lease.takeover(projectId, orchId, INSTANCE_B);
    expect(second.fencingToken).toBe(first.fencingToken + 1);

    // The old orchestrator's auth (INSTANCE_A + old token) is now rejected on
    // every privileged op, even though its process is still alive.
    await expect(
      client.requestRelease(authOf(projectId, orchId, INSTANCE_A, first.fencingToken), {
        projectId,
        agentId: spawn.agentId,
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
    await expect(
      client.reconcile(authOf(projectId, orchId, INSTANCE_A, first.fencingToken)),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
    await expect(
      client.send(sampleMessage(projectId, orchId, spawn.agentId), {
        kind: "orchestrator",
        auth: authOf(projectId, orchId, INSTANCE_A, first.fencingToken),
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);

    // The new holder's commands succeed.
    const respawn = await client.requestSpawn(authOf(projectId, orchId, INSTANCE_B, second.fencingToken), {
      projectId,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "k2",
    });
    expect(respawn.agentId).toBeDefined();
  });

  it("AC-2: emits orchestrator.lease.token_rotated and command.rejected structured events", async () => {
    const { client, projectId, orchId, lease, audit } = build();
    const first = await lease.acquireOrchestrator(projectId, orchId, INSTANCE_A);
    await lease.takeover(projectId, orchId, INSTANCE_B);

    const rotate = audit.recorded().filter((e) => e.type === EventType.OrchestratorLeaseTokenRotated);
    expect(rotate.length).toBeGreaterThanOrEqual(1);
    expect(rotate[0]?.payload).toMatchObject({
      previousToken: first.fencingToken,
      fencingToken: first.fencingToken + 1,
    });

    // A stale command now produces a command.rejected audit event.
    await expect(
      client.reconcile(authOf(projectId, orchId, INSTANCE_A, first.fencingToken)),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
    const rejected = audit.recorded().filter((e) => e.type === EventType.CommandRejected);
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    expect(rejected[0]?.payload).toMatchObject({ reason: "fencing_token" });
  });

  it("tolerates a second orchestrator after the first lease expires (stale takeover rotates token)", async () => {
    const { client, projectId, orchId, lease, clock } = build();
    const first = await lease.acquireOrchestrator(projectId, orchId, INSTANCE_A);
    // Advance past the TTL (default 30s) so the lease expires.
    clock.advance(40_000);
    const later = await lease.acquireOrchestrator(projectId, orchId, INSTANCE_B);
    expect(later.fencingToken).toBe(first.fencingToken + 1);
    // The old instance's commands are now rejected.
    await expect(
      client.requestSpawn(authOf(projectId, orchId, INSTANCE_A, first.fencingToken), {
        projectId,
        persona: parsePersonaId("reviewer"),
        idempotencyKey: "k3",
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
  });
});
