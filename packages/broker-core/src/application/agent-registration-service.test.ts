import { describe, expect, it } from "vitest";

import {
  parseAgentId,
  parseConnectionId,
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseSessionId,
} from "@contracts/ids";
import { AgentNotDisconnectedError } from "@contracts/errors";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository";
import { AgentRegistrationService } from "./agent-registration-service";

function build() {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const messages = new InMemoryMessageRepository();
  const service = new AgentRegistrationService({
    registry,
    messages,
    audit,
    clock,
    ids,
  });
  const projectId = parseProjectId("demo");
  const agentId = parseAgentId("demo:reviewer:1");
  const sessionId = parseSessionId("sess-1");
  const connA = parseConnectionId("conn-a");
  const credential = "secret";
  return { service, registry, messages, clock, projectId, agentId, sessionId, connA, credential };
}

describe("AgentRegistrationService", () => {
  it("registers, lists, and gets an agent", async () => {
    const { service, projectId, agentId, sessionId, credential } = build();
    const result = await service.register({
      projectId,
      agentId,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "starting",
      sessionId,
      reconnectCredential: credential,
    });
    expect(result.agentId).toBe(agentId);
    expect(result.status).toBe("starting");

    const view = await service.getAgent(agentId);
    expect(view?.status).toBe("starting");
    expect(view?.connected).toBe(true);

    const listed = await service.listAgents({ projectId });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.agentId).toBe(agentId);
  });

  it("disconnects and reconnects with a new connection id", async () => {
    const { service, agentId, sessionId, connA, credential } = build();
    await service.register({
      projectId: parseProjectId("demo"),
      agentId,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "ready",
      connectionId: connA,
      sessionId,
      reconnectCredential: credential,
    });
    await service.disconnect({ agentId });
    const disconnected = await service.getAgent(agentId);
    expect(disconnected?.status).toBe("disconnected");
    expect(disconnected?.connected).toBe(false);

    const result = await service.reconnect({
      agentId,
      sessionId,
      previousConnectionId: connA,
      reconnectCredential: credential,
    });
    expect(result.connectionId).not.toBe(connA);
    expect(result.status).toBe("ready");
  });

  it("rejects reconnect when the agent is not disconnected", async () => {
    const { service, agentId, sessionId, connA, credential } = build();
    await service.register({
      projectId: parseProjectId("demo"),
      agentId,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "ready",
      connectionId: connA,
      sessionId,
      reconnectCredential: credential,
    });
    await expect(
      service.reconnect({
        agentId,
        sessionId,
        previousConnectionId: connA,
        reconnectCredential: credential,
      }),
    ).rejects.toBeInstanceOf(AgentNotDisconnectedError);
  });

  it("replays unacknowledged messages on reconnect", async () => {
    const { service, messages, clock, projectId, agentId, sessionId, connA, credential } = build();
    await service.register({
      projectId,
      agentId,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "ready",
      connectionId: connA,
      sessionId,
      reconnectCredential: credential,
    });
    await messages.save({
      message: {
        schemaVersion: 1,
        messageId: parseMessageId("msg-1"),
        idempotencyKey: "idem-1",
        correlationId: "c1",
        projectId,
        from: parseAgentId("demo:orchestrator"),
        to: agentId,
        type: "task",
        requestedDelivery: "nextTurn",
        urgency: "normal",
        expectsReply: false,
        body: { text: "hello" },
        createdAt: clock.now(),
      },
      status: "delivered",
      deliveredAt: clock.now(),
      acknowledgedAt: null,
    });
    await service.disconnect({ agentId });
    const result = await service.reconnect({
      agentId,
      sessionId,
      previousConnectionId: connA,
      reconnectCredential: credential,
    });
    expect(result.replayedMessageIds).toEqual([parseMessageId("msg-1")]);
    // Push is deferred to BrokerServer.onClientConnected; registration only reports owed ids.
  });
});
