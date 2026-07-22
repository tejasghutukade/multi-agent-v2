/**
 * Integration test for the multi-agent-v2 Pi extension (WB-0064..WB-0070).
 *
 * Boots the EXTERNAL broker process via the daemon supervisor (WB-0064/WB-0065)
 * over a project-local socket + SQLite/WAL db, then drives the orchestrator
 * surface (WB-0066) end-to-end with live:false (SafePiCli test double — no real
 * Pi agent): acquire the lease, spawn a specialist, observe it registered,
 * release it. Also asserts the lifecycle forwarder mapping (WB-0069) preserves
 * the WB-0037 invariant.
 *
 * The broker remains the authority; the extension only forwards/invokes RPCs.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { SocketBrokerClient } from "@broker-core/application/broker-client";
import { parsePersonaId, parseProjectId } from "@contracts/ids";

import { ensureBroker, stopBrokerIfOwned, getBrokerClient } from "./daemon.js";
import { ensureOrchestratorAuth } from "./lease.js";
import { toLifecycleEvent } from "./connector/lifecycle-forwarder.js";

const PROJECT = parseProjectId("ma2-test");

let tmp: string;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "ma2-it-"));
  // ensureBroker spawns the broker over the project-local socket + db path.
  await ensureBroker(tmp, { live: false });
}, 60_000);

afterAll(async () => {
  await stopBrokerIfOwned();
  rmSync(tmp, { recursive: true, force: true });
});

describe("daemon + broker boot (WB-0064/WB-0065)", () => {
  it("starts a project-local broker reachable over the socket", async () => {
    const client = getBrokerClient();
    expect(client).toBeDefined();
    // A broker call proves the socket is live and the client is connected.
    const agents = await client.listAgents({ projectId: PROJECT });
    expect(Array.isArray(agents)).toBe(true);
  });
});

describe("orchestrator surface (WB-0066)", () => {
  it("acquires a lease and spawns + releases a specialist", async () => {
    const auth = await ensureOrchestratorAuth();
    expect(auth.fencingToken).toBeGreaterThanOrEqual(0);

    const client: SocketBrokerClient = getBrokerClient();
    const spawn = await client.requestSpawn(auth, {
      projectId: PROJECT,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "it-spawn-1",
    });
    expect(String(spawn.agentId)).toContain("reviewer");

    const agents = await client.listAgents({ projectId: PROJECT });
    expect(agents.some((a) => a.agentId === spawn.agentId)).toBe(true);

    const receipt = await client.requestRelease(auth, {
      projectId: PROJECT,
      agentId: spawn.agentId,
      // Test double has no real Pi agent to settle, so force-release (immediate).
      mode: "immediate",
    });
    expect(receipt.mode).toBe("immediate");
  });
});

describe("lifecycle forwarder mapping (WB-0069, WB-0037)", () => {
  it("forces runId null on agent.settled (settle != complete)", () => {
    const e = toLifecycleEvent("agent_settled", "ma2-test:reviewer:x", "run-123");
    expect(e.type).toBe("agent.settled");
    expect(e.runId).toBeNull();
  });

  it("carries runId on run.started", () => {
    const e = toLifecycleEvent("agent_start", "ma2-test:reviewer:x", "run-123");
    expect(e.type).toBe("run.started");
    expect(e.runId).toBe("run-123");
  });
});
