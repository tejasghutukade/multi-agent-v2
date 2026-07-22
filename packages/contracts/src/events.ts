import type { AgentId, ArtifactId, ProjectId, RunId, TaskId } from "./ids";
import type { ExternalReference } from "./ports/broker-client";

export interface SystemEvent {
  eventId: string;
  sequence: number;
  projectId: ProjectId;
  agentId?: AgentId;
  taskId?: TaskId;
  runId?: RunId;
  type: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}

export const EventType = {
  AgentAllocated: "agent.allocated",
  AgentRegistered: "agent.registered",
  AgentStatusChanged: "agent.status_changed",
  AgentDisconnected: "agent.disconnected",
  AgentReconnected: "agent.reconnected",
  AgentTerminated: "agent.terminated",
  OrchestratorLeaseAcquired: "orchestrator.lease.acquired",
  OrchestratorLeaseReleased: "orchestrator.lease.released",
  OrchestratorLeaseConflict: "orchestrator.lease.conflict",
  /** Fencing token incremented (takeover or expired-lease reacquire), fencing the prior holder. (M5-7 §20.4) */
  OrchestratorLeaseTokenRotated: "orchestrator.lease.token_rotated",
  /** A privileged command was rejected because its fencing token was stale/unknown. (M5-7 §20.4) */
  CommandRejected: "command.rejected",
  /** A control-plane violation was rejected (WB-0033, §21): impersonation, claimed agent ID, privileged message from a specialist, or replay. */
  ControlPlaneViolation: "control-plane.violation",
  MessageAccepted: "message.accepted",
  MessageDelivered: "message.delivered",
  MessageAcknowledged: "message.acknowledged",
  ArtifactAttestation: "artifact.attestation",
  ArtifactVerificationFailed: "artifact.verification_failed",
  ArtifactScopeViolation: "artifact.scope_violation",
  // M5-1 graceful release lifecycle events (blueprint §17.3, §22 observability).
  AgentDraining: "agent.draining",
  AgentSettled: "agent.settled",
  ReleaseResultPublished: "release.result_published",
  ReleasePaneClosed: "release.pane_closed",
  ReleaseCompleted: "release.completed",
  ReleaseFailed: "release.failed",
  // M5-4 (blueprint §20.3) broker restart recovery.
  BrokerRestarted: "broker.restarted",
  RunLost: "run.lost",
  TaskOrphaned: "task.orphaned",
  // M5-6 (blueprint §24) task retry after lost runs. Every retry of an
  // orphaned task emits a structured event so the recovery is observable
  // (blueprint §22 observability): the scheduling of a new run, the idempotent
  // reuse of valid prior artifacts (M4-2), confirmation that partial outputs
  // were preserved (M4-4), and the budget-exhausted failure.
  TaskRetryScheduled: "task.retry.scheduled",
  TaskRetryReused: "task.retry.reused",
  TaskRetryPartialPreserved: "task.retry.partial_preserved",
  TaskRetryExhausted: "task.retry.exhausted",
  // M6R-5 (blueprint §22) run-lifecycle events surfaced for subscription:
  // a run beginning, progressing through settling, reaching a terminal
  // outcome, or the agent settling the run. These mirror the run state
  // machine and let subscribers trace a run end-to-end without reading the
  // internal registry.
  RunStarted: "run.started",
  RunSettling: "run.settling",
  RunSettled: "run.settled",
  RunCompleted: "run.completed",
  RunFailed: "run.failed",
  // Artifact published by a run (M4 artifact manifest) — observable so a
  // subscriber can track deliverables without the internal artifact store.
  ArtifactPublished: "artifact.published",
  // Runtime failure (the spawned Pi process died/aborted unexpectedly).
  RuntimeFailed: "runtime.failed",
  // A requested surface (cmux pane) could not be provided.
  SurfaceMissing: "surface.missing",
  // M7-3 (WB-0048): a single task-level terminal event, emitted once when a
  // `TaskRecord` reaches its final terminal state (completed/failed/cancelled).
  // Distinct from run-level `RunResult` publication (M6R-4): it REFERENCES the
  // persisted final result (via `finalRunId`) rather than copying it. Generic
  // and non-workboard-specific (mirrors the `RunResult` vocabulary); consumers
  // retrieve result details through the public broker API (M6R-5). Delivered
  // through the M6R-5 broker event-subscription boundary.
  TaskTerminal: "task.terminal",
} as const;

export type EventTypeName = (typeof EventType)[keyof typeof EventType];

/**
 * M6-2 (WB-0032, blueprint §14.1 / §22): structured payload for the broker
 * message lifecycle events (`MessageAccepted` / `MessageDelivered` /
 * `MessageAcknowledged`).
 *
 * Every message event carries enough tracing metadata to reconstruct the full
 * correlation/causation chain after a broker restart (SQLite + the existing
 * audit event stream): the message id, its correlation id, the id of the
 * message that caused it (`causationId` — null for a root message), the sender
 * and recipient agent ids, the message type, and whether a reply was expected.
 * `worktree` and `branch` are enriched from the *originating agent's* session
 * context (its active workspace), never from the message body, so a reply is
 * traceable to the asker's run/branch and a message to the run that produced
 * it.
 *
 * All fields are optional on the wire so the addition is backward-compatible
 * for socket clients that still decode only `messageId` (the pre-WB-0032 shape).
 * The helper {@link makeMessageLifecyclePayload} fills every field the broker
 * can resolve at send/acknowledge time.
 */
