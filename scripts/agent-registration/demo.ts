/**
 * Agent registration demo — direct exercise of AgentRegistrationService (no socket).
 *
 *   npm run registration:demo
 *   npm run registration:demo -- walkthrough
 *   npm run registration:demo -- register
 *   npm run registration:demo -- get <agentId>
 *   npm run registration:demo -- list
 *   npm run registration:demo -- heartbeat <agentId> <connectionId> [status]
 *   npm run registration:demo -- disconnect <agentId>
 *   npm run registration:demo -- reconnect <agentId>
 */

import { AgentRegistrationService } from "../../packages/broker-core/src/application/agent-registration-service.js";
import { FakeClock } from "../../packages/broker-core/src/infrastructure/in-memory/fake-clock.js";
import { DeterministicIdGenerator } from "../../packages/broker-core/src/infrastructure/in-memory/deterministic-id-generator.js";
import { RecordingAuditLogger } from "../../packages/broker-core/src/infrastructure/in-memory/recording-audit-logger.js";
import { InMemoryAgentRegistry } from "../../packages/broker-core/src/infrastructure/in-memory/in-memory-agent-registry.js";
import { InMemoryMessageRepository } from "../../packages/broker-core/src/infrastructure/in-memory/in-memory-message-repository.js";
import type { AgentView } from "../../packages/contracts/src/agents.js";
import type { AgentMessage } from "../../packages/contracts/src/messages.js";
import {
  parseAgentId,
  parseConnectionId,
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  parseWorkspaceId,
} from "../../packages/contracts/src/ids.js";

const DEMO_PROJECT = parseProjectId("demo");
const DEMO_AGENT = parseAgentId("demo:reviewer:1");
const DEMO_ORCHESTRATOR = parseAgentId("demo:orchestrator");
const DEMO_SESSION = parseSessionId("sess-demo-1");
const DEMO_CONN_A = parseConnectionId("conn-a");
const DEMO_CREDENTIAL = "reconn-secret-1";

function usage(): never {
  console.log(`
Agent registration demo (direct — no broker socket)

  npm run registration:demo
  npm run registration:demo -- walkthrough
  npm run registration:demo -- register
  npm run registration:demo -- get <agentId>
  npm run registration:demo -- list
  npm run registration:demo -- heartbeat <agentId> <connectionId> [status]
  npm run registration:demo -- disconnect <agentId>
  npm run registration:demo -- reconnect <agentId>
`);
  process.exit(1);
}

function log(step: string, detail?: string): void {
  if (detail) console.log(`${step.padEnd(18)} → ${detail}`);
  else console.log(step);
}

function formatView(view: AgentView): string {
  const parts = [
    `agentId=${view.agentId}`,
    `persona=${view.persona}`,
    `role=${view.role}`,
    `status=${view.status}`,
    `connected=${view.connected}`,
  ];
  if (view.activeTaskId) parts.push(`task=${view.activeTaskId}`);
  if (view.activeRunId) parts.push(`run=${view.activeRunId}`);
  if (view.surfaceId) parts.push(`surface=${view.surfaceId}`);
  if (view.workspaceId) parts.push(`workspace=${view.workspaceId}`);
  return parts.join("  ");
}

function createService(): {
  service: AgentRegistrationService;
  clock: FakeClock;
  messages: InMemoryMessageRepository;
} {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const messages = new InMemoryMessageRepository();
  const service = new AgentRegistrationService({
    registry,
    messages,
    audit,
    clock,
    ids,
  });
  return { service, clock, messages };
}

async function runRegister(service: AgentRegistrationService): Promise<void> {
  const result = await service.register({
    projectId: DEMO_PROJECT,
    agentId: DEMO_AGENT,
    persona: parsePersonaId("reviewer"),
    role: "specialist",
    status: "starting",
    connectionId: null,
    sessionId: DEMO_SESSION,
    surfaceId: parseSurfaceId("surf-1"),
    workspaceId: parseWorkspaceId("ws-1"),
    activeTaskId: parseTaskId("task-1"),
    activeRunId: parseRunId("run-1"),
    reconnectCredential: DEMO_CREDENTIAL,
  });
  log("register", `agentId=${result.agentId} status=${result.status}`);
}

async function runGet(service: AgentRegistrationService, agentIdRaw: string): Promise<void> {
  const view = await service.getAgent(parseAgentId(agentIdRaw));
  if (!view) {
    log("get", `not found: ${agentIdRaw}`);
    return;
  }
  log("get", formatView(view));
}

async function runList(service: AgentRegistrationService): Promise<void> {
  const views = await service.listAgents({ projectId: DEMO_PROJECT });
  if (views.length === 0) {
    log("list", "no agents");
    return;
  }
  for (const view of views) log("agent", formatView(view));
}

