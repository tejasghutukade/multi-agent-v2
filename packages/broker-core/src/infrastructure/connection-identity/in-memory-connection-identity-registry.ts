import type {
  ConnectionIdentityRegistry,
  ConnectionIdentityState,
  ConnectionPrincipal,
} from "@contracts/ports/connection-identity";
import type { AgentId, ConnectionId, ProjectId } from "@contracts/ids";
import type { OrchestratorAuth } from "@contracts/leases";
import type { MessagePrincipal } from "@contracts/ports/broker-client";

const UNAUTHENTICATED: ConnectionIdentityState = { status: "unauthenticated" };

export class InMemoryConnectionIdentityRegistry implements ConnectionIdentityRegistry {
  private readonly principals = new Map<string, ConnectionPrincipal>();

  get(connectionId: string): ConnectionIdentityState {
    const principal = this.principals.get(connectionId);
    if (!principal) return UNAUTHENTICATED;
    return { status: "authenticated", principal };
  }

  bindOrchestrator(connectionId: string, auth: OrchestratorAuth): void {
    this.principals.set(connectionId, { kind: "orchestrator", auth });
  }

  bindStageRouter(connectionId: string, auth: OrchestratorAuth): void {
    this.principals.set(connectionId, { kind: "stage_router", auth });
  }

  bindAgent(
    connectionId: string,
    agentId: AgentId,
    projectId: ProjectId,
    agentConnectionId: ConnectionId,
  ): void {
    this.principals.set(connectionId, {
      kind: "agent",
      agentId,
      projectId,
      connectionId: agentConnectionId,
    });
  }

  clear(connectionId: string): void {
    this.principals.delete(connectionId);
  }

  requireOrchestrator(connectionId: string): OrchestratorAuth {
    const state = this.get(connectionId);
    if (state.status !== "authenticated" || state.principal.kind !== "orchestrator") {
      throw new Error("command requires an authenticated orchestrator connection");
    }
    return state.principal.auth;
  }

  requirePrivilegedRouter(connectionId: string): OrchestratorAuth {
    const state = this.get(connectionId);
    if (
      state.status !== "authenticated" ||
      (state.principal.kind !== "orchestrator" && state.principal.kind !== "stage_router")
    ) {
      throw new Error("command requires an authenticated privileged router connection");
    }
    return state.principal.auth;
  }

  requireAgent(connectionId: string): {
    agentId: AgentId;
    projectId: ProjectId;
    connectionId: ConnectionId;
  } {
    const state = this.get(connectionId);
    if (state.status !== "authenticated" || state.principal.kind !== "agent") {
      throw new Error("command requires an authenticated agent connection");
    }
    return {
      agentId: state.principal.agentId,
      projectId: state.principal.projectId,
      connectionId: state.principal.connectionId,
    };
  }

  isAuthenticated(connectionId: string): boolean {
    return this.principals.has(connectionId);
  }

  toMessagePrincipal(principal: ConnectionPrincipal): MessagePrincipal {
    if (principal.kind === "orchestrator") {
      return { kind: "orchestrator", auth: principal.auth };
    }
    if (principal.kind === "stage_router") {
      return { kind: "stage_router", auth: principal.auth };
    }
    return {
      kind: "agent",
      agentId: principal.agentId,
      projectId: principal.projectId,
      connectionId: principal.connectionId,
    };
  }
}
