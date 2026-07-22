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
  orchestratorAgentId,
  type AgentId,
  type SessionId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";

import { createBrokerCompositionRoot, createBrokerServer, startBroker } from "../composition/composition-root";
import type { BrokerCompositionRoot } from "../composition/composition-root";
import type { BrokerServer } from "./broker-server";

/**
 * AC-6: a published RunResult survives a broker restart because it is persisted
 * in the durable SQLite `run_results` table (M5.x). Mirrors the M5-4 restart
 * harness: boot over a file db, publish a result, kill the process, reboot a
 * new broker over the same db, and assert the result is still queryable.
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

async function boot(dbPath: string, socketPath: string): Promise<{ root: BrokerCompositionRoot; server: BrokerServer; token: number }> {
  const root = createBrokerCompositionRoot({ dbPath, live: false, socketPath, personaSeed: seedPersonas });
  const server = createBrokerServer(root.brokerClient, socketPath, root);
  const lease = await startBroker(root, server, { projectId, orchestratorId: orchId, instanceId });
  return { root, server, token: lease.fencingToken };
}

describe("M5.x run results survive broker restart (AC-6, SQLite durability)", () => {
  it("a published RunResult is queryable after a broker restart over the same db", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-0037-"));
    const dbPath = join(dir, "broker.db");
    const socket1 = join(dir, "broker-1.sock");
    const socket2 = join(dir, "broker-2.sock");

    // Process 1: boot, register a specialist mid-run, publish a result directly.
    const { root: root1, server: server1 } = await boot(dbPath, socket1);
    const agentId: AgentId = parseAgentId(`${projectId}:reviewer:a1`);
    const sessionId: SessionId = parseSessionId("sess-a1");
    const ws = await root1.workspaceManager.allocate({
      projectId,
      agentId,
      taskId: parseTaskId("task-1"),
      mode: "shared-readonly",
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
    await root1.runResults.save({
      runId: parseRunId("run-1"),
      taskId: parseTaskId("task-1"),
      agentId,
      outcome: "completed",
      summary: "published before restart",
      artifactIds: ["art-1"],
      warnings: [],
      nextActions: [],
      completedAt: root1.clock.now(),
    });

    // Kill process 1; SQLite db persists on disk.
    await server1.stop();

    // Process 2: boot a NEW broker over the SAME durable SQLite db.
    const { root: root2 } = await boot(dbPath, socket2);

    // The result is still queryable after restart.
    const byRun = await root2.brokerClient.getRunResult(parseRunId("run-1"));
    expect(byRun).not.toBeNull();
    expect(byRun?.outcome).toBe("completed");
    expect(byRun?.summary).toBe("published before restart");
    const byTask = await root2.brokerClient.listTaskRuns(parseTaskId("task-1"));
    expect(byTask).toHaveLength(1);
  });
});
