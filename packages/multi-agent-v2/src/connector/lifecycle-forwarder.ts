/**
 * Lifecycle forwarder (spike §6.3 + §6.4, WB-0068 + WB-0069, fixed in WB-0082).
 *
 * Maps Pi's native lifecycle hooks onto the exact StructuredLifecycleEvent
 * vocabulary consumed by the broker's lifecycle-event-mapper.ts (WB-0069) and
 * sends each event over the connector's REGISTERED broker connection via the
 * ingestLifecycle RPC.
 *
 * Only hooks that actually exist in pi's ExtensionAPI are subscribed
 * (agent_start, agent_end, agent_settled, session_shutdown — pi 0.80.x). The
 * previous revision listed hook names pi never fires (agent_ready,
 * agent_working, ...) and never called ingestLifecycle from any hook; both are
 * fixed here. The WB-0037 invariant is preserved: agent.settled forces
 * runId null, so settling never completes a run.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { UnixSocketClient } from "@broker/broker-transport-unix";
import type { ProjectId, AgentId, PersonaId, ConnectionId } from "@contracts/ids";
import type { LifecycleEventType } from "@broker-core/application/lifecycle-event-mapper";

/** A specialist session's broker identity (supplied by the spawn flow via env). */
export interface ConnectorSession {
  projectId: ProjectId;
  agentId: AgentId;
  personaId: PersonaId;
  socketPath: string;
}

/** The bound, broker-registered connection the hooks emit over. */
export interface BoundLifecycleSession {
  client: UnixSocketClient;
  session: ConnectorSession;
  connectionId: ConnectionId;
}

let bound: BoundLifecycleSession | null = null;

/**
 * Bind the registered broker connection so lifecycle hooks can emit events.
 * Called by the connector's session_start handler AFTER register succeeds;
 * hooks are inert (no-op) before this runs.
 */
export function bindLifecycleSession(next: BoundLifecycleSession): void {
  bound = next;
}

/** Drop the binding (session shutdown); hooks become inert again. */
export function unbindLifecycleSession(): void {
  bound = null;
}

/** Pi native hook -> StructuredLifecycleEvent.type (real pi 0.80.x hooks only). */
const HOOK_TO_EVENT = {
  agent_start: "run.started",
  agent_end: "agent.idle",
  agent_settled: "agent.settled", // runId IGNORED by mapper (WB-0037 invariant)
  session_shutdown: "session.terminated",
} as const satisfies Record<string, LifecycleEventType>;

export type LifecycleHook = keyof typeof HOOK_TO_EVENT;

/** Pure mapping used by the connector to build a StructuredLifecycleEvent. */
export function toLifecycleEvent(
  hook: LifecycleHook,
  agentId: string,
  runId: string | null,
): { type: LifecycleEventType; agentId: string; runId: string | null } {
  const eventType = HOOK_TO_EVENT[hook];
  if (!eventType) {
    throw new Error(`Unknown lifecycle hook: ${String(hook)}`);
  }
  return {
    type: eventType,
    agentId,
    runId: hook === "agent_settled" ? null : runId,
  };
}

/**
 * Forward one lifecycle event to the broker's ingestLifecycle RPC over the
 * bound connection. Failures are logged, never thrown — a lifecycle emission
 * must never crash the specialist's Pi session.
 */
async function emit(hook: LifecycleHook): Promise<void> {
  if (!bound) return;
  const event = toLifecycleEvent(hook, String(bound.session.agentId), null);
  try {
    await bound.client.request({
      method: "ingestLifecycle",
      params: {
        event: {
          type: event.type,
          agentId: bound.session.agentId,
          runId: event.runId,
        },
      },
    });
  } catch (error) {
    console.error(`[connector] ingestLifecycle(${event.type}) failed:`, String(error));
  }
}

export function registerLifecycleForwarder(
  pi: ExtensionAPI,
  hooks?: {
    onAgentStart?: () => void | Promise<void>;
    onAgentSettled?: () => Promise<void>;
  },
): void {
  // Pi's agent loop started a turn: the specialist is working on its run.
  pi.on("agent_start", async () => {
    await emit("agent_start");
    await hooks?.onAgentStart?.();
  });

  // Pi's agent loop finished a turn and is waiting for input.
  pi.on("agent_end", async () => {
    await emit("agent_end");
  });

  // The specialist settled. WB-0037: this carries NO run transition — the run
  // completes only via an explicit publishRunResult, never by settling.
  pi.on("agent_settled", async () => {
    await emit("agent_settled");
    if (hooks?.onAgentSettled) {
      await hooks.onAgentSettled().catch((error) =>
        console.error("[connector] settle backstop failed:", String(error)),
      );
    }
  });

  // Do NOT kill the broker — it is external and may serve other sessions.
  // Just report the session end and drop the binding.
  pi.on("session_shutdown", async () => {
    await emit("session_shutdown");
    unbindLifecycleSession();
  });
}
