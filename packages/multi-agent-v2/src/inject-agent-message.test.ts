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

  it("rework-requested notify includes targetStage and orch rework footer", () => {
    const text = formatInboundAgentMessage(
      fakeMessage({
        from: parseAgentId("worker"),
        type: "progress",
        body: {
          text: "needs rework",
          metadata: {
            kind: "run_result_notify",
            outcome: "partial",
            summary: "needs rework",
            taskId: "task-1",
            runId: "run-1",
            artifactIds: ["art-1"],
            data: {
              kind: "rework-requested",
              targetStage: "scout",
              feedback: "need more paths",
            },
          },
        },
      }),
    );
    expect(text).toContain("artifactIds:");
    expect(text).toContain("data:");
    expect(text).toContain("targetStage");
    expect(text).toContain("scout");
    expect(text).toMatch(/send_task/i);
    expect(text).toMatch(/do not (advance|release)/i);
    expect(text).not.toMatch(/board owns/i);
  });

  it("needs-prior-stage notify shows data and board-owned note without orch rework footer", () => {
    const text = formatInboundAgentMessage(
      fakeMessage({
        from: parseAgentId("reviewer"),
        type: "progress",
        body: {
          text: "upstream insufficient",
          metadata: {
            kind: "run_result_notify",
            outcome: "partial",
            summary: "upstream insufficient",
            taskId: "task-2",
            runId: "run-2",
            data: {
              kind: "needs-prior-stage",
              targetPersona: "worker",
              feedback: "patch incomplete",
            },
          },
        },
      }),
    );
    expect(text).toContain("data:");
    expect(text).toContain("needs-prior-stage");
    expect(text).toContain("targetPersona");
    expect(text).toContain("worker");
    expect(text).toMatch(/board owns/i);
    expect(text).not.toMatch(/send_task.*targetStage|do not (advance|release)/i);
  });

  it("completed + stage-manifest includes data JSON and no rework footer", () => {
    const text = formatInboundAgentMessage(
      fakeMessage({
        from: parseAgentId("scout"),
        type: "progress",
        body: {
          text: "scout done",
          metadata: {
            kind: "run_result_notify",
            outcome: "completed",
            summary: "scout done",
            taskId: "task-3",
            runId: "run-3",
            artifactIds: ["art-report"],
            data: {
              kind: "stage-manifest",
              keyPaths: ["src/foo.ts"],
              openQuestions: ["scope of bar?"],
            },
          },
        },
      }),
    );
    expect(text).toContain("artifactIds:");
    expect(text).toContain('"art-report"');
    expect(text).toContain("data:");
    expect(text).toContain("stage-manifest");
    expect(text).toContain("src/foo.ts");
    expect(text).not.toMatch(/send_task/i);
    expect(text).not.toMatch(/do not (advance|release)/i);
    expect(text).not.toMatch(/board owns/i);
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
