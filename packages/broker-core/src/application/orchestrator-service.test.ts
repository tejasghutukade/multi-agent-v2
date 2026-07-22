import { describe, it, expect } from "vitest";
import { OrchestratorService } from "./orchestrator-service";
import { ArtifactReuseDecider } from "./artifact-reuse-decider";
import { TaskRetryService } from "./task-retry-service";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
import { createTestTaskManager } from "../test-support/test-task-manager";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository";
import { InMemoryLeaseRepository } from "../infrastructure/in-memory/in-memory-lease-repository";
import { InMemoryPersonaStore } from "../infrastructure/in-memory/in-memory-persona-store";
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { InMemoryMessageBroker } from "../infrastructure/in-memory/in-memory-message-broker";
import {
  orchestratorAgentId,
  parseAgentId,
  parseConnectionId,
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  parseWorkspaceId,
} from "@contracts/ids";
import { parseAgentMessage } from "@contracts/messages";
import { MessageValidationError, PersonaNotFoundError } from "@contracts/errors";
import type { PersonaDefinition } from "@contracts/persona";

function build() {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const leaseRepo = new InMemoryLeaseRepository();
  const leaseService = new OrchestratorLeaseService(leaseRepo, clock, ids, audit);
  const messageRepo = new InMemoryMessageRepository();
  const broker = new InMemoryMessageBroker(messageRepo, registry, clock, ids, audit);
  const personas = new InMemoryPersonaStore();
  const { taskManager } = createTestTaskManager();
  const service = new OrchestratorService(
    registry,
    leaseService,
    broker,
    personas,
    audit,
    clock,
    ids,
    new ArtifactReuseDecider(new InMemoryArtifactStore(clock)),
    new TaskRetryService(taskManager, new ArtifactReuseDecider(new InMemoryArtifactStore(clock)), audit, clock, ids),
  );
  return { clock, ids, audit, registry, leaseService, broker, personas, taskManager, service };
}

const reviewerPersona: PersonaDefinition = {
  id: parsePersonaId("reviewer"),
  version: "1.0.0",
  name: "Reviewer",
  role: "specialist",
  description: "Reviews changes.",
  communication: {
    canSpawn: false,
    canMessageAgents: true,
    canMessageOrchestrator: false,
    canMessageHuman: false,
  },
};

describe("OrchestratorService slice", () => {
  it("registers the orchestrator and lists it", async () => {
    const { service } = build();
    const orchestrator = await service.registerOrchestrator(parseProjectId("p"));
    expect(orchestrator.agentId).toBe(orchestratorAgentId(parseProjectId("p")));
    const views = await service.listAgents(parseProjectId("p"));
    expect(views.map((view) => view.agentId)).toContain(orchestrator.agentId);
  });

  it("registers a specialist after validating the persona", async () => {
    const { service, personas } = build();
    personas.seed(reviewerPersona);
    const specialist = await service.registerSpecialist({
      projectId: parseProjectId("p"),
      agentId: parseAgentId("p:reviewer:k7p4"),
      persona: parsePersonaId("reviewer"),
    });
    expect(specialist.role).toBe("specialist");
    expect(specialist.status).toBe("allocated");
  });

  it("rejects specialist registration for an unknown persona", async () => {
    const { service } = build();
    await expect(
      service.registerSpecialist({
        projectId: parseProjectId("p"),
        agentId: parseAgentId("p:x:y"),
        persona: parsePersonaId("ghost"),
      }),
    ).rejects.toBeInstanceOf(PersonaNotFoundError);
  });

  it("delivers a message and returns a structured receipt", async () => {
    const { service, personas } = build();
    personas.seed(reviewerPersona);
    const orchestrator = await service.registerOrchestrator(parseProjectId("p"));
    const specialist = await service.registerSpecialist({
      projectId: parseProjectId("p"),
      agentId: parseAgentId("p:reviewer:k7p4"),
      persona: parsePersonaId("reviewer"),
    });
    const message = parseAgentMessage({
      schemaVersion: 1,
      messageId: parseMessageId("m1"),
      idempotencyKey: "idem-1",
      correlationId: "c1",
      projectId: parseProjectId("p"),
      from: orchestrator.agentId,
      to: specialist.agentId,
      type: "instruction",
      requestedDelivery: "nextTurn",
      urgency: "normal",
      expectsReply: true,
      body: { text: "Please review the module." },
      createdAt: "2024-01-01T00:00:00.000Z",
    });
    const receipt = await service.sendMessage(message);
    expect(receipt.status).toBe("delivered");
    expect(receipt.recipientStatus).toBe("allocated");
    expect(receipt.normalizedDelivery).toBe("nextTurn");
  });

  it("registerOrchestrator is idempotent", async () => {
    const { service } = build();
    const first = await service.registerOrchestrator(parseProjectId("p"));
    const second = await service.registerOrchestrator(parseProjectId("p"));
    expect(second.agentId).toBe(first.agentId);
  });

  it("lists agents with full context when present", async () => {
    const { service, registry } = build();
    await service.registerOrchestrator(parseProjectId("p"));
    await registry.register({
      agentId: parseAgentId("p:s:1"),
      projectId: parseProjectId("p"),
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "working",
      connectionId: parseConnectionId("conn-1"),
      sessionId: parseSessionId("sess-1"),
      surfaceId: parseSurfaceId("surf-1"),
      workspaceId: parseWorkspaceId("ws-1"),
      activeTaskId: parseTaskId("t-1"),
      activeRunId: parseRunId("r-1"),
      persistent: false,
      reconnectCredential: null,
      supersededConnectionIds: [],
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
    });
    const views = await service.listAgents(parseProjectId("p"));
    const specialist = views.find((view) => view.agentId === parseAgentId("p:s:1"));
    expect(specialist?.connected).toBe(true);
    expect(specialist?.activeTaskId).toBe(parseTaskId("t-1"));
    expect(specialist?.surfaceId).toBe(parseSurfaceId("surf-1"));
    expect(specialist?.workspaceId).toBe(parseWorkspaceId("ws-1"));
  });

  it("rejects an invalid message envelope", async () => {
    const { service } = build();
    await expect(service.sendMessage({ foo: "bar" })).rejects.toBeInstanceOf(
      MessageValidationError,
    );
  });
});
