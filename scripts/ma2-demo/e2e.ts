/**
 * End-to-end thin-bridge demo (WB-0062 AC-3).
 *
 * Boots the external project broker process (via the daemon supervisor, exactly
 * as a project Pi session would on session_start) and drives the orchestrator
 * surface end-to-end:
 *
 *   acquire lease -> spawn specialist -> list agents -> (reply in live mode)
 *   -> release -> stop broker
 *
 * In SAFE mode (default) no real Pi agent runs, so the specialist never settles;
 * we force-release it. In LIVE mode (MA2_LIVE=1) a real Pi specialist is spawned
 * in a cmux pane and would answer; the demo then waits for it to settle before
 * graceful release.
 *
 * Usage:  npx tsx scripts/ma2-demo/e2e.ts [--live]
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parsePersonaId, parseProjectId } from "@contracts/ids";
import type { SocketBrokerClient } from "@broker-core/application/broker-client";

import { ensureBroker, stopBrokerIfOwned, getBrokerClient } from "../../packages/multi-agent-v2/src/daemon.js";
import { ensureOrchestratorAuth } from "../../packages/multi-agent-v2/src/lease.js";

const live = process.argv.includes("--live");
const projectId = parseProjectId("ma2-demo");

async function main(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "ma2-e2e-"));
  console.log(`== multi-agent-v2 thin-bridge e2e (${live ? "LIVE" : "SAFE"} mode) ==\n`);

  // session_start: boot/attach the project broker (daemon supervisor).
  const { owned } = await ensureBroker(tmp, { live });
  console.log(`[demo] broker ${owned ? "started" : "attached"} (project-local socket + WAL db)`);

  const client: SocketBrokerClient = getBrokerClient();

  // Acquire (renew) the orchestrator lease -> fencing token.
  const auth = await ensureOrchestratorAuth();
  console.log(`[demo] orchestrator lease acquired: token=${auth.fencingToken}`);

  // Spawn a specialist (M8 /orchestrate first step).
  const spawn = await client.requestSpawn(auth, {
    projectId,
    persona: parsePersonaId("reviewer"),
    idempotencyKey: `e2e-${Date.now()}`,
    initialTask: { title: "Demo goal", description: "review the change" },
  });
  console.log(`[demo] spawned specialist: ${spawn.agentId}`);

  const agents = await client.listAgents({ projectId });
  console.log(`[demo] registered agents: ${agents.map((a) => a.agentId).join(", ")}`);

  if (live) {
    // Wait for the real specialist to settle, then collect its run result.
    const deadline = Date.now() + 60_000;
    let settled = false;
    let taskId: string | null = null;
    while (Date.now() < deadline) {
      const agent = await client.getAgent(spawn.agentId);
      if (agent?.activeTaskId) taskId = String(agent.activeTaskId);
      if (agent?.status === "settled") {
        settled = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    console.log(`[demo] specialist settled: ${settled}`);
    if (settled && taskId) {
      const runs = await client.listTaskRuns(taskId as never);
      console.log(`[demo] run result: ${runs[0]?.outcome ?? "n/a"} — ${runs[0]?.summary ?? ""}`);
    }
    const receipt = await client.requestRelease(auth, { projectId, agentId: spawn.agentId, mode: "graceful" });
    console.log(`[demo] released (graceful): ${receipt.mode}`);
  } else {
    // Safe mode: no real agent; force-release immediately.
    const receipt = await client.requestRelease(auth, { projectId, agentId: spawn.agentId, mode: "immediate" });
    console.log(`[demo] force-released (safe mode, no real agent): ${receipt.mode}`);
  }

  // session_shutdown: stop the broker only if we own it.
  await stopBrokerIfOwned();
  rmSync(tmp, { recursive: true, force: true });
  console.log("\ne2e demo complete.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