async function runHeartbeat(
  service: AgentRegistrationService,
  agentIdRaw: string,
  connectionIdRaw: string,
  status?: string,
): Promise<void> {
  await service.heartbeat({
    agentId: parseAgentId(agentIdRaw),
    connectionId: parseConnectionId(connectionIdRaw),
    ...(status ? { status: status as "ready" | "working" | "connecting" } : {}),
  });
  const view = await service.getAgent(parseAgentId(agentIdRaw));
  log("heartbeat", view ? formatView(view) : "agent not found");
}

async function runDisconnect(service: AgentRegistrationService, agentIdRaw: string): Promise<void> {
  await service.disconnect({ agentId: parseAgentId(agentIdRaw) });
  const view = await service.getAgent(parseAgentId(agentIdRaw));
  log("disconnect", view ? formatView(view) : "agent not found");
}

async function runReconnect(service: AgentRegistrationService, agentIdRaw: string): Promise<void> {
  const agentId = parseAgentId(agentIdRaw);
  const view = await service.getAgent(agentId);
  if (!view) {
    log("reconnect", `not found: ${agentIdRaw}`);
    return;
  }
  const result = await service.reconnect({
    agentId,
    sessionId: DEMO_SESSION,
    previousConnectionId: DEMO_CONN_A,
    reconnectCredential: DEMO_CREDENTIAL,
  });
  log("reconnect", `connectionId=${result.connectionId} status=${result.status}`);
  if (result.replayedMessageIds.length > 0) {
    log("replayed", result.replayedMessageIds.join(", "));
  }
  const after = await service.getAgent(agentId);
  if (after) log("after", formatView(after));
}

function sampleMessage(to: typeof DEMO_AGENT, messageId: string, clock: FakeClock): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(messageId),
    idempotencyKey: `idem-${messageId}`,
    correlationId: "demo",
    projectId: DEMO_PROJECT,
    from: DEMO_ORCHESTRATOR,
    to,
    type: "task",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text: "finish the review" },
    createdAt: clock.now(),
  };
}

async function runWalkthrough(): Promise<void> {
  const { service, clock, messages } = createService();

  console.log("\n=== AgentRegistrationService walkthrough ===\n");

  console.log("--- 1) register specialist ---\n");
  await runRegister(service);
  await runGet(service, String(DEMO_AGENT));

  console.log("\n--- 2) list agents in project ---\n");
  await runList(service);

  console.log("\n--- 3) heartbeat: starting → connecting → ready ---\n");
  await service.heartbeat({
    agentId: DEMO_AGENT,
    connectionId: DEMO_CONN_A,
    status: "connecting",
  });
  await service.heartbeat({
    agentId: DEMO_AGENT,
    connectionId: DEMO_CONN_A,
    status: "ready",
  });
  await runGet(service, String(DEMO_AGENT));

  console.log("\n--- 4) queue an unacked message, then disconnect ---\n");
  const pending = sampleMessage(DEMO_AGENT, "msg-pending", clock);
  await messages.save({
    message: pending,
    status: "delivered",
    deliveredAt: clock.now(),
    acknowledgedAt: null,
  });
  log("mailbox", `saved ${pending.messageId} (unacknowledged)`);
  await runDisconnect(service, String(DEMO_AGENT));

  console.log("\n--- 5) reconnect (new connection + replay) ---\n");
  const result = await service.reconnect({
    agentId: DEMO_AGENT,
    sessionId: DEMO_SESSION,
    previousConnectionId: DEMO_CONN_A,
    reconnectCredential: DEMO_CREDENTIAL,
  });
  log("reconnect", `connectionId=${result.connectionId}`);
  log("replayed ids", result.replayedMessageIds.join(", ") || "(none)");
  log("note", "live push is owned by BrokerServer.onClientConnected, not registration");
  await runGet(service, String(DEMO_AGENT));

  console.log("\n--- 6) list agents after reconnect ---\n");
  await runList(service);

  console.log("\nDone.\n");
}

async function main(): Promise<void> {
  const [, , command, arg1, arg2, arg3] = process.argv;
  const cmd = command ?? "walkthrough";
  const { service } = createService();

  switch (cmd) {
    case "walkthrough":
      await runWalkthrough();
      return;
    case "register":
      await runRegister(service);
      return;
    case "get":
      if (!arg1) usage();
      await runGet(service, arg1);
      return;
    case "list":
      await runList(service);
      return;
    case "heartbeat":
      if (!arg1 || !arg2) usage();
      await runHeartbeat(service, arg1, arg2, arg3);
      return;
    case "disconnect":
      if (!arg1) usage();
      await runDisconnect(service, arg1);
      return;
    case "reconnect":
      if (!arg1) usage();
      await runReconnect(service, arg1);
      return;
    default:
      usage();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
