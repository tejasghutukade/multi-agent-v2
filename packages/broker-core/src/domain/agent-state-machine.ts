import type { AgentStatus } from "@contracts/agents";
import { InvalidStateTransitionError } from "@contracts/errors";

/**
 * Authoritative agent lifecycle state machine (blueprint §7.1, M5 §24/§25).
 *
 * M5 transitions layered on top of the base spawn lifecycle:
 *   - Graceful release:  working/idle/settling/ready -> draining -> terminated
 *   - A connected-but-idle (ready) agent that completes its task and is released
 *     settles directly (ready -> settled) before termination.
 *   - Forced release:    any live state -> terminated (no settle step)
 *   - Reconnect:         disconnected -> starting|connecting|ready|idle|working
 *
 * Status authority stays on structured Pi lifecycle events (§26); this table
 * is the single guard every status write must pass through.
 */
const AGENT_TRANSITIONS: Record<AgentStatus, readonly AgentStatus[]> = {
  allocated: ["starting", "disconnected", "terminated"],
  starting: ["connecting", "failed", "disconnected", "terminated"],
  connecting: ["ready", "failed", "disconnected", "terminated"],
  ready: ["idle", "settled", "disconnected", "draining", "terminated"],
  idle: ["working", "draining", "disconnected", "release-pending", "terminated"],
  working: ["settling", "idle", "draining", "failed", "disconnected", "settled", "terminated"],
  settling: ["settled", "idle", "working", "draining", "failed", "disconnected", "terminated"],
  settled: ["release-pending", "idle", "working", "disconnected", "terminated"],
  "release-pending": ["terminated", "failed", "disconnected"],
  // Graceful release (M5-1, blueprint §17.3): once draining, the agent
  // finishes its active run and reports settling/settled before termination.
  draining: ["settling", "settled", "terminated", "failed", "disconnected"],
  // Reconnect: a disconnected agent re-establishes a connection and returns to
  // a live state. Forced termination of a disconnected agent is also allowed.
  disconnected: ["starting", "connecting", "ready", "idle", "working", "failed", "terminated"],
  failed: ["terminated"],
  terminated: [],
};

/** Live states that may be force-terminated or drained. */
export const AGENT_LIVE_STATUSES: readonly AgentStatus[] = [
  "allocated",
  "starting",
  "connecting",
  "ready",
  "idle",
  "working",
  "settling",
  "settled",
  "release-pending",
  "draining",
];

/** States a graceful `draining` release can be initiated from. */
export const AGENT_DRAINABLE_STATUSES: readonly AgentStatus[] = [
  "ready",
  "idle",
  "working",
  "settling",
];

export function canTransitionAgent(from: AgentStatus, to: AgentStatus): boolean {
  return AGENT_TRANSITIONS[from].includes(to);
}

/**
 * Apply a status transition, validating it against the state machine.
 * A same-status write is a no-op (idempotent heartbeat/release) and never
 * throws. Illegal transitions reject with InvalidStateTransitionError.
 */
export function transitionAgent(from: AgentStatus, to: AgentStatus): AgentStatus {
  if (from === to) return to;
  if (!canTransitionAgent(from, to)) {
    throw new InvalidStateTransitionError(from, to);
  }
  return to;
}

// --- M5 transition guards -------------------------------------------------

/** Graceful release: working/idle/settling/ready may begin draining. */
export function canDrain(from: AgentStatus): boolean {
  return AGENT_DRAINABLE_STATUSES.includes(from);
}

/** Forced release: any live (non-terminal, non-disconnected) state may terminate. */
export function canForceTerminate(from: AgentStatus): boolean {
  if (from === "terminated" || from === "failed") return false;
  return canTransitionAgent(from, "terminated");
}

/** Reconnect: only a disconnected agent may re-establish a live connection. */
export function canReconnect(from: AgentStatus): boolean {
  return from === "disconnected";
}

export const AGENT_TERMINAL_STATUSES: readonly AgentStatus[] = ["terminated"];
