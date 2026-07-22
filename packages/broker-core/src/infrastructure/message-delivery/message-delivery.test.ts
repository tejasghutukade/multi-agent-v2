import { describe, expect, it } from "vitest";

import { parseAgentId, parseMessageId, parseProjectId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";

import { InMemoryLiveConnectionDirectory } from "./in-memory-live-connection-directory.js";
import { InMemoryMessageDelivery } from "./in-memory-message-delivery.js";

const PROJECT = parseProjectId("demo");
const ORCH = parseAgentId("demo:orchestrator");
const CHILD = parseAgentId("demo:reviewer:1");

function makeMessage(to: string, text: string): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(`msg-${text}`),
    idempotencyKey: `idem-${text}`,
    correlationId: "corr-1",
    projectId: PROJECT,
    from: ORCH,
    to: parseAgentId(to),
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text },
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("InMemoryMessageDelivery", () => {
  it("delivers to a bound live connection", () => {
    const directory = new InMemoryLiveConnectionDirectory();
    const delivered: AgentMessage[] = [];
    const delivery = new InMemoryMessageDelivery(directory, (_connectionId, message) => {
      delivered.push(message);
      return true;
    });

    directory.bind(CHILD, "conn-child");
    const message = makeMessage(String(CHILD), "hello");
    expect(delivery.deliver(message)).toBe("delivered");
    expect(delivered).toEqual([message]);
  });

  it("queues when recipient is offline and flushes on bind", () => {
    const directory = new InMemoryLiveConnectionDirectory();
    const delivered: AgentMessage[] = [];
    const delivery = new InMemoryMessageDelivery(directory, (_connectionId, message) => {
      delivered.push(message);
      return true;
    });

    const message = makeMessage(String(CHILD), "queued");
    expect(delivery.deliver(message)).toBe("queued");
    expect(delivery.pendingCount(CHILD)).toBe(1);
    expect(delivered).toEqual([]);

    directory.bind(CHILD, "conn-child");
    expect(delivery.flushPending(CHILD)).toBe(1);
    expect(delivered).toEqual([message]);
    expect(delivery.pendingCount(CHILD)).toBe(0);
  });

  it("re-queues when the sink write fails", () => {
    const directory = new InMemoryLiveConnectionDirectory();
    const delivery = new InMemoryMessageDelivery(directory, () => false);

    directory.bind(CHILD, "conn-child");
    const message = makeMessage(String(CHILD), "retry");
    expect(delivery.deliver(message)).toBe("queued");
    expect(delivery.pendingCount(CHILD)).toBe(1);
  });
});
