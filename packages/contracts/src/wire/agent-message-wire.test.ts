import { describe, expect, it } from "vitest";

import { parseAgentId, parseProjectId } from "../ids";
import {
  AGENT_MESSAGE_NOTIFICATION_TYPE,
  draftAgentMessage,
  parseAgentMessageNotification,
  parseSendAgentMessageRequest,
  serializeAgentMessageNotification,
  serializeSendAgentMessageRequest,
  withTrustedSender,
} from "./agent-message-wire";

const PROJECT = parseProjectId("demo");
const FROM = parseAgentId("demo:orchestrator");
const TO = parseAgentId("demo:reviewer:1");

describe("agent-message-wire", () => {
  it("round-trips a full AgentMessage on send and receive", () => {
    const message = draftAgentMessage({
      projectId: PROJECT,
      from: FROM,
      to: TO,
      text: "hello",
    });

    const requestLine = serializeSendAgentMessageRequest("req-1", message).trim();
    const request = parseSendAgentMessageRequest(requestLine);
    expect(request.id).toBe("req-1");
    expect(request.message.body.text).toBe("hello");
    expect(request.message.schemaVersion).toBe(1);

    const trusted = withTrustedSender(request.message, FROM);
    const notifyLine = serializeAgentMessageNotification(trusted).trim();
    const received = parseAgentMessageNotification(notifyLine);
    expect(received).toEqual(trusted);
    expect(received.to).toBe(TO);
  });

  it("rejects a notification without the contract type", () => {
    expect(() =>
      parseAgentMessageNotification(JSON.stringify({ type: "wrong", message: {} })),
    ).toThrow(/expected type/);
  });

  it("uses the same type constant on the wire", () => {
    const message = draftAgentMessage({ projectId: PROJECT, from: FROM, to: TO, text: "x" });
    const line = serializeAgentMessageNotification(message).trim();
    const parsed = JSON.parse(line) as { type: string };
    expect(parsed.type).toBe(AGENT_MESSAGE_NOTIFICATION_TYPE);
  });
});
