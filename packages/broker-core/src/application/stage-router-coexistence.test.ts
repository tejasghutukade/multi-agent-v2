import { describe, expect, it } from "vitest";

/**
 * Peer stage_router role: concurrent with orch lease; shared spawn; orch-only recover.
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
import { Broker } from "./broker";
import { BrokerControlPlanePolicy } from "./control-plane-policy";
import {
  orchestratorAgentId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  stageRouterAgentId,
} from "@contracts/ids";
import type { OrchestratorAuth } from "@contracts/leases";
import type { PersonaDefinition } from "@contracts/persona";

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
  personas.seed(reviewerPersona);
  const spawnRequests = new InMemorySpawnRequestRepository();
  const projects = new InMemoryProjectRepository([
    { projectId: parseProjectId("p"), repoRoot: "/repo", baseBranch: "main" },
  ]);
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
    artifacts: new InMemoryArtifactStore(clock),
    audit,
    clock,
    ids,
    lease,
    brokerSocketPath: "",
    controlPlanePolicy: new BrokerControlPlanePolicy(),
  });
  const projectId = parseProjectId("p");
  return {
    client,
    registry,
    projectId,
    orchId: orchestratorAgentId(projectId),
    srId: stageRouterAgentId(projectId),
    orchInst: parseInstanceId("orch-inst"),
    srInst: parseInstanceId("sr-inst"),
  };
}

describe("stage_router peer role (concurrent with orch)", () => {
  it("acquires both leases and both can requestSpawn", async () => {
    const b = build();
    const orchLease = await b.client.acquireOrchestratorLease(b.projectId, b.orchId, b.orchInst);
    const srLease = await b.client.acquireStageRouterLease(b.projectId, b.srId, b.srInst);
    const orchAuth: OrchestratorAuth = {
      projectId: b.projectId,
      kind: "orchestrator",
      holderAgentId: b.orchId,
      holderInstanceId: b.orchInst,
      fencingToken: orchLease.fencingToken,
    };
    const srAuth: OrchestratorAuth = {
      projectId: b.projectId,
      kind: "stage_router",
      holderAgentId: b.srId,
      holderInstanceId: b.srInst,
      fencingToken: srLease.fencingToken,
    };
    await b.client.authenticate(orchAuth);
    await b.client.authenticate(srAuth);

    const orchSpawn = await b.client.requestSpawn(orchAuth, {
      projectId: b.projectId,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "orch-spawn-1",
      initialTask: { title: "orch job", description: "unrelated" },
    });
    const srSpawn = await b.client.requestSpawn(srAuth, {
      projectId: b.projectId,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "sr-spawn-1",
      initialTask: { title: "ticket stage", description: "board work" },
    });
    expect(orchSpawn.agentId).toBeTruthy();
    expect(srSpawn.agentId).toBeTruthy();
    expect(orchSpawn.agentId).not.toBe(srSpawn.agentId);
  });

  it("registers stage_router role on authenticate", async () => {
    const b = build();
    const lease = await b.client.acquireStageRouterLease(b.projectId, b.srId, b.srInst);
    await b.client.authenticate({
      projectId: b.projectId,
      kind: "stage_router",
      holderAgentId: b.srId,
      holderInstanceId: b.srInst,
      fencingToken: lease.fencingToken,
    });
    const record = await b.registry.get(b.srId);
    expect(record?.role).toBe("stage_router");
  });

  it("denies recover for stage_router auth (orch-only)", async () => {
    const b = build();
    const orchLease = await b.client.acquireOrchestratorLease(b.projectId, b.orchId, b.orchInst);
    const srLease = await b.client.acquireStageRouterLease(b.projectId, b.srId, b.srInst);
    const srAuth: OrchestratorAuth = {
      projectId: b.projectId,
      kind: "stage_router",
      holderAgentId: b.srId,
      holderInstanceId: b.srInst,
      fencingToken: srLease.fencingToken,
    };
    await b.client.authenticate(srAuth);
    await expect(b.client.recover(srAuth, { projectId: b.projectId })).rejects.toThrow(
      "command requires an authenticated orchestrator connection",
    );

    const orchAuth: OrchestratorAuth = {
      projectId: b.projectId,
      kind: "orchestrator",
      holderAgentId: b.orchId,
      holderInstanceId: b.orchInst,
      fencingToken: orchLease.fencingToken,
    };
    await b.client.authenticate(orchAuth);
    const report = await b.client.recover(orchAuth, { projectId: b.projectId });
    expect(report.projectId).toBe(b.projectId);
  });
});
