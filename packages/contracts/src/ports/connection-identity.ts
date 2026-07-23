import type { AgentId, ConnectionId, ProjectId } from "../ids";
import type { OrchestratorAuth } from "../leases";
import type { MessagePrincipal } from "./broker-client";

/**
 * Authenticated principal bound to a broker connection. Identity is established
 * via authenticate/register/reconnect and injected into subsequent commands;
 * command payloads must never carry identity (M1.6 #3).
 */
export type ConnectionPrincipal =
  | { kind: "orchestrator"; auth: OrchestratorAuth }
  | { kind: "stage_router"; auth: OrchestratorAuth }
  | { kind: "agent"; agentId: AgentId; projectId: ProjectId; connectionId: ConnectionId };

export type ConnectionIdentityState =
  | { status: "unauthenticated" }
  | { status: "authenticated"; principal: ConnectionPrincipal };

export const ConnectionMethodAccess = {
  PUBLIC: "public",
  READ: "read",
  ORCHESTRATOR_BIND: "orchestrator_bind",
  AGENT_BIND: "agent_bind",
  ORCHESTRATOR: "orchestrator",
  /** Shared by orchestrator and stage_router (spawn / release / workspace). */
  PRIVILEGED_ROUTER: "privileged_router",
  AGENT: "agent",
  ANY_AUTHENTICATED: "any_authenticated",
} as const;

export type ConnectionMethodAccess =
  (typeof ConnectionMethodAccess)[keyof typeof ConnectionMethodAccess];

export const BROKER_METHOD_ACCESS: Readonly<Record<string, ConnectionMethodAccess>> = {
  acquireOrchestratorLease: ConnectionMethodAccess.PUBLIC,
  acquireStageRouterLease: ConnectionMethodAccess.PUBLIC,
  authenticate: ConnectionMethodAccess.ORCHESTRATOR_BIND,
  register: ConnectionMethodAccess.AGENT_BIND,
  reconnect: ConnectionMethodAccess.AGENT_BIND,
  requestSpawn: ConnectionMethodAccess.PRIVILEGED_ROUTER,
  requestRelease: ConnectionMethodAccess.PRIVILEGED_ROUTER,
  reconcile: ConnectionMethodAccess.ORCHESTRATOR,
  recover: ConnectionMethodAccess.ORCHESTRATOR,
  retryOrphanedTasks: ConnectionMethodAccess.ORCHESTRATOR,
  send: ConnectionMethodAccess.ANY_AUTHENTICATED,
  heartbeat: ConnectionMethodAccess.ANY_AUTHENTICATED,
  disconnect: ConnectionMethodAccess.ANY_AUTHENTICATED,
  acknowledge: ConnectionMethodAccess.ANY_AUTHENTICATED,
  ingestLifecycle: ConnectionMethodAccess.ANY_AUTHENTICATED,
  publishRunResult: ConnectionMethodAccess.AGENT,
  registerArtifact: ConnectionMethodAccess.AGENT,
  listAgents: ConnectionMethodAccess.READ,
  listWorkspaces: ConnectionMethodAccess.PRIVILEGED_ROUTER,
  releaseWorkspace: ConnectionMethodAccess.PRIVILEGED_ROUTER,
  getTask: ConnectionMethodAccess.READ,
  getSpawn: ConnectionMethodAccess.READ,
  getRun: ConnectionMethodAccess.READ,
  getRunResult: ConnectionMethodAccess.READ,
  listTaskRuns: ConnectionMethodAccess.READ,
  getTaskResult: ConnectionMethodAccess.READ,
  getEvents: ConnectionMethodAccess.READ,
  getAgent: ConnectionMethodAccess.READ,
  getMessage: ConnectionMethodAccess.READ,
  subscribe: ConnectionMethodAccess.READ,
  unsubscribe: ConnectionMethodAccess.READ,
};

export interface ConnectionIdentityRegistry {
  get(connectionId: string): ConnectionIdentityState;
  bindOrchestrator(connectionId: string, auth: OrchestratorAuth): void;
  bindStageRouter(connectionId: string, auth: OrchestratorAuth): void;
  bindAgent(
    connectionId: string,
    agentId: AgentId,
    projectId: ProjectId,
    agentConnectionId: ConnectionId,
  ): void;
  clear(connectionId: string): void;
  requireOrchestrator(connectionId: string): OrchestratorAuth;
  requirePrivilegedRouter(connectionId: string): OrchestratorAuth;
  requireAgent(
    connectionId: string,
  ): { agentId: AgentId; projectId: ProjectId; connectionId: ConnectionId };
  isAuthenticated(connectionId: string): boolean;
  toMessagePrincipal(principal: ConnectionPrincipal): MessagePrincipal;
}

export interface ConnectionMethodGuard {
  assertAllowed(method: string, identityState: ConnectionIdentityState): void;
  denyReason(method: string, identityState: ConnectionIdentityState): string | null;
}
