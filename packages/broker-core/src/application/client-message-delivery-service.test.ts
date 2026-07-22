import { describe, expect, it } from "vitest";

import { parseAgentId, parseMessageId, parseProjectId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";

import { BrokerClientMessageDeliveryService } from "./client-message-delivery-service.js";
import { FakeClock } from "../infrastructure/in-memory/fake-clock.js";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository.js";

const PROJECT = parseProjectId("demo");
const ORCH = parseAgentId("demo:orchestrator");
const CHILD = parseAgentId("demo:reviewer:1");

function makeMessage(text: string): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(`msg-${text}`),
    idempotencyKey: `idem-${text}`,
    correlationId: "c1",
    projectId: PROJECT,
    from: ORCH,
    to: CHILD,
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text },
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("BrokerClientMessageDeliveryService", () => {
  it("saves when recipient is offline and pushes on connect", async () => {
    const messages = new InMemoryMessageRepository();
    const pushed: AgentMessage[] = [];
    const service = new BrokerClientMessageDeliveryService(
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      new FakeClock(),
    );

    expect(service.isConnected(CHILD)).toBe(false);
    expect(await service.deliver(makeMessage("waiting"))).toBe("saved");
    expect(pushed).toEqual([]);

    expect(await service.onClientConnected(CHILD, "conn-1")).toBe(1);
    expect(service.isConnected(CHILD)).toBe(true);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.body.text).toBe("waiting");
  });

  it("delivers live when recipient is already connected", async () => {
    const messages = new InMemoryMessageRepository();
    const pushed: AgentMessage[] = [];
    const service = new BrokerClientMessageDeliveryService(
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      new FakeClock(),
    );

    await service.onClientConnected(CHILD, "conn-1");
    expect(await service.deliver(makeMessage("live"))).toBe("delivered");
    expect(pushed).toHaveLength(1);
  });

  it("stops routing after disconnect", async () => {
    const messages = new InMemoryMessageRepository();
    const service = new BrokerClientMessageDeliveryService(
      messages,
      () => true,
      new FakeClock(),
    );

    await service.onClientConnected(CHILD, "conn-1");
    service.onClientDisconnected(CHILD);
    expect(service.isConnected(CHILD)).toBe(false);
    expect(await service.deliver(makeMessage("after"))).toBe("saved");
  });

  it("acknowledge prevents reconnect replay", async () => {
    const messages = new InMemoryMessageRepository();
    const pushed: AgentMessage[] = [];
    const service = new BrokerClientMessageDeliveryService(
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      new FakeClock(),
    );

    const message = makeMessage("once");
    expect(await service.deliver(message)).toBe("saved");
    expect(await service.onClientConnected(CHILD, "conn-1")).toBe(1);
    await service.acknowledge(message.messageId);
    service.onClientDisconnected(CHILD);
    pushed.length = 0;
    expect(await service.onClientConnected(CHILD, "conn-2")).toBe(0);
    expect(pushed).toEqual([]);
  });

  it("pushLive pushes without saving when connected", async () => {
    const messages = new InMemoryMessageRepository();
    const pushed: AgentMessage[] = [];
    const service = new BrokerClientMessageDeliveryService(
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      new FakeClock(),
    );

    await service.onClientConnected(CHILD, "conn-1");
    const message = makeMessage("already-saved");
    expect(service.pushLive(message)).toBe(true);
    expect(pushed).toHaveLength(1);
    expect(await messages.findById(message.messageId)).toBeNull();
  });

  it("pushLive returns false when recipient offline", async () => {
    const messages = new InMemoryMessageRepository();
    const service = new BrokerClientMessageDeliveryService(
      messages,
      () => true,
      new FakeClock(),
    );

    expect(service.pushLive(makeMessage("offline"))).toBe(false);
    expect(await messages.findUnacknowledged(CHILD)).toEqual([]);
  });

  it("pushLive then onClientConnected delivers once (spawn vs register race)", async () => {
    const messages = new InMemoryMessageRepository();
    const pushed: AgentMessage[] = [];
    const service = new BrokerClientMessageDeliveryService(
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      new FakeClock(),
    );

    const message = makeMessage("race");
    // Persist offline (broker.send path), then bind via connect.
    expect(await service.deliver(message)).toBe("saved");
    expect(pushed).toEqual([]);
    expect(await service.onClientConnected(CHILD, "conn-1")).toBe(1);
    expect(pushed).toHaveLength(1);

    // Concurrent live push (deliverySink) + a second connect/replay must not double-deliver.
    expect(service.pushLive(message)).toBe(true);
    expect(await service.onClientConnected(CHILD, "conn-1")).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.messageId).toBe(message.messageId);
  });
});
