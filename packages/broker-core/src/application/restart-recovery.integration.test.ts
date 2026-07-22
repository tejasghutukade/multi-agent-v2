import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

import {
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  parseWorkspaceId,
  orchestratorAgentId,
  type AgentId,
  type SessionId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import { EventType } from "@contracts/events";

import { createBrokerCompositionRoot, createBrokerServer, startBroker } from "../composition/composition-root";
import type { BrokerCompositionRoot } from "../composition/composition-root";
import type { BrokerServer } from "./broker-server";

/**
 * M5-4 (blueprint §20.3) broker restart recovery — SQLite-backed integration.
 *
 * Proves the §25 'Broker restart' acceptance with REAL durable state: a broker
 * process registers a live agent mid-run, the process is "killed", a NEW broker
 * process boots over the SAME SQLite database, and recovery (a) loads durable
 * state, (b) marks the old connection disconnected, (c) retains the lease to
 * expiry (same fencing token), (d) reconciles surfaces, and (e) marks the
 * unrecovered run `lost` + task `orphaned` while preserving the workspace.
 */

const projectId = parseProjectId("p");
const orchId = orchestratorAgentId(projectId);
const instanceId = parseInstanceId("inst-1");

const seedPersonas: PersonaDefinition[] = [
  {
    id: parsePersonaId("orchestrator"),
    version: "1",
    name: "Orchestrator",
    role: "orchestrator",
    description: "Coordinates specialists",
    communication: {
      canSpawn: true,
      canMessageAgents: true,
      canMessageOrchestrator: true,
      canMessageHuman: false,
    },
  },
  {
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
  },
];

function authFor(token: number) {
  return {
    projectId,
    holderAgentId: orchId,
    holderInstanceId: instanceId,
    fencingToken: token,
  };
}

async function boot(dbPath: string, socketPath: string): Promise<{
  root: BrokerCompositionRoot;
  server: BrokerServer;
  leaseToken: number;
}> {
  const root = createBrokerCompositionRoot({
    dbPath,
    live: false,
    socketPath,
    personaSeed: seedPersonas,
  });
  const server = createBrokerServer(root.brokerClient, socketPath, root);
  const lease = await startBroker(root, server, { projectId, orchestratorId: orchId, instanceId });
  return { root, server, leaseToken: lease.fencingToken };
}

describe("M5-4 broker restart recovery — SQLite durability (§20.3 / §25)", () => {
  it("broker killed mid-run -> restart over same db -> agent disconnected, run lost, task orphaned, lease retained", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-0024-"));
    const dbPath = join(dir, "broker.db");
    const socket1 = join(dir, "broker-1.sock");
    const socket2 = join(dir, "broker-2.sock");

    // --- Process 1: boot, register a live specialist mid-run ---
    const { root: root1, server: server1, leaseToken: token1 } = await boot(dbPath, socket1);
    const agentId: AgentId = parseAgentId(`${projectId}:reviewer:a1`);
    const sessionId: SessionId = parseSessionId("sess-a1");
    const ws = await root1.workspaceManager.allocate({
      projectId,
      agentId,
      taskId: parseTaskId("task-1"),
      mode: "shared-readonly",
    });
    await root1.taskRepository.save({
      taskId: parseTaskId("task-1"),
      projectId,
      title: "review the diff",
      status: "running",
      assignedAgentId: agentId,
      createdAt: root1.clock.now(),
      updatedAt: root1.clock.now(),
    });
    await root1.registry.register({
      agentId,
      projectId,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "working",
      connectionId: parseConnectionId("conn-a"),
      sessionId,
      surfaceId: parseSurfaceId("surf-1"),
      workspaceId: ws.workspaceId,
      activeTaskId: parseTaskId("task-1"),
      activeRunId: parseRunId("run-1"),
      runStatus: "active",
      persistent: false,
      reconnectCredential: "reconn-1",
      supersededConnectionIds: [],
      createdAt: root1.clock.now(),
      updatedAt: root1.clock.now(),
    });

    // --- Kill process 1 (drop the broker; SQLite db persists on disk) ---
    await server1.stop();

    // --- Process 2: boot a NEW broker over the SAME durable SQLite db ---
    const { root: root2, leaseToken: token2 } = await boot(dbPath, socket2);

    // Durable state loaded from SQLite: the agent still exists.
    const loaded = await root2.registry.get(agentId);
    expect(loaded).not.toBeNull();
    // Old connection marked disconnected (§20.3 step 2).
    expect(loaded!.status).toBe("disconnected");
    // Lease retained to expiry: same fencing token (no takeover).
    expect(token2).toBe(token1);
    const lease = await root2.leaseService.getCurrentLease(projectId);
    expect(lease!.fencingToken).toBe(token1);

    // Unrecovered run marked lost, task orphaned, workspace preserved.
    const after = await root2.registry.get(agentId);
    expect(after!.runStatus).toBe("lost");
    const task = await root2.taskRepository.get(parseTaskId("task-1"));
    expect(task!.status).toBe("orphaned");
    const report = await root2.brokerClient.recover(authFor(token2), {
      projectId,
      reconnectWaitMs: 0,
    });
    expect(report.preservedWorkspaceIds).toContain(ws.workspaceId);

    // Structured recovery events emitted.
    expect(root2.audit.recorded().some((e) => e.type === EventType.BrokerRestarted)).toBe(true);
    expect(root2.audit.recorded().some((e) => e.type === EventType.RunLost)).toBe(true);
    expect(root2.audit.recorded().some((e) => e.type === EventType.TaskOrphaned)).toBe(true);
  });

  it("reconnecting agent is accepted after restart (M5-3 handshake over recovered state)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-0024-"));
    const dbPath = join(dir, "broker.db");
    const socket1 = join(dir, "broker-1.sock");
    const socket2 = join(dir, "broker-2.sock");

    const { root: root1, server: server1 } = await boot(dbPath, socket1);
    const agentId: AgentId = parseAgentId(`${projectId}:reviewer:a1`);
    const sessionId: SessionId = parseSessionId("sess-a1");
    await root1.registry.register({
      agentId,
      projectId,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "working",
      connectionId: parseConnectionId("conn-a"),
      sessionId,
      surfaceId: parseSurfaceId("surf-1"),
      workspaceId: parseWorkspaceId("ws-x"),
      activeTaskId: parseTaskId("task-1"),
      activeRunId: parseRunId("run-1"),
      runStatus: "active",
      persistent: false,
      reconnectCredential: "reconn-1",
      supersededConnectionIds: [],
      createdAt: root1.clock.now(),
      updatedAt: root1.clock.now(),
    });

    await server1.stop();

    const { root: root2 } = await boot(dbPath, socket2);
    const after = await root2.registry.get(agentId);
    expect(after!.status).toBe("disconnected");

    // The agent reconnects with the same identity; the M5-3 handshake succeeds.
    const result = await root2.brokerClient.reconnect({
      agentId,
      sessionId,
      previousConnectionId: parseConnectionId("conn-a"),
      reconnectCredential: "reconn-1",
      newConnectionId: parseConnectionId("conn-b"),
    });
    expect(result.status).toBe("ready");
    expect(result.connectionId).toBe(parseConnectionId("conn-b"));
    const reconnected = await root2.registry.get(agentId);
    expect(reconnected!.status).toBe("ready");
    expect(reconnected!.supersededConnectionIds).toContain(parseConnectionId("conn-a"));
  });
});
