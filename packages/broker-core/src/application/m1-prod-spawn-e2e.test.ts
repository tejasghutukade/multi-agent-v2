import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  orchestratorAgentId,
  parseInstanceId,
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseSessionId,
  type AgentId,
} from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { PersonaDefinition } from "@contracts/persona";
import type { JsonRpcRequest } from "@broker/broker-transport-unix";
import { createBrokerCompositionRoot, createBrokerServer } from "@broker-core/composition/composition-root";
import { withLiveTerminalBackend } from "../test-support/live-terminal-backend";
import { SocketBrokerClient } from "@broker-core/application/broker-client";

const PROJECT_ID = parseProjectId("m1p");
const ORCHESTRATOR_ID = orchestratorAgentId(PROJECT_ID);
const INSTANCE_ID = parseInstanceId("m1p-instance");

const reviewerPersona: PersonaDefinition = {
  id: parsePersonaId("reviewer"),
  version: "1",
  name: "Reviewer",
  role: "specialist",
  description: "Reviews changes",
  communication: {
    canSpawn: false,
    canMessageAgents: true,
    canMessageOrchestrator: false,
    canMessageHuman: false,
  },
};

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
}

/**
 * Variant of the M1.5 flow that explicitly exercises the PRODUCTION spawn path:
 * `createBrokerCompositionRoot({ live: true })` wires `PiRuntimeAdapter` with
 * `ProcessPiCli`, which spawns `agent-connector-bin.ts` as a *real* child
 * process (not the `SafePiCli` no-op used by unit tests). The `conn-` session
 * id prefix is `ProcessPiCli`'s signature, proving a real process was launched
 * and connected over the unix socket.
 */
const RUN_LIVE_CMUX_TESTS = !!process.env.RUN_LIVE_CMUX_TESTS; // opt-in: these spawn real cmux panes
(RUN_LIVE_CMUX_TESTS ? describe : describe.skip)("M1 — production ProcessPiCli spawn (real child process)", () => {
  let cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanup.reverse()) await fn();
    cleanup = [];
  });

  it("spawns a real specialist process that connects, replies, and is released", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m1p-"));
    const socketPath = join(dir, "broker.sock");
    const dbPath = join(dir, "broker.db");
    const replies: AgentMessage[] = [];

    const root = createBrokerCompositionRoot(withLiveTerminalBackend({
      dbPath,
      live: true,
      socketPath,
      personaSeed: [reviewerPersona],
    }));
    const server = createBrokerServer(root.brokerClient, socketPath, root);
    await server.start();
    cleanup.push(() => server.stop());

    const orch = new SocketBrokerClient(socketPath);
    await orch.connect();
    cleanup.push(() => orch.close());

    const lease = await root.leaseService.acquireOrchestrator(PROJECT_ID, ORCHESTRATOR_ID, INSTANCE_ID);
    const auth = {
      projectId: PROJECT_ID,
      holderAgentId: ORCHESTRATOR_ID,
      holderInstanceId: INSTANCE_ID,
      fencingToken: lease.fencingToken,
    };
    await orch.authenticate(auth);

    orch.onNotification((req: JsonRpcRequest) => {
      if (req.method === "message") {
        replies.push((req.params as { message: AgentMessage }).message);
      }
    });

    const spawn = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "spawn-reviewer-prod-1",
      initialTask: { title: "Review PR", description: "Check the diff" },
    });
    const agentId: AgentId = spawn.agentId;
    cleanup.push(() =>
      root.runtime.shutdown(parseSessionId(`conn-${agentId}`)).catch(() => undefined),
    );

    // Production spawn proof: ProcessPiCli returns a `conn-<agentId>` session id,
    // whereas the SafePiCli no-op would return `safe-<agentId>`.
    const spawned = await root.registry.get(agentId);
    expect(spawned?.sessionId?.startsWith("conn-")).toBe(true);

    // 1) The real child process connects and claims its pre-registered record.
    await waitFor(
      async () => (await root.registry.get(agentId))?.status === "ready",
      20000,
    );

    // 2) The real process receives the initial task over the socket and
    // acknowledges it. Per M6-1 (WB-0030) reply routing, a `reply` may only cite
    // a `question`; the initial spawn task is a one-way message, so the agent
    // acknowledges it with a normal message (not a `reply`). We assert the
    // agent sent a response, not a reply.
    await waitFor(
      async () => replies.some((m) => m.from === agentId),
      20000,
    );

    // 3) Orchestrator signals release; the real process settles and exits.
    await orch.send(
      {
        schemaVersion: 1,
        messageId: parseMessageId(`msg-release-${Date.now()}`),
        idempotencyKey: `idem-release-${Date.now()}`,
        correlationId: "m1p-release",
        projectId: PROJECT_ID,
        from: ORCHESTRATOR_ID,
        to: agentId,
        type: "instruction",
        requestedDelivery: "nextTurn",
        urgency: "normal",
        expectsReply: false,
        body: { text: "please finish", metadata: { release: true } },
        createdAt: new Date().toISOString(),
      },
      { kind: "orchestrator", auth },
    );

    await waitFor(
      async () => (await root.registry.get(agentId))?.status === "settled",
      20000,
    );

    // 4) Graceful release terminates the real process and the agent record.
    const released = await orch.requestRelease(auth, { projectId: PROJECT_ID, agentId, mode: "graceful" });
    expect(released.mode).toBe("graceful");

    const record = await root.registry.get(agentId);
    expect(record?.status).toBe("terminated");

    // 5) The orchestrator lease remains held throughout.
    expect(await root.leaseService.validate(auth)).toBe(true);
  }, 30000);
});
