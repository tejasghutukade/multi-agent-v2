import type { AgentId, RunId } from "@contracts/ids";
import type { AgentStatus } from "@contracts/agents";
import type { RunStatus } from "@contracts/runs";
import { canTransitionAgent } from "../domain/agent-state-machine";
import { canTransitionRun } from "../domain/run-state-machine";

/**
 * M6R-3 (blueprint §9.3): the single, centralized bridge between real Pi
 * lifecycle events and the broker's agent/run state machines.
 *
 * The broker-connected extension (§9.3) forwards *structured* lifecycle events
 * only. This mapper is the one place that interprets them; delivery/extension
 * code never maps lifecycle, and the broker never infers state from terminal
 * or process output. Every transition is validated by the existing state
 * machines, which remain the authority on legality.
 *
 * Invariant (preserves WB-0037): agent settling/settling does NOT complete the
 * run. The run reaches a terminal `succeeded`/`failed` only via an explicit
 * structured result event (M6R-4), never because the agent settled.
 */

/** Structured lifecycle events the §9.3 extension forwards to the broker. */
export type LifecycleEventType =
  | "session.initialized"
  | "agent.ready"
  | "agent.idle"
  | "run.started"
  | "run.working"
  | "run.settling"
  | "agent.settled"
  | "run.failed"
  | "agent.disconnected"
  | "session.terminated";

export interface StructuredLifecycleEvent {
  type: LifecycleEventType;
  agentId: AgentId;
  /** Present for run-scoped events. */
  runId?: RunId | null;
  sessionId?: string;
}

/** A state-change the broker must apply. Kept minimal so the mapper stays pure. */
export type LifecycleIntent =
  | { kind: "agent"; agentId: AgentId; to: AgentStatus }
  | { kind: "run"; runId: RunId; to: RunStatus };

export interface CurrentState {
  agent: AgentStatus;
  /** Active run status, if the agent currently owns a run. */
  run?: RunStatus | null;
}

/**
 * Map one structured lifecycle event to the agent/run transitions it implies,
 * given the agent's current state. Returns [] for no-op or out-of-order events
 * (e.g. a run-scoped event with no active run). Illegal transitions are never
 * produced — the underlying state machines reject them, so we only emit intents
 * the machines accept.
 */
export function mapLifecycleEvent(
  event: StructuredLifecycleEvent,
  current: CurrentState,
): LifecycleIntent[] {
  const agentTo = AGENT_TRANSITIONS[event.type];
  const runTo = RUN_TRANSITIONS[event.type];
  const intents: LifecycleIntent[] = [];

  if (agentTo && canTransitionAgent(current.agent, agentTo)) {
    intents.push({ kind: "agent", agentId: event.agentId, to: agentTo });
  }

  // Run-scoped events affect the active run only when one exists and the
  // machine allows the transition. Crucially, agent.settled carries NO run
  // transition, so the run is never completed by settling (WB-0037).
  if (runTo && event.runId && current.run && canTransitionRun(current.run, runTo)) {
    intents.push({ kind: "run", runId: event.runId, to: runTo });
  }

  return intents;
}

/** Canonical mapping: lifecycle event -> resulting agent status (or none). */
const AGENT_TRANSITIONS: Record<LifecycleEventType, AgentStatus | null> = {
  "session.initialized": "starting",
  "agent.ready": "ready",
  "agent.idle": "idle",
  "run.started": null, // run-scoped only
  "run.working": "working",
  "run.settling": "settling",
  "agent.settled": "settled", // agent only — run is NOT completed (WB-0037)
  "run.failed": "failed",
  "agent.disconnected": "disconnected",
  "session.terminated": "terminated",
};

/** Canonical mapping: lifecycle event -> resulting run status (or none). */
const RUN_TRANSITIONS: Record<LifecycleEventType, RunStatus | null> = {
  "session.initialized": null,
  "agent.ready": null,
  "agent.idle": null,
  "run.started": "started",
  "run.working": "active",
  "run.settling": "settling",
  "agent.settled": null, // invariant: settle != complete
  "run.failed": "failed",
  "agent.disconnected": null,
  "session.terminated": null,
};
