import { describe, expect, it } from "vitest";

/**
 * WB-0033 control-plane orchestrator identity-binding (§21 (a) security model).
 *
 * Verifies the broker-authoritative {@link BrokerControlPlanePolicy}:
 *   - an orchestrator principal whose `holderAgentId` resolves to a registered
 *     `role: 'orchestrator'` agent in the project is allowed;
 *   - §21 (a) specialist impersonating orchestrator: an orchestrator-kind
 *     principal whose holder is a registered *specialist* (or unknown, or in a
 *     different project) is rejected (ORCHESTRATOR_IMPERSONATION);
 *   - agent principals are a no-op at this layer (their authorization is owned
 *     by the broker's existing specialist-messaging policy + send flow, which
 *     already enforce AC-1 / §21 (b)/(c));
 *   - the same binding applies to privileged orchestrator commands
 *     (spawn / release / reconcile / recover / retry).
 *
 * All checks run against the authenticated principal, never the message `from`.
 */

import { BrokerControlPlanePolicy } from "./control-plane-policy";
import type {
  ControlMessageAuthorizationRequest,
  ControlPlaneAgentRecord,
  OrchestratorCommandAuthorizationRequest,
} from "@contracts/ports/control-plane-policy";
import type { OrchestratorAuth } from "@contracts/leases";
import {
  orchestratorAgentId,
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parseProjectId,
} from "@contracts/ids";

const projectId = parseProjectId("p");
const orchId = orchestratorAgentId(projectId);
const specId = parseAgentId(`${projectId}:specialist:a1`);
const conn = parseConnectionId("conn-1");

function orchAuth(overrides: Partial<OrchestratorAuth> = {}): OrchestratorAuth {
  return {
    projectId,
    holderAgentId: orchId,
    holderInstanceId: parseInstanceId("inst"),
    fencingToken: 1,
    ...overrides,
  };
}

function orchRecord(overrides: Partial<ControlPlaneAgentRecord> = {}): ControlPlaneAgentRecord {
  return {
    agentId: orchId,
    projectId,
    role: "orchestrator",
    connectionId: conn,
    supersededConnectionIds: [],
    ...overrides,
  };
}

function specRecord(agentId = orchId, overrides: Partial<ControlPlaneAgentRecord> = {}): ControlPlaneAgentRecord {
  return {
    agentId,
    projectId,
    role: "specialist",
    connectionId: conn,
    supersededConnectionIds: [],
    ...overrides,
  };
}

const policy = new BrokerControlPlanePolicy();

describe("Control-plane policy (WB-0033, §21)", () => {
  describe("authorizeControlMessage", () => {
    it("allows a stage_router bound to a registered stage_router-role agent", async () => {
      const srId = parseAgentId(`${projectId}:stage-router`);
      const req: ControlMessageAuthorizationRequest = {
        principal: {
          kind: "stage_router",
          auth: orchAuth({ kind: "stage_router", holderAgentId: srId }),
        },
        senderRecord: orchRecord({ agentId: srId, role: "stage_router" }),
        messageType: "instruction",
      };
      expect(await policy.authorizeControlMessage(req)).toEqual({ allowed: true });
    });

    it("§21 (a): rejects a stage_router whose holder is registered as orchestrator", async () => {
      const srId = parseAgentId(`${projectId}:stage-router`);
      const req: ControlMessageAuthorizationRequest = {
        principal: {
          kind: "stage_router",
          auth: orchAuth({ kind: "stage_router", holderAgentId: srId }),
        },
        senderRecord: orchRecord({ agentId: srId, role: "orchestrator" }),
        messageType: "instruction",
      };
      const decision = await policy.authorizeControlMessage(req);
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe("ORCHESTRATOR_IMPERSONATION");
    });

    it("allows an orchestrator with no registry record yet (fencing already proven)", async () => {
      const req: ControlMessageAuthorizationRequest = {
        principal: { kind: "orchestrator", auth: orchAuth() },
        senderRecord: null,
        messageType: "instruction",
      };
      expect(await policy.authorizeControlMessage(req)).toEqual({ allowed: true });
    });

    it("§21 (a): rejects an orchestrator whose holder is a registered specialist", async () => {
      const req: ControlMessageAuthorizationRequest = {
        principal: { kind: "orchestrator", auth: orchAuth() },
        senderRecord: specRecord(),
        messageType: "instruction",
      };
      const decision = await policy.authorizeControlMessage(req);
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe("ORCHESTRATOR_IMPERSONATION");
    });

    it("§21 (a): rejects an orchestrator registered in a different project", async () => {
      const req: ControlMessageAuthorizationRequest = {
        principal: { kind: "orchestrator", auth: orchAuth({ projectId: parseProjectId("other") }) },
        senderRecord: orchRecord({ projectId }),
        messageType: "instruction",
      };
      const decision = await policy.authorizeControlMessage(req);
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe("ORCHESTRATOR_IMPERSONATION");
    });

    it("is a no-op for agent principals (authorized by the specialist-messaging policy)", async () => {
      const req = {
        principal: { kind: "agent", agentId: specId, projectId, connectionId: conn },
        senderRecord: specRecord(specId),
        messageType: "question",
      } as unknown as ControlMessageAuthorizationRequest;
      expect(await policy.authorizeControlMessage(req)).toEqual({ allowed: true });
    });
  });

  describe("authorizeOrchestratorCommand", () => {
    it("allows a registered orchestrator-role agent", async () => {
      const req: OrchestratorCommandAuthorizationRequest = {
        auth: orchAuth(),
        orchestratorRecord: orchRecord(),
      };
      expect(await policy.authorizeOrchestratorCommand(req)).toEqual({ allowed: true });
    });

    it("allows a holder with no record yet (fencing already proven)", async () => {
      const req: OrchestratorCommandAuthorizationRequest = {
        auth: orchAuth(),
        orchestratorRecord: null,
      };
      expect(await policy.authorizeOrchestratorCommand(req)).toEqual({ allowed: true });
    });

    it("§21 (a): rejects a specialist holder (role mismatch)", async () => {
      const req: OrchestratorCommandAuthorizationRequest = {
        auth: orchAuth(),
        orchestratorRecord: specRecord(),
      };
      const decision = await policy.authorizeOrchestratorCommand(req);
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe("ORCHESTRATOR_IMPERSONATION");
    });

    it("§21 (a): rejects a holder registered in a different project", async () => {
      const req: OrchestratorCommandAuthorizationRequest = {
        auth: orchAuth({ projectId: parseProjectId("other") }),
        orchestratorRecord: orchRecord({ projectId }),
      };
      const decision = await policy.authorizeOrchestratorCommand(req);
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe("ORCHESTRATOR_IMPERSONATION");
    });
  });
});
