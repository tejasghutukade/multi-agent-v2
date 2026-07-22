import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { parseAgentId, parseInstanceId, parseMessageId, parsePersonaId, parseProjectId, orchestratorAgentId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { PersonaDefinition } from "@contracts/persona";
import { createBrokerCompositionRoot, createBrokerServer, startBroker } from "@broker-core/composition/composition-root";
import { createCmuxSurfaceBackend } from "@broker/cmux";
import { SocketBrokerClient } from "@broker-core/application/broker-client";
import { LeaseRenewalLoop } from "@broker-core/application/lease-renewal-loop";
import { OrchestratorLeaseConflictError } from "@contracts/errors";

const live = process.argv.includes("--live");
const projectId = parseProjectId("nxtrol");
const orchestratorId = orchestratorAgentId(projectId);
const instanceId = parseInstanceId("demo-instance");
const orchAuth = (token: number) => ({
  projectId,
  holderAgentId: orchestratorId,
  holderInstanceId: instanceId,
  fencingToken: token,
});

const seedPersonas: PersonaDefinition[] = [
  {
    id: parsePersonaId("orchestrator"),
    version: "1",
    name: "Orchestrator",
    role: "orchestrator",
    description: "Coordinates specialists",
    communication: { canSpawn: true, canMessageAgents: true, canMessageOrchestrator: true, canMessageHuman: false },
  },
  {
    id: parsePersonaId("reviewer"),
    version: "1",
    name: "Reviewer",
    role: "specialist",
    description: "Reviews changes",
    communication: { canSpawn: false, canMessageAgents: true, canMessageOrchestrator: false, canMessageHuman: false },
  },
];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function buildMessage(to: string, text: string): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(`msg-${randomUUID().slice(0, 8)}`),
    idempotencyKey: `idem-${randomUUID().slice(0, 8)}`,
    correlationId: "demo-correlation",
    projectId,
    from: orchestratorId,
    to: parseAgentId(to),
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text },
    createdAt: new Date().toISOString(),
  };
}

async function main(): Promise<void> {
  console.log(`== Multi-Agent Orchestration — Milestone 1.5 demo (${live ? "LIVE" : "safe"} mode) ==\n`);

  const socketDir = mkdtempSync(join(tmpdir(), "broker-"));
  const socketPath = join(socketDir, "broker.sock");
  const dbPath = join(socketDir, "broker.db");

  // --- Phase 1: boot the broker via the restart-recovery startup sequence ---
  const root1 = createBrokerCompositionRoot({
    dbPath,
    live,
    socketPath,
    personaSeed: seedPersonas,
    ...(live ? { surfaceBackend: createCmuxSurfaceBackend() } : {}),
  });
  const server = createBrokerServer(root1.brokerClient, socketPath, root1);
  // startBroker re-acquires the persisted lease, reopens the socket, and runs
  // broker restart recovery (§20.3). On a cold boot there are no live agents
  // yet, so recovery simply emits broker.restarted and retains the lease.
  const lease1 = await startBroker(root1, server, {
    projectId,
    orchestratorId,
    instanceId,
    reconnectWaitMs: 200,
  });
  console.log(`[boot] acquired lease: token=${lease1.fencingToken}`);

  const client = new SocketBrokerClient(socketPath);
  await client.connect();
  const token = lease1.fencingToken;
  await client.authenticate(orchAuth(token));

  const loop = new LeaseRenewalLoop(root1.leaseService, {
    onStale: (lease) => console.log(`[renewal] lease went stale, standing down (last token=${lease.fencingToken})`),
  });
  loop.start(lease1, 150);
  await sleep(500);
  loop.stop();
  console.log(`[renewal] heartbeat advanced fencing token -> ${loop.currentLease?.fencingToken} (stale=${loop.isStale})`);

  console.log(`[broker] current fencing token = ${token}`);

  const spawn = await client.requestSpawn(orchAuth(token), {
    projectId,
    persona: parsePersonaId("reviewer"),
    idempotencyKey: "spawn-reviewer-1",
  });
  console.log(`[broker] spawned specialist: ${spawn.agentId} (token ${token} accepted)`);

  const receipt = await client.send(buildMessage(spawn.agentId, "review the diff"), { kind: "orchestrator", auth: orchAuth(token) });
  console.log(`[broker] message ${receipt.messageId}: ${receipt.status}`);

  // --- Phase 2: simulate a broker kill mid-run, then restart + recover ---
  // The old broker process is gone; tear down its server socket and build a
  // fresh composition root over the SAME SQLite db (durable state survives).
  await client.close();
  await server.stop();
  const root2 = createBrokerCompositionRoot({
    dbPath,
    live,
    socketPath,
    personaSeed: seedPersonas,
    ...(live ? { surfaceBackend: createCmuxSurfaceBackend() } : {}),
  });
  const server2 = createBrokerServer(root2.brokerClient, socketPath, root2);
  // The restarted broker re-acquires the SAME lease (heartbeat renewal -> same
  // token), reopens the socket, and runs recovery. The spawned specialist's
  // connection died with the old process, so recovery marks it disconnected;
  // with no reconnect within the window, its run is marked `lost` and its task
  // `orphaned` while its workspace/artifacts are preserved.
  const recovered = await startBroker(root2, server2, {
    projectId,
    orchestratorId,
    instanceId,
    reconnectWaitMs: 0,
  });
  console.log(`[recover] restart acquired persisted lease: token=${recovered.fencingToken} (continuous=${recovered.fencingToken >= token})`);

  const recoveredAgent = await root2.brokerClient.getAgent(spawn.agentId);
  console.log(`[recover] specialist after restart: status=${recoveredAgent?.status} run=${recoveredAgent?.activeRunId ?? "none"}`);

  const client2 = new SocketBrokerClient(socketPath);
  await client2.connect();
  await client2.authenticate(orchAuth(recovered.fencingToken));

  // --- Phase 3: fencing — a second orchestrator instance is rejected (no duplicate orchestrator) ---
  // While the recovered broker holds the lease, a different instance trying to
  // startBroker must be fenced by the lease (M5-7 §20.4 split-brain prevention).
  let fenced = false;
  try {
    await root2.leaseService.acquireOrchestrator(
      projectId,
      orchestratorId,
      parseInstanceId("impostor-instance"),
    );
  } catch (error) {
    fenced = error instanceof OrchestratorLeaseConflictError;
    console.log(`[fence] second orchestrator rejected: ${fenced ? "✓" : (error as Error).message}`);
  }

  const agents = await client2.listAgents({ projectId });
  console.log(`[broker] registered agents (${agents.length}): ${agents.map((a) => a.agentId).join(", ")}`);

  await client2.requestRelease(orchAuth(recovered.fencingToken), { projectId, agentId: spawn.agentId });
  console.log(`[broker] released specialist: ${spawn.agentId}`);

  await client2.close();
  await server2.stop();
  console.log("\ndemo complete.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
