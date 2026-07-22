import type { DatabaseSync } from "node:sqlite";

import type {
  AgentMessage,
  MessageDeliveryMode,
  MessageSender,
  MessageStatus,
  MessageType,
  MessageUrgency,
  StoredMessage,
} from "@contracts/messages";
import {
  parseAgentId,
  parseMessageId,
  parseProjectId,
  parseRunId,
  parseTaskId,
} from "@contracts/ids";
import type { MessageRepository } from "@contracts/ports/message-repository";

interface MessageRow {
  message_id: string;
  idempotency_key: string;
  correlation_id: string | null;
  causation_id: string | null;
  task_id: string | null;
  run_id: string | null;
  expires_at: string | null;
  project_id: string;
  from_agent: string;
  to_agent: string;
  type: string;
  requested_delivery: string;
  urgency: string;
  expects_reply: number;
  sender_agent_id: string | null;
  body_json: string;
  status: string;
  delivered_at: string | null;
  acknowledged_at: string | null;
  created_at: string;
}

function rowToStored(row: MessageRow): StoredMessage {
  const body = JSON.parse(row.body_json) as AgentMessage["body"];
  const message: AgentMessage = {
    schemaVersion: 1,
    messageId: parseMessageId(row.message_id),
    idempotencyKey: row.idempotency_key,
    correlationId: row.correlation_id ?? row.message_id,
    projectId: parseProjectId(row.project_id),
    from: row.from_agent as MessageSender,
    to: parseAgentId(row.to_agent),
    type: row.type as MessageType,
    requestedDelivery: row.requested_delivery as MessageDeliveryMode,
    urgency: row.urgency as MessageUrgency,
    expectsReply: row.expects_reply === 1,
    body,
    createdAt: row.created_at,
  };
  if (row.causation_id) message.causationId = row.causation_id;
  if (row.sender_agent_id) message.senderAgentId = parseAgentId(row.sender_agent_id);
  if (row.task_id) message.taskId = parseTaskId(row.task_id);
  if (row.run_id) message.runId = parseRunId(row.run_id);
  return {
    message,
    status: row.status as MessageStatus,
    deliveredAt: row.delivered_at,
    acknowledgedAt: row.acknowledged_at,
  };
}

export class SqliteMessageRepository implements MessageRepository {
  constructor(private readonly db: DatabaseSync) {}

  async save(stored: StoredMessage): Promise<void> {
    const m = stored.message;
    this.db
      .prepare(
        `INSERT INTO messages (
          message_id, idempotency_key, correlation_id, causation_id, task_id, run_id,
          expires_at, project_id,
          from_agent, to_agent, type, requested_delivery, urgency, expects_reply,
          sender_agent_id, body_json, status, delivered_at, acknowledged_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.messageId,
        m.idempotencyKey,
        m.correlationId ?? null,
        m.causationId ?? null,
        m.taskId ?? null,
        m.runId ?? null,
        m.expiresAt ?? null,
        m.projectId,
        m.from,
        m.to,
        m.type,
        m.requestedDelivery,
        m.urgency,
        m.expectsReply ? 1 : 0,
        m.senderAgentId ?? null,
        JSON.stringify(m.body),
        stored.status,
        stored.deliveredAt,
        stored.acknowledgedAt,
        m.createdAt,
      );
  }

  async findById(messageId: StoredMessage["message"]["messageId"]): Promise<StoredMessage | null> {
    const row = this.db
      .prepare(`SELECT * FROM messages WHERE message_id = ?`)
      .get(messageId) as unknown as MessageRow | undefined;
    return row ? rowToStored(row) : null;
  }

  async findByRecipient(to: StoredMessage["message"]["to"]): Promise<StoredMessage[]> {
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE to_agent = ? ORDER BY created_at ASC`)
      .all(to) as unknown as MessageRow[];
    return rows.map(rowToStored);
  }

  async findUnacknowledged(to: StoredMessage["message"]["to"]): Promise<StoredMessage[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE to_agent = ? AND acknowledged_at IS NULL ORDER BY created_at ASC`,
      )
      .all(to) as unknown as MessageRow[];
    return rows.map(rowToStored);
  }

  async markAcknowledged(
    messageId: StoredMessage["message"]["messageId"],
    at: string,
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE messages SET status = 'acknowledged', acknowledged_at = ? WHERE message_id = ?`,
      )
      .run(at, messageId);
  }

  async isDuplicateKey(key: string): Promise<boolean> {
    const row = this.db.prepare(`SELECT 1 AS found FROM message_keys WHERE key = ?`).get(key) as
      { found: number } | undefined;
    return row !== undefined;
  }

  async recordKey(key: string): Promise<void> {
    this.db
      .prepare(`INSERT OR IGNORE INTO message_keys (key, created_at) VALUES (?, ?)`)
      .run(key, new Date().toISOString());
  }
}
