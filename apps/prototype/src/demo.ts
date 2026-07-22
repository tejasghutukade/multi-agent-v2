/**
 * Smoke demo for the prototype broker (safe mode by default; --live for cmux).
 *
 * Exercises: list_agents → spawn (task materialize) → connect → flush → publish result
 * → get_task_status → messaging → disconnect/reconnect → release.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { NodeUnixSocketEndpointClient } from "@broker/broker-transport-unix";
import { parseAgentId, parseMessageId, parseSurfaceId } from "@contracts/ids";
import type { RunResult } from "@contracts/runs";
import { draftAgentMessage, serializeSendAgentMessageRequest, parseAgentMessageNotification, type SendAgentMessageResponse } from "@contracts/wire/agent-message-wire";

import { createPrototypeComposition } from "./composition.js";
import { resolvePrototypeConfig, ORCHESTRATOR_AGENT_ID, packageRoot } from "./config.js";
import { startPrototypeServer } from "./prototype-server.js";

type AgentRow = {
  id: string;
  name: string;
  role: string;
  description: string;
  live?: boolean;
};

type WireResponse = {
  id: string;
  ok: boolean;
  agents?: AgentRow[];
  spawned?: boolean;
  delivered?: string;
  released?: boolean;
  surfaceId?: string;
  agentId?: string;
  taskId?: string;
  runId?: string;
  command?: string;
  result?: RunResult;
  task?: unknown;
  results?: RunResult[];
  active?: unknown;
  error?: string;
};

function formatLive(agents: AgentRow[]): string {
  return agents.map((a) => `${a.id}=${a.live === true}`).join(",");
}

function requireLive(
  agents: AgentRow[] | undefined,
  agentId: string,
  expected: boolean,
): void {
  const row = (agents ?? []).find((a) => a.id === agentId);
  if (!row) throw new Error(`list_agents missing ${agentId}`);
  if (row.live !== expected) {
    throw new Error(`expected ${agentId}.live=${expected}, got ${row.live}`);
  }
}

async function request(
  client: NodeUnixSocketEndpointClient,
  payload: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<WireResponse> {
  const id = String(payload.id);
  client.write(`${JSON.stringify(payload)}\n`);
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${id}`)), timeoutMs);
    const onData = (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        try {
          const response = JSON.parse(line) as WireResponse;
          if (response.id === id) {
            clearTimeout(timer);
            resolve(response);
          }
        } catch {
          // ignore
        }
      }
    };
    client.onData(onData);
  });
}

async function waitForMessage(
  client: NodeUnixSocketEndpointClient,
  timeoutMs = 10_000,
): Promise<{ text: string; messageId: string }> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("timeout waiting for agent_message")), timeoutMs);
    const onData = (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        try {
          const message = parseAgentMessageNotification(line);
          clearTimeout(timer);
          resolve({ text: message.body.text, messageId: String(message.messageId) });
        } catch {
          // ignore non-message lines
        }
      }
    };
    client.onData(onData);
  });
}

function collectMessages(
  client: NodeUnixSocketEndpointClient,
  ms: number,
): Promise<string[]> {
  return new Promise((resolve) => {
    const texts: string[] = [];
    let buffer = "";
    setTimeout(() => resolve(texts), ms);
    client.onData((chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        try {
          texts.push(parseAgentMessageNotification(line).body.text);
        } catch {
          // ignore
        }
      }
    });
  });
}

async function main(): Promise<void> {
  const live = process.argv.includes("--live");
  const dir = mkdtempSync(join(tmpdir(), "ma2-proto-"));
  const socketPath = join(dir, "prototype.sock");
  const projectLocation = process.cwd();

  console.log(`== ma2-prototype demo (${live ? "LIVE" : "safe"}) ==\n`);

  const config = resolvePrototypeConfig({
    socketPath,
    projectLocation,
    personasDir: join(packageRoot(), "personas"),
    live,
  });
  const root = createPrototypeComposition(config);
  const endpoint = await startPrototypeServer(root);

  const orch = new NodeUnixSocketEndpointClient({ socketPath });
  await orch.connect();
  const idRes = await request(orch, {
    id: "id-orch",
    type: "present_identity",
    credentials: {
      kind: "orchestrator",
      projectId: String(config.projectId),
      holderAgentId: String(ORCHESTRATOR_AGENT_ID),
      holderInstanceId: "demo-instance",
      fencingToken: 1,
    },
  });
  if (!idRes.ok) throw new Error(idRes.error);
  console.log("orchestrator identity ok");

  const list = await request(orch, { id: "list-1", type: "list_agents" });
  if (!list.ok) throw new Error(list.error);
  for (const a of list.agents ?? []) {
    if (a.live) throw new Error(`expected all offline before connect, got ${a.id} live`);
  }
  console.log(`list live (before): ${formatLive(list.agents ?? [])}`);

  const spawn = await request(orch, {
    id: "spawn-1",
    type: "spawn_agent",
    persona: "reviewer",
    message: "Review the auth module",
  });
  if (!spawn.ok) throw new Error(spawn.error);
  if (!spawn.taskId || !spawn.runId) throw new Error("expected taskId and runId from spawn");
  console.log(
    `spawn_agent: spawned=${spawn.spawned} delivered=${spawn.delivered} surface=${spawn.surfaceId ?? "n/a"} task=${spawn.taskId} run=${spawn.runId}`,
  );
  if (spawn.command) console.log(`command: ${spawn.command}`);
  if (!spawn.surfaceId) throw new Error("expected surfaceId from spawn");
  const spawnedSurfaceId = parseSurfaceId(spawn.surfaceId);
  if (!(await root.surfaces.exists(spawnedSurfaceId))) {
    throw new Error(`expected surface ${spawn.surfaceId} to exist after spawn`);
  }
  console.log(`surface exists after spawn: ${spawn.surfaceId}`);

  // Agent connects later and should receive the mailbox message.
  // onData must be registered after connect (NodeUnixSocketEndpointClient).
  const agent = new NodeUnixSocketEndpointClient({ socketPath });
  await agent.connect();
  const pending = waitForMessage(agent, live ? 60_000 : 5_000);
  const agentId = await request(agent, {
    id: "id-agent",
    type: "present_identity",
    credentials: {
      kind: "agent",
      projectId: String(config.projectId),
      agentId: "reviewer",
      connectionId: `conn-${randomUUID().slice(0, 8)}`,
    },
  });
  if (!agentId.ok) throw new Error(agentId.error);

  const listLive = await request(orch, { id: "list-2", type: "list_agents" });
  if (!listLive.ok) throw new Error(listLive.error);
  requireLive(listLive.agents, "reviewer", true);
  console.log(`list live (connected): ${formatLive(listLive.agents ?? [])}`);

  const flushed = await pending;
  console.log(`mailbox flush: "${flushed.text}"`);
  if (!flushed.text.includes(spawn.taskId)) {
    throw new Error(`expected flush to mention taskId ${spawn.taskId}`);
  }
  const ackFlush = await request(agent, {
    id: "ack-flush",
    type: "acknowledge",
    messageId: flushed.messageId,
  });
  if (!ackFlush.ok) throw new Error(ackFlush.error ?? "ack flush failed");

  const publishSummary = "ACK reviewer: auth looks ok";
  const publish = await request(agent, {
    id: "publish-1",
    type: "publish_run_result",
    outcome: "completed",
    summary: publishSummary,
  });
  if (!publish.ok) throw new Error(publish.error ?? "publish failed");
  if (publish.result?.summary !== publishSummary) {
    throw new Error(`unexpected publish result: ${JSON.stringify(publish.result)}`);
  }
  console.log(`publish_run_result: outcome=${publish.result?.outcome} run=${publish.runId}`);

  const status = await request(orch, {
    id: "status-1",
    type: "get_task_status",
    taskId: spawn.taskId,
  });
  if (!status.ok) throw new Error(status.error ?? "get_task_status failed");
  if (!status.result || status.result.summary !== publishSummary) {
    throw new Error(`expected status result summary, got ${JSON.stringify(status.result)}`);
  }
  console.log(`get_task_status: outcome=${status.result.outcome} summary="${status.result.summary}"`);

  const conflict = await request(agent, {
    id: "publish-2",
    type: "publish_run_result",
    outcome: "failed",
    summary: "different summary should conflict",
  });
  if (conflict.ok) throw new Error("expected conflicting publish to fail");
  console.log(`publish conflict: ${conflict.error}`);

  const idempotent = await request(agent, {
    id: "publish-3",
    type: "publish_run_result",
    outcome: "completed",
    summary: publishSummary,
  });
  if (!idempotent.ok) throw new Error(idempotent.error ?? "idempotent publish failed");
  console.log("publish idempotent same payload: ok");

  // Live send while connected.
  const msg = draftAgentMessage({
    projectId: config.projectId,
    from: ORCHESTRATOR_AGENT_ID,
    to: parseAgentId("reviewer"),
    text: "Also check tests",
    messageId: parseMessageId(`msg-${randomUUID().slice(0, 8)}`),
  });
  const livePending = waitForMessage(agent, 5_000);
  const sendId = "send-1";
  orch.write(serializeSendAgentMessageRequest(sendId, msg));
  const sendRes = await new Promise<SendAgentMessageResponse>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("send timeout")), 5_000);
    orch.onData((chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        try {
          const response = JSON.parse(line) as SendAgentMessageResponse;
          if (response.id === sendId) {
            clearTimeout(timer);
            resolve(response);
          }
        } catch {
          // ignore
        }
      }
    });
  });
  if (!sendRes.ok) throw new Error(sendRes.error ?? "send failed");
  const liveMsg = await livePending;
  console.log(`live send (${sendRes.delivery}): "${liveMsg.text}"`);
  const ackLive = await request(agent, {
    id: "ack-live",
    type: "acknowledge",
    messageId: liveMsg.messageId,
  });
  if (!ackLive.ok) throw new Error(ackLive.error ?? "ack live failed");

  // Specialist reply (agent → orchestrator).
  const reply = draftAgentMessage({
    projectId: config.projectId,
    from: parseAgentId("reviewer"),
    to: ORCHESTRATOR_AGENT_ID,
    text: "ACK reviewer: auth looks ok",
    messageId: parseMessageId(`msg-${randomUUID().slice(0, 8)}`),
  });
  const replyPending = waitForMessage(orch, 5_000);
  const replyId = "send-reply";
  agent.write(serializeSendAgentMessageRequest(replyId, reply));
  const replyRes = await new Promise<SendAgentMessageResponse>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("reply send timeout")), 5_000);
    agent.onData((chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        try {
          const response = JSON.parse(line) as SendAgentMessageResponse;
          if (response.id === replyId) {
            clearTimeout(timer);
            resolve(response);
          }
        } catch {
          // ignore
        }
      }
    });
  });
  if (!replyRes.ok) throw new Error(replyRes.error ?? "reply send failed");
  const replyMsg = await replyPending;
  console.log(`specialist reply (${replyRes.delivery}): "${replyMsg.text}"`);
  const ackReply = await request(orch, {
    id: "ack-reply",
    type: "acknowledge",
    messageId: replyMsg.messageId,
  });
  if (!ackReply.ok) throw new Error(ackReply.error ?? "ack reply failed");

  // Reconnect after acks: mailbox must not replay; list shows offline after disconnect.
  await agent.disconnect();
  await new Promise((r) => setTimeout(r, 100));

  const listOffline = await request(orch, { id: "list-3", type: "list_agents" });
  if (!listOffline.ok) throw new Error(listOffline.error);
  requireLive(listOffline.agents, "reviewer", false);
  console.log(`list live (after disconnect): ${formatLive(listOffline.agents ?? [])}`);

  const agent2 = new NodeUnixSocketEndpointClient({ socketPath });
  await agent2.connect();
  const replayPending = collectMessages(agent2, 800);
  const agent2Id = await request(agent2, {
    id: "id-agent-2",
    type: "present_identity",
    credentials: {
      kind: "agent",
      projectId: String(config.projectId),
      agentId: "reviewer",
      connectionId: `conn-${randomUUID().slice(0, 8)}`,
    },
  });
  if (!agent2Id.ok) throw new Error(agent2Id.error);
  const replayed = await replayPending;
  if (replayed.length > 0) {
    throw new Error(`expected no replay after ack, got: ${JSON.stringify(replayed)}`);
  }
  console.log("reconnect after ack: no replay");

  const listLive2 = await request(orch, { id: "list-4", type: "list_agents" });
  if (!listLive2.ok) throw new Error(listLive2.error);
  requireLive(listLive2.agents, "reviewer", true);
  console.log(`list live (reconnected): ${formatLive(listLive2.agents ?? [])}`);

  const release = await request(orch, {
    id: "release-1",
    type: "release_agent",
    agentId: "reviewer",
  });
  if (!release.ok) throw new Error(release.error);
  if (!release.released) throw new Error("expected release_agent released=true");
  if (await root.surfaces.exists(spawnedSurfaceId)) {
    throw new Error(`expected surface ${spawn.surfaceId} gone after release`);
  }
  console.log(`release_agent: released=${release.released} surface=${release.surfaceId ?? "n/a"}`);

  const listAfterRelease = await request(orch, { id: "list-5", type: "list_agents" });
  if (!listAfterRelease.ok) throw new Error(listAfterRelease.error);
  requireLive(listAfterRelease.agents, "reviewer", false);
  console.log(`list live (after release): ${formatLive(listAfterRelease.agents ?? [])}`);

  const releaseAgain = await request(orch, {
    id: "release-2",
    type: "release_agent",
    agentId: "reviewer",
  });
  if (!releaseAgain.ok) throw new Error(releaseAgain.error);
  if (releaseAgain.released) throw new Error("expected second release to be idempotent released=false");
  console.log("release_agent idempotent: released=false");

  console.log("\n== demo ok ==");
  await agent2.disconnect().catch(() => undefined);
  await orch.disconnect().catch(() => undefined);
  await endpoint.close();
  process.exit(0);
}

main().catch((error) => {
  console.error("demo failed:", error);
  process.exit(1);
});
