import { z } from "zod";

import type { AgentId, ArtifactId, MessageId, ProjectId, RunId, TaskId } from "./ids";
import { MessageValidationError } from "./errors";
import type { AgentStatus } from "./agents";

export type MessageType =
  "task" | "instruction" | "question" | "reply" | "progress" | "artifact" | "control";

export type MessageDeliveryMode = "steer" | "followUp" | "nextTurn";
export type MessageUrgency = "normal" | "high";
export type MessageStatus =
  "accepted" | "queued" | "delivered" | "acknowledged" | "expired" | "rejected";

export type MessageSender = AgentId | "human" | "system";

export interface AgentMessage {
  schemaVersion: 1;
  messageId: MessageId;
  idempotencyKey: string;
  correlationId: string;
  causationId?: string;
  projectId: ProjectId;
  taskId?: TaskId;
  runId?: RunId;
  from: MessageSender;
  to: AgentId;
  /**
   * M6-1 (WB-0030): the asking specialist's agent id for a direct question/
   * reply exchange. For a `question` it equals `from` (who asked). For a
   * `reply` it equals the originating question's `from`, so the asking
   * specialist can discover replies routed back to them. The broker derives
   * this from the authenticated sender / originating question — it is never
   * trusted from the caller (defense against forged reply destinations).
   */
  senderAgentId?: AgentId;
  type: MessageType;
  requestedDelivery: MessageDeliveryMode;
  urgency: MessageUrgency;
  expectsReply: boolean;
  expiresAt?: string;
  body: {
    text: string;
    artifactIds?: ArtifactId[];
    metadata?: Record<string, unknown>;
  };
  createdAt: string;
}

export interface MessageReceipt {
  messageId: MessageId;
  status: "delivered" | "queued" | "duplicate" | "rejected";
  normalizedDelivery?: MessageDeliveryMode;
  recipientStatus?: AgentStatus;
  /**
   * Stable machine-readable reason for a `rejected` receipt. M6-0 policy
   * denials use a {@link MessagingDenyReason}; M6-1 (WB-0030) reply routing
   * rejections use a {@link ReplyRoutingDenyReason}; transport rejections use
   * free-form strings such as "unknown recipient". Left as `string` so the
   * receipt can carry either code family without coupling the port to both.
   */
  reason?: string;
}

/**
 * M6-1 (WB-0030): stable reason codes for a `reply` rejected by the broker's
 * question/reply routing validation. The reply is explicitly constructed by
 * the caller; the broker validates it against the originating question and
 * rejects forged or mismatched destinations. These codes are surfaced in
 * {@link MessageReceipt.reason} for external consumers.
 */
export type ReplyRoutingDenyReason =
  /** The reply has no `causationId` or it does not resolve to a `question`. */
  | "REPLY_TO_NON_QUESTION"
  /** The originating question did not flag `expectsReply`. */
  | "REPLY_TO_NON_REPLYING_QUESTION"
  /** The reply's `to` does not match the asking specialist (originating `from`). */
  | "REPLY_DESTINATION_MISMATCH";

export interface StoredMessage {
  message: AgentMessage;
  status: MessageStatus;
  deliveredAt: string | null;
  acknowledgedAt: string | null;
}

const agentMessageSchema = z.object({
  schemaVersion: z.literal(1),
  messageId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  correlationId: z.string().min(1),
  causationId: z.string().optional(),
  projectId: z.string().min(1),
  taskId: z.string().optional(),
  runId: z.string().optional(),
  from: z.union([z.literal("human"), z.literal("system"), z.string().min(1)]),
  to: z.string().min(1),
  senderAgentId: z.string().min(1).optional(),
  type: z.enum(["task", "instruction", "question", "reply", "progress", "artifact", "control"]),
  requestedDelivery: z.enum(["steer", "followUp", "nextTurn"]),
  urgency: z.enum(["normal", "high"]),
  expectsReply: z.boolean(),
  expiresAt: z.string().optional(),
  body: z.object({
    text: z.string(),
    artifactIds: z.array(z.string()).optional(),
    metadata: z.record(z.unknown()).optional(),
  }),
  createdAt: z.string().min(1),
});

export function parseAgentMessage(raw: unknown): AgentMessage {
  const result = agentMessageSchema.safeParse(raw);
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"} ${issue.message}`)
      .join("; ");
    throw new MessageValidationError(detail);
  }
  return result.data as AgentMessage;
}
