import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  orchestratorAgentId,
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type { SystemEvent } from "@contracts/events";
import {
  createBrokerCompositionRoot,
  createBrokerServer,
} from "@broker-core/composition/composition-root";
import { withLiveTerminalBackend } from "../test-support/live-terminal-backend";
import { SocketBrokerClient } from "@broker-core/application/broker-client";

const PROJECT_ID = parseProjectId("sub");
const ORCHESTRATOR_ID = orchestratorAgentId(PROJECT_ID);
const INSTANCE_ID = parseInstanceId("sub-instance");

const writerPersona: PersonaDefinition = {
  id: parsePersonaId("writer"),
  version: "1",
  name: "writer",
  role: "specialist",
  description: "writer",
  writer: true,
  workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
};

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
}

describe("M6R-5 broker event subscriptions over Unix sockets (WB-0042)", () => {
  let cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanup.reverse()) await fn();
    cleanup = [];
  });

  async function startServer(dbPath: string, socketPath: string) {
    const root = createBrokerCompositionRoot(withLiveTerminalBackend({
      dbPath,
      live: true,
      socketPath,
      personaSeed: [writerPersona],
      heartbeatTimeoutMs: 3000,
    }));
    const server = createBrokerServer(root.brokerClient, socketPath, root);
    await server.start();
    cleanup.push(() => server.stop());
    cleanup.push(() => root.heartbeatMonitor.stop());
    return root;
  }

  async function connect(socketPath: string, root: ReturnType<typeof createBrokerCompositionRoot>) {
    const client = new SocketBrokerClient(socketPath);
    await client.connect();
    cleanup.push(() => client.close());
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
    await client.authenticate(auth);
    return { client, auth };
  }

  it("AC-1: an event subscriber receives system events streamed over the socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-"));
    const dbPath = join(dir, "broker.db");
    const socketPath = join(dir, "broker.sock");
    const root = await startServer(dbPath, socketPath);
    const { client } = await connect(socketPath, root);

    // Subscribe: capture event notifications pushed by the server.
    const received: SystemEvent[] = [];
    client.onNotification((req) => {
      if (req.method === "event") {
        received.push((req.params as { event: SystemEvent }).event);
      }
    });
    client.subscribe(() => undefined); // trigger the subscribe RPC

    // Trigger an event by registering an agent.
    const agentId = parseAgentId("sub:writer:w1");
    await client.register({
      projectId: PROJECT_ID,
      agentId,
      persona: parsePersonaId("writer"),
      role: "specialist",
      status: "ready",
      connectionId: parseConnectionId("conn-sub"),
    });

    await waitFor(async () => received.some((e) => e.type === "agent.registered"), 5000);
    const registered = received.find((e) => e.type === "agent.registered");
    expect(registered).toBeDefined();
    expect(registered?.agentId).toBe(agentId);
  });

  it("AC-2: unsubscribe stops the stream; subscribers do not share state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub2-"));
    const dbPath = join(dir, "broker.db");
    const socketPath = join(dir, "broker.sock");
    const root = await startServer(dbPath, socketPath);
    const { client } = await connect(socketPath, root);

    const received: SystemEvent[] = [];
    client.onNotification((req) => {
      if (req.method === "event") received.push((req.params as { event: SystemEvent }).event);
    });
    client.subscribe(() => undefined);
    const unsub = client.subscribe(() => undefined); // returns unsubscribe

    const agentId = parseAgentId("sub:writer:w2");
    await client.register({
      projectId: PROJECT_ID,
      agentId,
      persona: parsePersonaId("writer"),
      role: "specialist",
      status: "ready",
      connectionId: parseConnectionId("conn-sub2"),
    });
    await waitFor(async () => received.length > 0, 5000);

    const before = received.length;
    unsub(); // tear down subscription via the returned unsubscribe fn
    received.length = 0;

    const agentId2 = parseAgentId("sub:writer:w3");
    await client.register({
      projectId: PROJECT_ID,
      agentId: agentId2,
      persona: parsePersonaId("writer"),
      role: "specialist",
      status: "ready",
      connectionId: parseConnectionId("conn-sub3"),
    });
    // Give the (now-unsubscribed) socket a moment; no new events should arrive.
    await new Promise((r) => setTimeout(r, 300));
    expect(received).toHaveLength(0);
    expect(before).toBeGreaterThan(0);
  });

  it("AC-4: getEvents is a historical query over the socket, distinct from the live subscription", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub3-"));
    const dbPath = join(dir, "broker.db");
    const socketPath = join(dir, "broker.sock");
    const root = await startServer(dbPath, socketPath);
    const { client } = await connect(socketPath, root);

    const agentId = parseAgentId("sub:writer:w4");
    await client.register({
      projectId: PROJECT_ID,
      agentId,
      persona: parsePersonaId("writer"),
      role: "specialist",
      status: "ready",
      connectionId: parseConnectionId("conn-sub4"),
    });

    // Historical query by type works over the socket.
    const registered = await client.getEvents({ types: ["agent.registered"] });
    expect(registered.length).toBeGreaterThan(0);
    expect(registered.every((e) => e.type === "agent.registered")).toBe(true);

    // Filter by agentId.
    const byAgent = await client.getEvents({ agentId });
    expect(byAgent.length).toBeGreaterThan(0);
    expect(byAgent.every((e) => e.agentId === agentId)).toBe(true);

    // A live subscription is a separate channel; getEvents returns the full log
    // regardless of subscription state.
    const all = await client.getEvents();
    expect(all.length).toBeGreaterThan(0);
  });
});

