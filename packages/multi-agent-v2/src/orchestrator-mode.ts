/**
 * Orchestrator mode gate: MA2_LIVE=1 means this Pi session is the multi-agent
 * orchestrator. Without it, the orch entry is a full no-op (regular Pi).
 * Specialists join via MA2_AGENT_ID from spawn, not via MA2_LIVE.
 */
export function isOrchestratorMode(): boolean {
  return process.env.MA2_LIVE === "1" || process.env.MA2_LIVE === "true";
}
