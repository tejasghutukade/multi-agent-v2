import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  orchestratorAgentId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import {
  createBrokerCompositionRoot,
  createBrokerServer,
} from "@broker-core/composition/composition-root";
import { withLiveTerminalBackend } from "../test-support/live-terminal-backend";
import { SocketBrokerClient } from "@broker-core/application/broker-client";

const PROJECT_ID = parseProjectId("cors");
const ORCHESTRATOR_ID = orchestratorAgentId(PROJECT_ID);
const INSTANCE_ID = parseInstanceId("cors-instance");
const KEY = "corr-idem-xyz";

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

const RUN_LIVE_CMUX_TESTS = !!process.env.RUN_LIVE_CMUX_TESTS; // opt-in: these spawn real cmux panes
(RUN_LIVE_CMUX_TESTS ? describe : describe.skip)("M5.x correlation over the socket (WB-0036)", () => {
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
      personaSeed: [reviewerPersona],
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
    client.onNotification(() => undefined);
    return { client, auth };
  }

  let rootForAuth: ReturnType<typeof createBrokerCompositionRoot>;

  it("getSpawn returns the spawn's correlation after a real spawn (AC-1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cors-"));
    const dbPath = join(dir, "broker.db");
    const socketPath = join(dir, "broker.sock");
    rootForAuth = await startServer(dbPath, socketPath);
    const { client, auth } = await connect(socketPath, rootForAuth);

    const receipt = await client.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: KEY,
      initialTask: { title: "Review", description: "Look" },
    });
    cleanup.push(() =>
      rootForAuth.runtime.shutdown(receipt.sessionId).catch(() => undefined),
    );
    await waitFor(
      async () => (await rootForAuth.registry.get(receipt.agentId))?.connectionId !== null,
      20000,
    );

    const result = await client.getSpawn(KEY);
    expect(result).not.toBeNull();
    expect(result?.agentId).toBe(receipt.agentId);
    expect(result?.idempotencyKey).toBe(KEY);

    // Unknown key resolves to null.
    expect(await client.getSpawn("nope")).toBeNull();
  });

  it("getSpawn reads spawn_keys after a broker restart (AC-3)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cors-restart-"));
    const dbPath = join(dir, "broker.db");
    const socketA = join(dir, "broker-a.sock");
    const socketB = join(dir, "broker-b.sock");

    // First broker: spawn (persists idempotency key to sqlite).
    rootForAuth = await startServer(dbPath, socketA);
    const { client, auth } = await connect(socketA, rootForAuth);
    const receipt = await client.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      idempotencyKey: KEY,
      initialTask: { title: "Review", description: "Look" },
    });
    cleanup.push(() =>
      rootForAuth.runtime.shutdown(receipt.sessionId).catch(() => undefined),
    );
    await waitFor(
      async () => (await rootForAuth.registry.get(receipt.agentId))?.connectionId !== null,
      20000,
    );
    await client.close();

    // Simulate a broker restart: new composition root + server on the SAME db.
    const rootB = await startServer(dbPath, socketB);
    const connB = new SocketBrokerClient(socketB);
    await connB.connect();
    cleanup.push(() => connB.close());
    const { client: clientB } = await connect(socketB, rootB);

    const result = await clientB.getSpawn(KEY);
    expect(result).not.toBeNull();
    expect(result?.idempotencyKey).toBe(KEY);
    expect(result?.agentId).toBe(receipt.agentId);
  });
});
