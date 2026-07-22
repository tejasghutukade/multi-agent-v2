import { describe, expect, it } from "vitest";

import { parseAgentId, parseMessageId, parseProjectId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import { createAgentRoutingPolicy } from "../infrastructure/messaging-policy/agent-routing-policy.js";
import { FakeClock } from "../infrastructure/in-memory/fake-clock.js";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository.js";
import { PolicyGatedClientMessageDeliveryService } from "./policy-gated-client-message-delivery-service.js";

const PROJECT = parseProjectId("demo");
const ORCH = parseAgentId("demo:orchestrator");
const REVIEWER = parseAgentId("demo:reviewer:1");
const CODER = parseAgentId("demo:coder:1");

function makeMessage(from: typeof ORCH, to: typeof REVIEWER, text: string): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(`msg-${text}`),
    idempotencyKey: `idem-${text}`,
    correlationId: "c1",
    projectId: PROJECT,
    from,
    to,
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text },
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("PolicyGatedClientMessageDeliveryService", () => {
  const canDeliver = createAgentRoutingPolicy([
    [String(ORCH), String(REVIEWER)],
    [String(REVIEWER), String(CODER)],
  ]);

  it("returns a structured rejection receipt when the pair is not allowed", async () => {
    const service = new PolicyGatedClientMessageDeliveryService(
      new InMemoryMessageRepository(),
      () => true,
      new FakeClock(),
      canDeliver,
    );

    const result = await service.deliver(makeMessage(CODER, REVIEWER, "blocked"));
    expect(result).toEqual({
      ok: false,
      receipt: {
        messageId: parseMessageId("msg-blocked"),
        status: "rejected",
        reason: "PAIR_NOT_ALLOWED",
      },
    });
  });

  it("saves allowed messages while the recipient is offline", async () => {
    const messages = new InMemoryMessageRepository();
    const pushed: AgentMessage[] = [];
    const service = new PolicyGatedClientMessageDeliveryService(
      messages,
      (_connectionId, message) => {
        pushed.push(message);
        return true;
      },
      new FakeClock(),
      canDeliver,
    );

    const result = await service.deliver(makeMessage(ORCH, REVIEWER, "waiting"));
    expect(result).toEqual({ ok: true, delivery: "saved" });
    expect(pushed).toEqual([]);

    expect(await service.onClientConnected(REVIEWER, "conn-1")).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.body.text).toBe("waiting");
  });

  it("does not persist denied messages", async () => {
    const messages = new InMemoryMessageRepository();
    const service = new PolicyGatedClientMessageDeliveryService(
      messages,
      () => true,
      new FakeClock(),
      canDeliver,
    );

    await service.deliver(makeMessage(CODER, REVIEWER, "blocked"));
    expect(await messages.findUnacknowledged(REVIEWER)).toEqual([]);
  });
});
