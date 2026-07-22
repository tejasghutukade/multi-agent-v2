/**
 * Production BrokerServer identity + delivery + ack smoke.
 *
 * Exercises the wired ConnectionIdentityRegistry + ClientMessageDeliveryService
 * path using real production RPCs (authenticate / register / send / acknowledge /
 * reconnect) — not the prototype present_identity wire.
 *
 * Run: npm run broker:identity-delivery-smoke
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import type { JsonRpcRequest } from "@broker/broker-transport-unix";
import { SocketBrokerClient } from "@broker-core/application/broker-client";
import {
  createBrokerCompositionRoot,
  createBrokerServer,
} from "@broker-core/composition/composition-root";
import {
  orchestratorAgentId,
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseSessionId,
  type AgentId,
} from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { PersonaDefinition } from "@contracts/persona";

const PROJECT_ID = parseProjectId("idsmoke");
const ORCHESTRATOR_ID = orchestratorAgentId(PROJECT_ID);
const INSTANCE_ID = parseInstanceId("idsmoke-instance");
const AGENT_ID = parseAgentId("idsmoke:reviewer:1");
const SESSION_ID = parseSessionId("sess-idsmoke-1");
const RECONNECT_CREDENTIAL = "reconn-idsmoke-1";

const reviewerPersona: PersonaDefinition = {
  id: parsePersonaId("reviewer"),
  version: "1",
  name: "Reviewer",
  role: "specialist",
  description: "Reviews changes",
  communication: {
    canSpawn: false,
    canMessageAgents: true,
    canMessageOrchestrator: true,
    canMessageHuman: false,
  },
};

function step(n: number, label: string): void {
  console.log(`\n[${n}] ${label}`);
}

function makeMessage(to: AgentId, text: string, from: AgentId = ORCHESTRATOR_ID): AgentMessage {
  const id = randomUUID().slice(0, 8);
  return {
    schemaVersion: 1,
    messageId: parseMessageId(`msg-${id}`),
    idempotencyKey: `idem-${id}`,
    correlationId: "c-idsmoke",
    projectId: PROJECT_ID,
    from,
    to,
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text },
    createdAt: new Date().toISOString(),
  };
}

function collectMessages(
  client: SocketBrokerClient,
  timeoutMs: number,
): Promise<AgentMessage[]> {
  const received: AgentMessage[] = [];
  client.onNotification((req: JsonRpcRequest) => {
    if (req.method === "message") {
      received.push((req.params as { message: AgentMessage }).message);
    }
  });
  return new Promise((resolve) => {
    setTimeout(() => resolve(received), timeoutMs);
  });
}

async function waitForMessage(
  client: SocketBrokerClient,
  timeoutMs = 8_000,
): Promise<AgentMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timeout waiting for message (${timeoutMs}ms)`)),
      timeoutMs,
    );
    client.onNotification((req: JsonRpcRequest) => {
      if (req.method !== "message") return;
      clearTimeout(timer);
      resolve((req.params as { message: AgentMessage }).message);
    });
  });
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ma2-idsmoke-"));
  const dbPath = join(dir, "broker.db");
  const socketPath = join(dir, "broker.sock");

  console.log("== production identity + delivery smoke ==");
  console.log(`socket=${socketPath}`);

  const root = createBrokerCompositionRoot({
    dbPath,
    live: false,
    socketPath,
    personaSeed: [reviewerPersona],
    projectSeed: [{ projectId: PROJECT_ID, repoRoot: dir, baseBranch: "main" }],
    heartbeatTimeoutMs: 30_000,
  });
  const server = createBrokerServer(root.brokerClient, socketPath, root);
  await server.start();

  try {
    step(1, "Boot BrokerServer (identity registry + delivery wired)");
    console.log("  ok: server listening");

    step(2, "Orchestrator authenticate (identity bind + live enroll)");
    const orch = new SocketBrokerClient(socketPath);
    await orch.connect();
    const lease = await root.leaseService.acquireOrchestrator(
      PROJECT_ID,
      ORCHESTRATOR_ID,
      INSTANCE_ID,
    );
    const auth = {
      projectId: PROJECT_ID,
      holderAgentId: ORCHESTRATOR_ID,
      holderInstanceId: INSTANCE_ID,
      fencingToken: lease.fencingToken,
    };
    await orch.authenticate(auth);
    console.log(`  ok: authenticated holder=${ORCHESTRATOR_ID} token=${lease.fencingToken}`);

    step(3, "Agent register then disconnect (go offline)");
    const connA = parseConnectionId(`conn-${randomUUID().slice(0, 8)}`);
    let agent = new SocketBrokerClient(socketPath);
    await agent.connect();
    await agent.register({
      projectId: PROJECT_ID,
      agentId: AGENT_ID,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "ready",
      connectionId: connA,
      sessionId: SESSION_ID,
      reconnectCredential: RECONNECT_CREDENTIAL,
    });
    console.log(`  ok: registered ${AGENT_ID}`);
    await agent.close();
    await new Promise((r) => setTimeout(r, 100));
    console.log("  ok: agent socket closed (not live)");

    step(4, "Orchestrator send while agent offline (persist via Broker.send)");
    const offlineText = "mailbox: please review auth";
    const offlineMsg = makeMessage(AGENT_ID, offlineText);
    const receipt = await orch.send(offlineMsg, { kind: "orchestrator", auth });
    if (receipt.status === "rejected") {
      throw new Error(`offline send rejected: ${receipt.reason}`);
    }
    const stored = await root.messageRepository.findById(offlineMsg.messageId);
    if (!stored || stored.acknowledgedAt !== null) {
      throw new Error("expected unacked stored message after offline send");
    }
    console.log(`  ok: send status=${receipt.status}; stored unacked`);

    step(5, "Agent re-register → onClientConnected flushes unacked");
    agent = new SocketBrokerClient(socketPath);
    await agent.connect();
    const flushPending = waitForMessage(agent);
    const connB = parseConnectionId(`conn-${randomUUID().slice(0, 8)}`);
    await agent.register({
      projectId: PROJECT_ID,
      agentId: AGENT_ID,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "ready",
      connectionId: connB,
      sessionId: SESSION_ID,
      reconnectCredential: RECONNECT_CREDENTIAL,
    });
    const flushed = await flushPending;
    if (flushed.body?.text !== offlineText) {
      throw new Error(`unexpected flush: ${JSON.stringify(flushed.body)}`);
    }
    console.log(`  ok: flushed "${flushed.body.text}" (${flushed.messageId})`);

    const listedLive = await orch.listAgents({ projectId: PROJECT_ID });
    const liveView = listedLive.find((a) => a.agentId === AGENT_ID);
    if (!liveView?.connected) {
      throw new Error(`expected listAgents connected=true after register, got ${JSON.stringify(liveView)}`);
    }
    console.log("  ok: listAgents connected=true (live)");

    step(6, "Agent acknowledge flushed message");
    await agent.acknowledge(flushed.messageId);
    const afterAck = await root.messageRepository.findById(flushed.messageId);
    if (!afterAck?.acknowledgedAt) {
      throw new Error("expected acknowledgedAt after ack");
    }
    console.log("  ok: acknowledged");

    step(7, "Live send → immediate push → ack");
    const liveText = "live: follow-up question";
    const livePending = waitForMessage(agent);
    const liveMsg = makeMessage(AGENT_ID, liveText);
    const liveReceipt = await orch.send(liveMsg, { kind: "orchestrator", auth });
    if (liveReceipt.status === "rejected") {
      throw new Error(`live send rejected: ${liveReceipt.reason}`);
    }
    const liveReceived = await livePending;
    if (liveReceived.body?.text !== liveText) {
      throw new Error(`unexpected live: ${JSON.stringify(liveReceived.body)}`);
    }
    await agent.acknowledge(liveReceived.messageId);
    console.log(`  ok: live delivered "${liveReceived.body.text}" and acked`);

    step(8, "Disconnect + reconnect → no replay of acked messages");
    await agent.disconnect({ agentId: AGENT_ID });
    await agent.close();
    await new Promise((r) => setTimeout(r, 100));

    const listedOffline = await orch.listAgents({ projectId: PROJECT_ID });
    const offlineView = listedOffline.find((a) => a.agentId === AGENT_ID);
    if (offlineView?.connected) {
      throw new Error(`expected listAgents connected=false after disconnect, got ${JSON.stringify(offlineView)}`);
    }
    console.log("  ok: listAgents connected=false (offline)");

    const agent2 = new SocketBrokerClient(socketPath);
    await agent2.connect();
    const replayPending = collectMessages(agent2, 800);
    const reconnect = await agent2.reconnect({
      agentId: AGENT_ID,
      sessionId: SESSION_ID,
      previousConnectionId: connB,
      reconnectCredential: RECONNECT_CREDENTIAL,
    });
    if (reconnect.replayedMessageIds.length !== 0) {
      throw new Error(
        `expected replayedMessageIds=[], got ${JSON.stringify(reconnect.replayedMessageIds)}`,
      );
    }
    const replayed = await replayPending;
    if (replayed.length > 0) {
      throw new Error(`expected no push replay after ack, got ${JSON.stringify(replayed)}`);
    }
    console.log("  ok: reconnect reported 0 owed; no agent_message push");

    const listedReconn = await orch.listAgents({ projectId: PROJECT_ID });
    const reconnView = listedReconn.find((a) => a.agentId === AGENT_ID);
    if (!reconnView?.connected) {
      throw new Error(`expected listAgents connected=true after reconnect, got ${JSON.stringify(reconnView)}`);
    }
    console.log("  ok: listAgents connected=true after reconnect");

    step(9, "requestRelease → delivery unbound (connected=false)");
    await orch.requestRelease(auth, {
      projectId: PROJECT_ID,
      agentId: AGENT_ID,
      mode: "immediate",
    });
    const listedReleased = await orch.listAgents({ projectId: PROJECT_ID });
    const releasedView = listedReleased.find((a) => a.agentId === AGENT_ID);
    if (releasedView?.connected) {
      throw new Error(
        `expected listAgents connected=false after release, got ${JSON.stringify(releasedView)}`,
      );
    }
    console.log(`  ok: released; listAgents connected=false status=${releasedView?.status}`);

    await agent2.close();
    await orch.close();
    console.log("\n== smoke ok ==");
  } finally {
    await server.stop();
    root.heartbeatMonitor.stop();
  }
}

main().catch((error) => {
  console.error("\n== smoke failed ==\n", error);
  process.exit(1);
});
