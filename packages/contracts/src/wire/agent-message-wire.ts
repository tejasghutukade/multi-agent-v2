import type { AgentId, MessageId, ProjectId } from "../ids";
import { parseMessageId } from "../ids";
import { MessageValidationError } from "../errors";
import type { AgentMessage, MessageDeliveryMode, MessageReceipt, MessageType } from "../messages";
import { parseAgentMessage } from "../messages";

/** Server → client push. Same {@link AgentMessage} shape as storage and delivery. */
export const AGENT_MESSAGE_NOTIFICATION_TYPE = "agent_message" as const;

/** Client → server send request carrying a full {@link AgentMessage}. */
export const SEND_AGENT_MESSAGE_REQUEST_TYPE = "send_agent_message" as const;

export type AgentMessageNotification = {
  type: typeof AGENT_MESSAGE_NOTIFICATION_TYPE;
  message: AgentMessage;
};

export type SendAgentMessageRequest = {
  id: string;
  type: typeof SEND_AGENT_MESSAGE_REQUEST_TYPE;
  message: AgentMessage;
};

export type SendAgentMessageResponse = {
  id: string;
  ok: boolean;
  delivery?: "delivered" | "saved" | "queued";
  message?: AgentMessage;
  receipt?: MessageReceipt;
  error?: string;
};

export function serializeAgentMessageNotification(message: AgentMessage): string {
  const envelope: AgentMessageNotification = {
    type: AGENT_MESSAGE_NOTIFICATION_TYPE,
    message,
  };
  return `${JSON.stringify(envelope)}\n`;
}

export function parseAgentMessageNotification(line: string): AgentMessage {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new MessageValidationError("notification is not valid JSON");
  }
  const envelope = raw as AgentMessageNotification;
  if (envelope?.type !== AGENT_MESSAGE_NOTIFICATION_TYPE) {
    throw new MessageValidationError(
      `expected type "${AGENT_MESSAGE_NOTIFICATION_TYPE}", got "${String((envelope as { type?: string })?.type)}"`,
    );
  }
  return parseAgentMessage(envelope.message);
}

export function serializeSendAgentMessageRequest(id: string, message: AgentMessage): string {
  const request: SendAgentMessageRequest = {
    id,
    type: SEND_AGENT_MESSAGE_REQUEST_TYPE,
    message,
  };
  return `${JSON.stringify(request)}\n`;
}

export function parseSendAgentMessageRequest(line: string): SendAgentMessageRequest {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new MessageValidationError("send request is not valid JSON");
  }
  const request = raw as SendAgentMessageRequest;
  if (request?.type !== SEND_AGENT_MESSAGE_REQUEST_TYPE) {
    throw new MessageValidationError(
      `expected type "${SEND_AGENT_MESSAGE_REQUEST_TYPE}", got "${String((request as { type?: string })?.type)}"`,
    );
  }
  if (!request.id || typeof request.id !== "string") {
    throw new MessageValidationError("send request id is required");
  }
  return {
    id: request.id,
    type: SEND_AGENT_MESSAGE_REQUEST_TYPE,
    message: parseAgentMessage(request.message),
  };
}

/** Apply the authenticated sender; never trust the wire `from` field on inbound sends. */
export function withTrustedSender(message: AgentMessage, from: AgentId): AgentMessage {
  return { ...message, from };
}

export function draftAgentMessage(params: {
  projectId: ProjectId;
  from: AgentId;
  to: AgentId;
  text: string;
  messageId?: MessageId;
  idempotencyKey?: string;
  correlationId?: string;
  type?: MessageType;
  requestedDelivery?: MessageDeliveryMode;
  createdAt?: string;
}): AgentMessage {
  const messageId = params.messageId ?? parseMessageId(`msg-${Date.now()}`);
  return {
    schemaVersion: 1,
    messageId,
    idempotencyKey: params.idempotencyKey ?? `idem-${String(messageId)}`,
    correlationId: params.correlationId ?? `corr-${String(messageId)}`,
    projectId: params.projectId,
    from: params.from,
    to: params.to,
    type: params.type ?? "instruction",
    requestedDelivery: params.requestedDelivery ?? "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text: params.text },
    createdAt: params.createdAt ?? new Date().toISOString(),
  };
}
