import { describe, expect, it } from "vitest";
import { parseAgentId, parseMessageId, parseProjectId } from "@contracts/ids";
import { MessageDeliveryRejectedError } from "@contracts/errors";
import { isAgentActive, normalizeOutboundMessage } from "./message-normalization";
import type { AgentMessage } from "@contracts/messages";

const PROJECT_ID = parseProjectId("m2n");
const TO = parseAgentId("m2n:reviewer:abc12345");

function msg(overrides: Partial<AgentMessage>): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId("msg-test"),
    idempotencyKey: "idem-test",
    correlationId: "corr-test",
    projectId: PROJECT_ID,
    from: parseAgentId("orchestrator"),
    to: TO,
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text: "do the thing" },
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("isAgentActive", () => {
  it("treats working/ready/starting as active", () => {
    expect(isAgentActive("working")).toBe(true);
    expect(isAgentActive("ready")).toBe(true);
    expect(isAgentActive("starting")).toBe(true);
    expect(isAgentActive("settling")).toBe(true);
  });

  it("treats idle/settled/terminated as inactive (no active turn)", () => {
    expect(isAgentActive("idle")).toBe(false);
    expect(isAgentActive("settled")).toBe(false);
    expect(isAgentActive("terminated")).toBe(false);
    expect(isAgentActive("disconnected")).toBe(false);
    expect(isAgentActive("failed")).toBe(false);
  });
});

describe("normalizeOutboundMessage", () => {
  it("passes a steer to an active agent through unchanged", () => {
    const out = normalizeOutboundMessage(
      msg({ requestedDelivery: "steer" }),
      "working",
    );
    expect(out.requestedDelivery).toBe("steer");
  });

  it("reinterprets an owner (human) steer to an idle agent as a fresh turn", () => {
    const out = normalizeOutboundMessage(
      msg({ from: "human", requestedDelivery: "steer" }),
      "idle",
    );
    expect(out.requestedDelivery).toBe("nextTurn");
  });

  it("rejects a non-human steer to an idle agent (no active turn)", () => {
    expect(() =>
      normalizeOutboundMessage(msg({ requestedDelivery: "steer" }), "idle"),
    ).toThrow(MessageDeliveryRejectedError);
  });

  it("turns an owner message to an idle agent into a fresh turn", () => {
    const out = normalizeOutboundMessage(msg({ from: "human" }), "idle");
    expect(out.requestedDelivery).toBe("nextTurn");
  });

  it("turns an owner message to an active agent into a steer (redirect)", () => {
    const out = normalizeOutboundMessage(msg({ from: "human" }), "working");
    expect(out.requestedDelivery).toBe("steer");
  });

  it("leaves explicit non-steer deliveries from the orchestrator unchanged", () => {
    const out = normalizeOutboundMessage(msg({ requestedDelivery: "nextTurn" }), "idle");
    expect(out.requestedDelivery).toBe("nextTurn");
    const follow = normalizeOutboundMessage(msg({ requestedDelivery: "followUp" }), "working");
    expect(follow.requestedDelivery).toBe("followUp");
  });
});
