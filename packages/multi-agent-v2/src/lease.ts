/**
 * Orchestrator lease acquisition for the extension (WB-0066).
 *
 * The broker is the authority on the orchestrator lease (M5-7 fencing). The
 * orchestrator Pi session obtains a fencing token at runtime by calling the
 * broker's acquireOrchestratorLease RPC (a thin delegation to the existing
 * OrchestratorLeaseService — no broker domain change), then authenticates the
 * shared client with that token. This module caches the auth so privileged
 * tool/command calls (requestSpawn, requestRelease, reconcile, recover) carry
 * a valid fencing token.
 *
 * WB-0082: identity is per-session, not hardcoded. The project id is derived
 * from the project cwd (config.projectIdForCwd) and the instance id is unique
 * to this orchestrator session (daemon.sessionInstanceId), so the lease
 * genuinely fences: a second Pi session on the same project is refused the
 * lease with OrchestratorLeaseConflictError instead of silently sharing it.
 */

import { orchestratorAgentId, parseInstanceId, parseProjectId } from "@contracts/ids";
import type { OrchestratorAuth } from "@contracts/leases";

import { getBrokerClient, getOrchestratorInstanceId, getProjectId } from "./daemon.js";

let cachedAuth: OrchestratorAuth | null = null;

/** Project-scoped orchestrator identity used by this extension session. */
function orchestratorIdentity() {
  const projectId = parseProjectId(getProjectId());
  return {
    projectId,
    orchestratorId: orchestratorAgentId(projectId),
    // Unique per orchestrator session; the daemon passes the same id to the
    // broker it spawns (MA2_INSTANCE_ID), so OUR acquire is a RENEWAL of the
    // broker-held lease while a DIFFERENT session's acquire conflicts (M5-7
    // split-brain prevention made real).
    instanceId: parseInstanceId(getOrchestratorInstanceId()),
  };
}

/**
 * Ensure the shared broker client holds a valid orchestrator lease, returning
 * the auth (projectId, holderAgentId, holderInstanceId, fencingToken) for
 * privileged RPCs. Idempotent.
 *
 * Throws OrchestratorLeaseConflictError when another live orchestrator session
 * holds the project lease — that is the fencing working as designed, not a
 * bug; the caller should surface it to the user.
 */
export async function ensureOrchestratorAuth(): Promise<OrchestratorAuth> {
  if (cachedAuth) return cachedAuth;
  const client = getBrokerClient();
  const { projectId, orchestratorId, instanceId } = orchestratorIdentity();
  const lease = await client.acquireOrchestratorLease(projectId, orchestratorId, instanceId);
  const auth: OrchestratorAuth = {
    projectId,
    kind: "orchestrator",
    holderAgentId: orchestratorId,
    holderInstanceId: instanceId,
    fencingToken: lease.fencingToken,
  };
  await client.authenticate(auth);
  cachedAuth = auth;
  return auth;
}

/** Clear the cached auth (e.g. on reconnect). */
export function resetOrchestratorAuth(): void {
  cachedAuth = null;
}
