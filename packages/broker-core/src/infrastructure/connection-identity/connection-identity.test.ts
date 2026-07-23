import { describe, expect, it } from "vitest";

import {
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parseProjectId,
} from "@contracts/ids";
import type { OrchestratorAuth } from "@contracts/leases";
import { BrokerConnectionMethodGuard } from "./broker-connection-method-guard";
import { InMemoryConnectionIdentityRegistry } from "./in-memory-connection-identity-registry";

const PROJECT = parseProjectId("demo");
const ORCH_AGENT = parseAgentId("demo:orchestrator");
const SPECIALIST = parseAgentId("demo:reviewer:1");
const INSTANCE = parseInstanceId("inst-1");
const CONN = parseConnectionId("conn-1");

const MOCK_AUTH: OrchestratorAuth = {
  projectId: PROJECT,
  holderAgentId: ORCH_AGENT,
  holderInstanceId: INSTANCE,
  fencingToken: 42,
};

describe("InMemoryConnectionIdentityRegistry", () => {
  it("rejects requireOrchestrator for unauthenticated connections", () => {
    const registry = new InMemoryConnectionIdentityRegistry();
    expect(() => registry.requireOrchestrator("conn-a")).toThrow(
      "command requires an authenticated orchestrator connection",
    );
  });

  it("allows orchestrator-bound connections through orchestrator methods", () => {
    const registry = new InMemoryConnectionIdentityRegistry();
    registry.bindOrchestrator("conn-a", MOCK_AUTH);
    expect(registry.requireOrchestrator("conn-a")).toEqual(MOCK_AUTH);
    expect(() => registry.requireAgent("conn-a")).toThrow(
      "command requires an authenticated agent connection",
    );
  });

  it("allows agent-bound connections through agent methods", () => {
    const registry = new InMemoryConnectionIdentityRegistry();
    registry.bindAgent("conn-b", SPECIALIST, PROJECT, CONN);
    expect(registry.requireAgent("conn-b")).toEqual({
      agentId: SPECIALIST,
      projectId: PROJECT,
      connectionId: CONN,
    });
    expect(() => registry.requireOrchestrator("conn-b")).toThrow(
      "command requires an authenticated orchestrator connection",
    );
  });

  it("converts principals to message principals", () => {
    const registry = new InMemoryConnectionIdentityRegistry();
    registry.bindOrchestrator("conn-a", MOCK_AUTH);
    const state = registry.get("conn-a");
    expect(state.status).toBe("authenticated");
    if (state.status !== "authenticated") return;
    expect(registry.toMessagePrincipal(state.principal)).toEqual({
      kind: "orchestrator",
      auth: MOCK_AUTH,
    });
  });
});

describe("BrokerConnectionMethodGuard", () => {
  const guard = new BrokerConnectionMethodGuard();
  const registry = new InMemoryConnectionIdentityRegistry();
  const unauthenticated = registry.get("unknown");

  it("rejects privileged orchestrator methods without identity", () => {
    expect(() => guard.assertAllowed("requestSpawn", unauthenticated)).toThrow(
      "command requires an authenticated privileged router connection",
    );
    expect(() => guard.assertAllowed("reconcile", unauthenticated)).toThrow(
      "command requires an authenticated orchestrator connection",
    );
  });

  it("allows orchestrator-bound connections for orchestrator methods", () => {
    registry.bindOrchestrator("orch", MOCK_AUTH);
    const identity = registry.get("orch");
    expect(() => guard.assertAllowed("requestSpawn", identity)).not.toThrow();
    expect(() => guard.assertAllowed("requestRelease", identity)).not.toThrow();
    expect(() => guard.assertAllowed("reconcile", identity)).not.toThrow();
  });

  it("allows stage_router-bound connections for spawn but not recover", () => {
    const srAuth: OrchestratorAuth = {
      ...MOCK_AUTH,
      kind: "stage_router",
      holderAgentId: parseAgentId("demo:stage-router"),
    };
    registry.bindStageRouter("sr", srAuth);
    const identity = registry.get("sr");
    expect(() => guard.assertAllowed("requestSpawn", identity)).not.toThrow();
    expect(() => guard.assertAllowed("requestRelease", identity)).not.toThrow();
    expect(() => guard.assertAllowed("listWorkspaces", identity)).not.toThrow();
    expect(() => guard.assertAllowed("recover", identity)).toThrow(
      "command requires an authenticated orchestrator connection",
    );
    expect(() => guard.assertAllowed("reconcile", identity)).toThrow(
      "command requires an authenticated orchestrator connection",
    );
    expect(() => guard.assertAllowed("retryOrphanedTasks", identity)).toThrow(
      "command requires an authenticated orchestrator connection",
    );
  });

  it("rejects orchestrator-bound connections for agent-only methods", () => {
    const identity = registry.get("orch");
    expect(() => guard.assertAllowed("publishRunResult", identity)).toThrow(
      "publishRunResult requires an authenticated agent connection",
    );
    expect(() => guard.assertAllowed("registerArtifact", identity)).toThrow(
      "registerArtifact requires an authenticated agent connection",
    );
  });

  it("allows agent-bound connections for agent and any-authenticated methods", () => {
    registry.bindAgent("agent", SPECIALIST, PROJECT, CONN);
    const identity = registry.get("agent");
    expect(() => guard.assertAllowed("send", identity)).not.toThrow();
    expect(() => guard.assertAllowed("publishRunResult", identity)).not.toThrow();
    expect(() => guard.assertAllowed("requestSpawn", identity)).toThrow(
      "command requires an authenticated privileged router connection",
    );
  });

  it("allows public and bind methods without authentication", () => {
    expect(() => guard.assertAllowed("acquireOrchestratorLease", unauthenticated)).not.toThrow();
    expect(() => guard.assertAllowed("acquireStageRouterLease", unauthenticated)).not.toThrow();
    expect(() => guard.assertAllowed("authenticate", unauthenticated)).not.toThrow();
    expect(() => guard.assertAllowed("register", unauthenticated)).not.toThrow();
    expect(() => guard.assertAllowed("listAgents", unauthenticated)).not.toThrow();
  });
});
