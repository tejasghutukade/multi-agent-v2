/**
 * multi-agent-v2 — Orchestrator extension entry point.
 *
 * This is the orchestrator-side Pi extension (spike §6.1). It registers the
 * orchestrator-facing control surface (tools + commands) and the daemon
 * supervisor hook that boots/attaches the external broker process on
 * session_start. Per the spike, this entry contains NO broker domain logic —
 * the broker (apps/broker / ma2-broker) remains the sole authority on lease,
 * fencing, agent/run state, and reconciliation; every registration here only
 * invokes RPCs over the project-local Unix socket.
 *
 * Two entry points live in this one package:
 *   - src/index.ts          (this file — orchestrator surface)
 *   - src/connector/index.ts (specialist-side connector)
 *
 * Activation:
 *   - MA2_AGENT_ID set → specialist pane; skip orch surface (connector handles it)
 *   - MA2_LIVE=1       → orchestrator mode (tools + broker + prompt)
 *   - otherwise        → full no-op (regular Pi)
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerOrchestratorTools } from "./orchestrator-tools.js";
import { registerDaemonSupervisor } from "./daemon.js";
import { registerCommands } from "./commands.js";
import { appendOrchestratorSystemPrompt } from "./orch-system-prompt.js";
import { isOrchestratorMode } from "./orchestrator-mode.js";

export default function (pi: ExtensionAPI) {
  if (process.env.MA2_AGENT_ID) return;
  if (!isOrchestratorMode()) return;

  pi.on("before_agent_start", async (event) => ({
    systemPrompt: appendOrchestratorSystemPrompt(event.systemPrompt),
  }));

  registerOrchestratorTools(pi);
  registerCommands(pi);
  registerDaemonSupervisor(pi);
}
