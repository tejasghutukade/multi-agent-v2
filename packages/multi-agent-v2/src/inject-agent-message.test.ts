import { describe, expect, it, vi } from "vitest";

import type { AgentMessage } from "@contracts/messages";
import { parseAgentId, parseMessageId, parseProjectId } from "@contracts/ids";

vi.mock("./ready-delay.js", () => ({
  sleep: async () => undefined,
  readyDelayMs: () => 0,
}));

import {
  formatInboundAgentMessage,
  IdleGatedInjectQueue,
  injectText,
} from "./inject-agent-message.js";

function fakeMessage(overrides: Partial<AgentMessage> = {}): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId("msg-1"),
    projectId: parseProjectId("proj"),
    from: parseAgentId("orch"),
    to: parseAgentId("scout"),
    type: "task",
    body: { text: "do the thing" },
    createdAt: new Date().toISOString(),
    idempotencyKey: "idem-1",
    correlationId: "corr-1",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    ...overrides,
  };
}

describe("formatInboundAgentMessage", () => {
  it("appends footer when provided", () => {
    const text = formatInboundAgentMessage(fakeMessage(), {
      kindLabel: "Task",
      footer: "call agent_publish_result",
    });
    expect(text).toContain("do the thing");
    expect(text).toContain("agent_publish_result");
    expect(text).toContain("[Task from");
  });
});

describe("injectText", () => {
  it("throws after exhausted already-processing retries", async () => {
    const pi = {
      sendUserMessage: vi.fn(() => {
        throw new Error("Agent is already processing a prompt");
      }),
    };
    await expect(injectText(pi as never, "hi", () => false)).rejects.toThrow(/already processing/i);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(3);
  });

  it("always passes deliverAs followUp when busy", async () => {
    const pi = {
      sendUserMessage: vi.fn(),
    };
    await injectText(pi as never, "hi", () => true);
    expect(pi.sendUserMessage).toHaveBeenCalledWith("hi", { deliverAs: "followUp" });
  });

  it("always passes deliverAs followUp when idle", async () => {
    const pi = {
      sendUserMessage: vi.fn(),
    };
    await injectText(pi as never, "hi", () => false);
    expect(pi.sendUserMessage).toHaveBeenCalledWith("hi", { deliverAs: "followUp" });
  });
});

describe("IdleGatedInjectQueue", () => {
  it("holds while busy and flushes on idle", async () => {
    const pi = {
      sendUserMessage: vi.fn(),
    };
    const queue = new IdleGatedInjectQueue(pi as never, "[test]");
    const acked: string[] = [];
    queue.markBusy();
    queue.enqueue({
      messageId: "msg-1",
      text: "task body",
      onSuccess: async () => {
        acked.push("msg-1");
      },
    });
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    await queue.markIdle();
    expect(pi.sendUserMessage).toHaveBeenCalledWith("task body", { deliverAs: "followUp" });
    expect(acked).toEqual(["msg-1"]);
  });

  it("ignores a second enqueue of the same messageId after inject", async () => {
    const pi = {
      sendUserMessage: vi.fn(),
    };
    const queue = new IdleGatedInjectQueue(pi as never, "[test]");
    const acked: string[] = [];
    queue.enqueue({
      messageId: "msg-1",
      text: "task body",
      onSuccess: async () => {
        acked.push("msg-1");
      },
    });
    await queue.markIdle();
    queue.enqueue({
      messageId: "msg-1",
      text: "task body again",
      onSuccess: async () => {
        acked.push("msg-1-again");
      },
    });
    await queue.markIdle();
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(acked).toEqual(["msg-1"]);
  });
});
