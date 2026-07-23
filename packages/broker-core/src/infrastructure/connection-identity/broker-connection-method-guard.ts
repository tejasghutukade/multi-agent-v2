import {
  BROKER_METHOD_ACCESS,
  ConnectionMethodAccess,
  type ConnectionIdentityState,
  type ConnectionMethodGuard,
} from "@contracts/ports/connection-identity";

function agentRequiredMessage(method: string): string {
  if (method === "publishRunResult") {
    return "publishRunResult requires an authenticated agent connection";
  }
  if (method === "registerArtifact") {
    return "registerArtifact requires an authenticated agent connection";
  }
  return "command requires an authenticated agent connection";
}

function authenticatedRequiredMessage(method: string): string {
  if (method === "send") {
    return "send requires an authenticated connection";
  }
  return "command requires an authenticated connection";
}

function isPrivilegedRouter(state: ConnectionIdentityState): boolean {
  return (
    state.status === "authenticated" &&
    (state.principal.kind === "orchestrator" || state.principal.kind === "stage_router")
  );
}

export class BrokerConnectionMethodGuard implements ConnectionMethodGuard {
  assertAllowed(method: string, identityState: ConnectionIdentityState): void {
    const reason = this.denyReason(method, identityState);
    if (reason) throw new Error(reason);
  }

  denyReason(method: string, identityState: ConnectionIdentityState): string | null {
    const access = BROKER_METHOD_ACCESS[method];
    if (!access) {
      return `unknown broker method: ${method}`;
    }

    switch (access) {
      case ConnectionMethodAccess.PUBLIC:
      case ConnectionMethodAccess.READ:
      case ConnectionMethodAccess.ORCHESTRATOR_BIND:
      case ConnectionMethodAccess.AGENT_BIND:
        return null;
      case ConnectionMethodAccess.ORCHESTRATOR:
        if (identityState.status !== "authenticated") {
          return "command requires an authenticated orchestrator connection";
        }
        if (identityState.principal.kind !== "orchestrator") {
          return "command requires an authenticated orchestrator connection";
        }
        return null;
      case ConnectionMethodAccess.PRIVILEGED_ROUTER:
        if (!isPrivilegedRouter(identityState)) {
          return "command requires an authenticated privileged router connection";
        }
        return null;
      case ConnectionMethodAccess.AGENT:
        if (identityState.status !== "authenticated") {
          return agentRequiredMessage(method);
        }
        if (identityState.principal.kind !== "agent") {
          return agentRequiredMessage(method);
        }
        return null;
      case ConnectionMethodAccess.ANY_AUTHENTICATED:
        if (identityState.status !== "authenticated") {
          return authenticatedRequiredMessage(method);
        }
        return null;
      default:
        return `unknown access level for method: ${method}`;
    }
  }
}
