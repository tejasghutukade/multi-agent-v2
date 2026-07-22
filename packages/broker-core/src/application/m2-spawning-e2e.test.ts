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
import type { PersonaDefinition } from "@contracts/persona";
import {
  createBrokerCompositionRoot,
  createBrokerServer,
} from "@broker-core/composition/composition-root";
import { withLiveTerminalBackend } from "../test-support/live-terminal-backend";
import { SocketBrokerClient } from "@broker-core/application/broker-client";

const PROJECT_ID = parseProjectId("m2s");
const ORCHESTRATOR_ID = orchestratorAgentId(PROJECT_ID);
const INSTANCE_ID = parseInstanceId("m2s-instance");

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

const RUN_LIVE_CMUX_TESTS = !!process.env.RUN_LIVE_CMUX_TESTS; // opt-in: these spawn many real cmux panes
(RUN_LIVE_CMUX_TESTS ? describe : describe.skip)("M2 — multi-agent spawning (real child processes)", () => {
  let cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanup.reverse()) await fn();
    cleanup = [];
  });

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), "m2s-"));
    const socketPath = join(dir, "broker.sock");
    const dbPath = join(dir, "broker.db");
    const root = createBrokerCompositionRoot(withLiveTerminalBackend({
      dbPath,
      live: true,
      socketPath,
      personaSeed: [reviewerPersona],
      heartbeatTimeoutMs: 3000,
    }));
    const server = createBrokerServer(root.brokerClient, socketPath, root);
    await server.start();
    cleanup.push(() => server.stop());
    cleanup.push(() => root.heartbeatMonitor.stop());

    const orch = new SocketBrokerClient(socketPath);
    await orch.connect();
    cleanup.push(() => orch.close());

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

    orch.onNotification(() => undefined);
    return { root, orch, auth, socketPath };
  }

  it("spawns two reviewers with unique ids and independent panes; releasing one does not affect the other", async () => {
    const { root, orch, auth } = await setup();

    const a = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "spawn-reviewer-a",
      initialTask: { title: "Review PR A", description: "Check the diff" },
    });
    const b = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "spawn-reviewer-b",
      initialTask: { title: "Review PR B", description: "Check the diff" },
    });

    const agentA: AgentId = a.agentId;
    const agentB: AgentId = b.agentId;
    expect(agentA).not.toBe(agentB);
    cleanup.push(() =>
      root.runtime.shutdown(parseSessionId(`conn-${agentA}`)).catch(() => undefined),
    );
    cleanup.push(() =>
      root.runtime.shutdown(parseSessionId(`conn-${agentB}`)).catch(() => undefined),
    );

    await waitFor(async () => (await root.registry.get(agentA))?.connectionId !== null, 20000);
    await waitFor(async () => (await root.registry.get(agentB))?.connectionId !== null, 20000);

    // Release only A.
    await orch.requestRelease(auth, { projectId: PROJECT_ID, agentId: agentA, mode: "graceful" });
    await waitFor(async () => (await root.registry.get(agentA))?.status === "terminated", 20000);

    // B is unaffected: still registered and not terminated.
    const recordB = await root.registry.get(agentB);
    expect(recordB).not.toBeNull();
    expect(recordB?.status).not.toBe("terminated");
  }, 40000);

  it("repeating the same spawn request does not create a duplicate agent", async () => {
    const { root, orch, auth } = await setup();

    const first = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "spawn-reviewer-dup",
      initialTask: { title: "Review PR", description: "Check the diff" },
    });
    const agentId: AgentId = first.agentId;
    cleanup.push(() =>
      root.runtime.shutdown(parseSessionId(`conn-${agentId}`)).catch(() => undefined),
    );

    await waitFor(async () => (await root.registry.get(agentId))?.connectionId !== null, 20000);

    // Second, identical request is idempotent: it returns the existing agent
    // instead of spawning a duplicate pane.
    const second = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "spawn-reviewer-dup",
      initialTask: { title: "Review PR", description: "Check the diff" },
    });
    expect(second.agentId).toBe(agentId);

    const all = await root.registry.list({ projectId: PROJECT_ID });
    const reviewers = all.filter((r) => String(r.persona) === "reviewer");
    expect(reviewers).toHaveLength(1);
  }, 40000);

  it("a persistent agent becomes idle (reusable) on settle instead of terminating", async () => {
    const { root, orch, auth } = await setup();

    const spawn = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "spawn-reviewer-persistent",
      persistent: true,
      initialTask: { title: "Review PR", description: "Check the diff" },
    });
    const agentId: AgentId = spawn.agentId;
    cleanup.push(() =>
      root.runtime.shutdown(parseSessionId(`conn-${agentId}`)).catch(() => undefined),
    );

    // Connects and settles; because it is persistent it transitions to `idle`, not `terminated`.
    await waitFor(async () => (await root.registry.get(agentId))?.status === "idle", 20000);

    const record = await root.registry.get(agentId);
    expect(record?.persistent).toBe(true);
    expect(record?.status).toBe("idle");
    // Still alive (heartbeating) — not released.
    expect(record?.sessionId).not.toBeNull();
  }, 40000);

  it("exposes getAgent and getMessage for the orchestrator", async () => {
    const { root, orch, auth } = await setup();

    const spawn = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "spawn-reviewer-tools",
      initialTask: { title: "Review PR", description: "Check the diff" },
    });
    const agentId: AgentId = spawn.agentId;
    cleanup.push(() =>
      root.runtime.shutdown(parseSessionId(`conn-${agentId}`)).catch(() => undefined),
    );

    await waitFor(async () => (await root.registry.get(agentId))?.connectionId !== null, 20000);

    const agent = await orch.getAgent(agentId);
    expect(agent?.agentId).toBe(agentId);
    expect(agent?.persona).toBe("reviewer");
    expect(agent?.connected).toBe(true);
    expect(agent?.status).not.toBe("terminated");

    const msgId = parseMessageId(`msg-tools-${Date.now()}`);
    await orch.send(
      {
        schemaVersion: 1,
        messageId: msgId,
        idempotencyKey: `idem-tools-${Date.now()}`,
        correlationId: "tools",
        projectId: PROJECT_ID,
        from: ORCHESTRATOR_ID,
        to: agentId,
        type: "instruction",
        requestedDelivery: "nextTurn",
        urgency: "normal",
        expectsReply: false,
        body: { text: "follow-up instruction" },
        createdAt: new Date().toISOString(),
      },
      { kind: "orchestrator", auth },
    );

    await waitFor(async () => (await orch.getMessage(msgId)) !== null, 20000);
    const stored = await orch.getMessage(msgId);
    expect(stored?.message.messageId).toBe(msgId);
    expect(stored?.message.to).toBe(agentId);
  }, 40000);

  it("normalizes an owner (human) message to an idle persistent agent into a fresh turn", async () => {
    const { root, orch, auth } = await setup();

    const spawn = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "spawn-reviewer-humanturn",
      initialTask: { title: "Review PR", description: "Check the diff" },
      persistent: true,
    });
    const agentId: AgentId = spawn.agentId;
    cleanup.push(() =>
      root.runtime.shutdown(parseSessionId(`conn-${agentId}`)).catch(() => undefined),
    );

    await waitFor(async () => (await root.registry.get(agentId))?.status === "idle", 20000);

    const msgId = parseMessageId(`msg-human-${Date.now()}`);
    await orch.send(
      {
        schemaVersion: 1,
        messageId: msgId,
        idempotencyKey: `idem-human-${Date.now()}`,
        correlationId: "human-turn",
        projectId: PROJECT_ID,
        from: "human",
        to: agentId,
        type: "instruction",
        requestedDelivery: "steer",
        urgency: "normal",
        expectsReply: false,
        body: { text: "now also check the tests" },
        createdAt: new Date().toISOString(),
      },
      { kind: "orchestrator", auth },
    );

    await waitFor(async () => (await orch.getMessage(msgId)) !== null, 20000);
    const stored = await orch.getMessage(msgId);
    expect(stored?.message.requestedDelivery).toBe("nextTurn");
    const record = await root.registry.get(agentId);
    expect(record?.status).not.toBe("terminated");
  }, 40000);

  it("rejects a steer to an idle agent that has no active turn", async () => {
    const { root, orch, auth } = await setup();

    const spawn = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "spawn-reviewer-steerreject",
      initialTask: { title: "Review PR", description: "Check the diff" },
      persistent: true,
    });
    const agentId: AgentId = spawn.agentId;
    cleanup.push(() =>
      root.runtime.shutdown(parseSessionId(`conn-${agentId}`)).catch(() => undefined),
    );

    await waitFor(async () => (await root.registry.get(agentId))?.status === "idle", 20000);

    const msgId = parseMessageId(`msg-steerr-${Date.now()}`);
    await expect(
      orch.send(
        {
          schemaVersion: 1,
          messageId: msgId,
          idempotencyKey: `idem-steerr-${Date.now()}`,
          correlationId: "steer-reject",
          projectId: PROJECT_ID,
          from: ORCHESTRATOR_ID,
          to: agentId,
          type: "instruction",
          requestedDelivery: "steer",
          urgency: "normal",
          expectsReply: false,
          body: { text: "redirect the turn" },
          createdAt: new Date().toISOString(),
        },
        { kind: "orchestrator", auth },
      ),
    ).rejects.toThrow(/steer requires an active turn/);

    const record = await root.registry.get(agentId);
    expect(record?.status).toBe("idle");
    expect(await orch.getMessage(msgId)).toBeNull();
  }, 40000);

  it("exposes queue/ack state and dedupes a duplicate delivery (processed once)", async () => {
    const { root, orch, auth } = await setup();
    const spawn = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "spawn-reviewer-ack",
      initialTask: { title: "Review PR", description: "Check the diff" },
      persistent: true,
    });
    const agentId: AgentId = spawn.agentId;
    cleanup.push(() =>
      root.runtime.shutdown(parseSessionId(`conn-${agentId}`)).catch(() => undefined),
    );
    await waitFor(async () => (await root.registry.get(agentId))?.status === "idle", 20000);

    const msgId = parseMessageId(`msg-ack-${Date.now()}`);
    const idem = `idem-ack-${Date.now()}`;
    const sendOnce = () =>
      orch.send(
        {
          schemaVersion: 1,
          messageId: msgId,
          idempotencyKey: idem,
          correlationId: "ack-test",
          projectId: PROJECT_ID,
          from: "human",
          to: agentId,
          type: "instruction",
          requestedDelivery: "nextTurn",
          urgency: "normal",
          expectsReply: false,
          body: { text: "please ack this" },
          createdAt: new Date().toISOString(),
        },
        { kind: "orchestrator", auth },
      );

    const first = await sendOnce();
    expect(first.status).toBe("delivered");

    // Queue/ack visibility: the agent acknowledges receipt.
    await waitFor(async () => (await orch.getMessage(msgId))?.acknowledgedAt !== null, 20000);
    const stored = await orch.getMessage(msgId);
    expect(stored?.status).toBe("acknowledged");

    // Duplicate delivery is detected and NOT reprocessed.
    const second = await sendOnce();
    expect(second.status).toBe("duplicate");
    const again = await orch.getMessage(msgId);
    expect(again?.message.messageId).toBe(msgId);
  }, 40000);

  it("marks an agent disconnected when its heartbeat stops (M2.6)", async () => {
    const { root, orch, auth } = await setup();
    const spawn = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: "spawn-reviewer-disc",
      initialTask: { title: "Review PR", description: "Check the diff" },
    });
    const agentId: AgentId = spawn.agentId;
    cleanup.push(() =>
      root.runtime.shutdown(parseSessionId(`conn-${agentId}`)).catch(() => undefined),
    );

    // Agent is alive and connected.
    await waitFor(async () => (await root.registry.get(agentId))?.connectionId !== null, 20000);
    expect((await root.registry.get(agentId))?.status).not.toBe("disconnected");

    // Kill the child process so heartbeats stop.
    await root.runtime.shutdown(parseSessionId(`conn-${agentId}`));

    // The heartbeat monitor detects the stale connection and marks it disconnected.
    await waitFor(async () => (await root.registry.get(agentId))?.status === "disconnected", 15000);
  }, 40000);
});
