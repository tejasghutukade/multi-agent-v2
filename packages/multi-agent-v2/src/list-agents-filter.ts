import type { AgentView } from "@contracts/agents";

const TERMINAL = new Set(["terminated", "failed"]);

export type ListAgentsFilterParams = {
  includePersistentOffline?: boolean;
  includeTerminated?: boolean;
};

/**
 * Orch-facing roster filter. Default = socket-live only (send_task / avoid duplicate spawn).
 */
export function filterListedAgents(
  agents: AgentView[],
  params: ListAgentsFilterParams = {},
): AgentView[] {
  const includePersistentOffline = params.includePersistentOffline === true;
  const includeTerminated = params.includeTerminated === true;

  return agents.filter((a) => {
    const terminal = TERMINAL.has(a.status);
    if (a.connected) return true;
    if (includeTerminated && terminal) return true;
    if (includePersistentOffline && a.persistent === true && !terminal) return true;
    return false;
  });
}
