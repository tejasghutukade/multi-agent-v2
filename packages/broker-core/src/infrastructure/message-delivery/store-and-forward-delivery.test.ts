import { describe, expect, it } from "vitest";

import { parseAgentId, parseMessageId, parseProjectId, type AgentId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";

import { FakeClock } from "../in-memory/fake-clock.js";
import { InMemoryMessageRepository } from "../in-memory/in-memory-message-repository.js";
import { InMemoryLiveConnectionDirectory } from "./in-memory-live-connection-directory.js";
import { StoreAndForwardDelivery } from "./store-and-forward-delivery.js";

const PROJECT = parseProjectId("demo");
const ORCH = parseAgentId("demo:orchestrator");
const CHILD = parseAgentId("demo:reviewer:1");

function makeMessage(to: AgentId, text: string): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(`msg-${text}`),
    idempotencyKey: `idem-${text}`,
    correlationId: "corr-1",
    projectId: PROJECT,
    from: ORCH,
    to,
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text },
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("StoreAndForwardDelivery", () => {
  it("persists via MessageRepository and pushes on connect", async () => {
    const directory = new InMemoryLiveConnectionDirectory();
    const messages = new InMemoryMessageRepository();
    const clock = new FakeClock();
    const pushed: AgentMessage[] = [];
    const delivery = new StoreAndForwardDelivery(
      directory,
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      clock,
    );

    const message = makeMessage(CHILD, "waiting");
    expect(await delivery.route(message)).toBe("saved");
    expect(await delivery.unacknowledgedCount(CHILD)).toBe(1);
    expect(pushed).toEqual([]);

    directory.bind(CHILD, "conn-child");
    expect(await delivery.onRecipientConnected(CHILD)).toBe(1);
    expect(pushed).toEqual([message]);
    expect(await messages.findById(message.messageId)).not.toBeNull();
  });

  it("acknowledge clears unacked so reconnect does not replay", async () => {
    const directory = new InMemoryLiveConnectionDirectory();
    const messages = new InMemoryMessageRepository();
    const clock = new FakeClock();
    const pushed: AgentMessage[] = [];
    const delivery = new StoreAndForwardDelivery(
      directory,
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      clock,
    );

    const message = makeMessage(CHILD, "once");
    expect(await delivery.route(message)).toBe("saved");
    directory.bind(CHILD, "conn-1");
    expect(await delivery.onRecipientConnected(CHILD)).toBe(1);
    await delivery.acknowledge(message.messageId);
    expect(await delivery.unacknowledgedCount(CHILD)).toBe(0);
    directory.unbind(CHILD);
    pushed.length = 0;
    directory.bind(CHILD, "conn-2");
    expect(await delivery.onRecipientConnected(CHILD)).toBe(0);
    expect(pushed).toEqual([]);
  });

  it("delivers live when recipient is already connected", async () => {
    const directory = new InMemoryLiveConnectionDirectory();
    const messages = new InMemoryMessageRepository();
    const clock = new FakeClock();
    const pushed: AgentMessage[] = [];
    const delivery = new StoreAndForwardDelivery(
      directory,
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      clock,
    );

    directory.bind(CHILD, "conn-child");
    const message = makeMessage(CHILD, "live");
    expect(await delivery.route(message)).toBe("delivered");
    expect(pushed).toEqual([message]);
    expect(await delivery.unacknowledgedCount(CHILD)).toBe(1);
  });

  it("pushLive does not persist", async () => {
    const directory = new InMemoryLiveConnectionDirectory();
    const messages = new InMemoryMessageRepository();
    const clock = new FakeClock();
    const pushed: AgentMessage[] = [];
    const delivery = new StoreAndForwardDelivery(
      directory,
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      clock,
    );

    const message = makeMessage(CHILD, "pre-saved");
    expect(delivery.pushLive(message)).toBe(false);
    directory.bind(CHILD, "conn-child");
    expect(delivery.pushLive(message)).toBe(true);
    expect(pushed).toEqual([message]);
    expect(await messages.findById(message.messageId)).toBeNull();
  });

  it("does not double-push when live send races register replay", async () => {
    const directory = new InMemoryLiveConnectionDirectory();
    const messages = new InMemoryMessageRepository();
    const clock = new FakeClock();
    const pushed: AgentMessage[] = [];
    const delivery = new StoreAndForwardDelivery(
      directory,
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      clock,
    );

    const message = makeMessage(CHILD, "race");
    expect(await delivery.route(message)).toBe("saved");
    directory.bind(CHILD, "conn-child");
    expect(delivery.pushLive(message)).toBe(true);
    expect(await delivery.onRecipientConnected(CHILD)).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.messageId).toBe(message.messageId);
  });

  it("replays unacked again after disconnect clears push state", async () => {
    const directory = new InMemoryLiveConnectionDirectory();
    const messages = new InMemoryMessageRepository();
    const clock = new FakeClock();
    const pushed: AgentMessage[] = [];
    const delivery = new StoreAndForwardDelivery(
      directory,
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      clock,
    );

    const message = makeMessage(CHILD, "retry");
    expect(await delivery.route(message)).toBe("saved");
    directory.bind(CHILD, "conn-1");
    expect(await delivery.onRecipientConnected(CHILD)).toBe(1);
    delivery.clearConnectionPushState("conn-1");
    directory.unbind(CHILD);
    pushed.length = 0;
    directory.bind(CHILD, "conn-2");
    expect(await delivery.onRecipientConnected(CHILD)).toBe(1);
    expect(pushed).toHaveLength(1);
  });
});