export interface MessageLifecyclePayload {
  /** The persisted message id (always present; matches the pre-WB-0032 shape). */
  messageId: string;
  /** M6-2: the message's correlation id (groups a question + its replies). */
  correlationId?: string;
  /** M6-2: the id of the message that caused this one; null/absent for a root. */
  causationId?: string | null;
  /** M6-2: the sending agent id (the authenticated principal for agent sends). */
  senderAgentId?: string;
  /** M6-2: the receiving agent id (the message `to`). */
  recipientAgentId?: string;
  /** M6-2: the message `type` (e.g. `question` | `reply`). */
  messageType?: string;
  /** M6-2: whether a reply was expected (preserve expectsReply; see M6-1). */
  expectsReply?: boolean;
  /** M6-2: the originating agent's active workspace path (enriched, not trusted). */
  worktree?: string | null;
  /** M6-2: the originating agent's branch / base ref (enriched, not trusted). */
  branch?: string | null;
  /** M6-2: the originating agent's active task id, when known. */
  taskId?: string | null;
  /** M6-2: the originating agent's active run id, when known. */
  runId?: string | null;
  /** Free-form reason (e.g. `unknown recipient` on a rejected delivery). */
  reason?: string;
}

/**
 * Build a fully-resolved {@link MessageLifecyclePayload} from the message and
 * the originating agent's resolved workspace context. `worktree`/`branch` are
 * derived from the originating agent's session (its active workspace), never
 * from the message body, so they cannot be forged by a caller.
 */
export function makeMessageLifecyclePayload(params: {
  message: {
    messageId: string;
    correlationId: string;
    causationId?: string;
    senderAgentId?: string;
    to: string;
    type: string;
    expectsReply: boolean;
    taskId?: string;
    runId?: string;
  };
  recipientAgentId?: string;
  worktree?: string | null;
  branch?: string | null;
}): MessageLifecyclePayload {
  const payload: MessageLifecyclePayload = {
    messageId: params.message.messageId,
    correlationId: params.message.correlationId,
    causationId: params.message.causationId ?? null,
    recipientAgentId: params.recipientAgentId ?? params.message.to,
    messageType: params.message.type,
    expectsReply: params.message.expectsReply,
    worktree: params.worktree ?? null,
    branch: params.branch ?? null,
    taskId: params.message.taskId ?? null,
    runId: params.message.runId ?? null,
  };
  // exactOptionalPropertyTypes: only set the optional field when it has a value.
  if (params.message.senderAgentId !== undefined) {
    payload.senderAgentId = params.message.senderAgentId;
  }
  return payload;
}

/**
 * M7-3 (WB-0048): the structured payload of the single task-level terminal
 * event (`EventType.TaskTerminal`, `task.terminal`).
 *
 * Emitted exactly once when a `TaskRecord` reaches its final terminal state
 * (`completed` | `failed` | `cancelled`). It is intentionally DISTINCT from the
 * run-level `RunResult` publication (M6R-4): the event REFERENCES the persisted
 * final result (via `finalRunId`) instead of copying it, so subscribers retrieve
 * full result details through the public broker API (M6R-5).
 *
 * The payload mirrors the generic `RunResult` vocabulary (`outcome`, `summary`,
 * `artifactIds`) so any external orchestrator — scheduler (M7-4, WB-0049),
 * pi-workboard via `BrokerClient` — can consume it without broker internals and
 * without any workboard-specific stage/ticket/approval/review fields.
 *
 * Semantics:
 *  - a failed run that will be RETRIED does NOT emit this event (retries remain
 *    in flight; only the final terminal transition does);
 *  - a settled agent does NOT auto-emit; a `RunResult` publication does NOT mean
 *    terminal while retries remain;
 *  - the logical transition happens once; transport may redeliver (consumers
 *    dedupe via `eventId`/`sequence`/envelope identity) and a broker restart
 *    must not create a second logical terminal transition.
 */
export interface TaskTerminalEvent {
  /** The task that reached its final terminal state. */
  taskId: TaskId;
  /** The task's final terminal status (M7-1 `TaskStatus` terminal values). */
  terminalStatus: "completed" | "failed" | "cancelled";
  /** Generic outcome vocabulary, mirrored from `RunResult` (never workboard-specific). */
  outcome: "completed" | "partial" | "failed";
  /** Human-readable summary of the final terminal result. */
  summary: string;
  /** Artifact ids produced by the (final) run leading to terminal state. */
  artifactIds: ArtifactId[];
  /** All run ids associated with the task's execution history (for traceability). */
  runIds: RunId[];
  /** The run id of the final/persisted result this event references. */
  finalRunId?: RunId;
  /** Optional opaque external correlation reference (reuses M6R-1 ExternalReference). */
  externalReference?: ExternalReference;
}

/**
 * Build a {@link TaskTerminalEvent} payload. `runIds` is the full execution
 * history; `finalRunId` is the single run whose persisted `RunResult` (M6R-4)
 * this event references. All collections are required and explicit so the
 * emitted payload is fully structured (never free-form).
 */
export function makeTaskTerminalPayload(params: TaskTerminalEvent): TaskTerminalEvent {
  return {
    taskId: params.taskId,
    terminalStatus: params.terminalStatus,
    outcome: params.outcome,
    summary: params.summary,
    artifactIds: params.artifactIds,
    runIds: params.runIds,
    ...(params.finalRunId !== undefined ? { finalRunId: params.finalRunId } : {}),
    ...(params.externalReference !== undefined
      ? { externalReference: params.externalReference }
      : {}),
  };
}
