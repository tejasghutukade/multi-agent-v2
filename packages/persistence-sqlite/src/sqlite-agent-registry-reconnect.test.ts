/**
 * M5-3 (§20.2) SQLite AgentRegistry reconnect support: reconnect-credential
 * persistence and superseded-connection tracking. The shared
 * describeAgentRegistryContract already covers the base contract on SQLite;
 * this file pins the new reconnect-specific columns.
 */

import { describe, expect, it } from "vitest";

import {
  parseAgentId,
  parseConnectionId,
  parsePersonaId,
  parseProjectId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  parseRunId,
  parseWorkspaceId,
} from "@contracts/ids";
import type { AgentRecord } from "@contracts/agents";
import { openSqlite } from "./sqlite-database";
import { SystemClock } from "./system-clock";
import { SqliteAgentRegistry } from "./sqlite-agent-registry";

function makeRecord(conn: string, credential: string): AgentRecord {
  return {
    agentId: parseAgentId("p:reviewer:a1"),
    projectId: parseProjectId("p"),
    persona: parsePersonaId("reviewer"),
    role: "specialist",
    status: "working",
    connectionId: parseConnectionId(conn),
    sessionId: parseSessionId("sess-1"),
    surfaceId: parseSurfaceId("surf-1"),
    workspaceId: parseWorkspaceId("ws-1"),
    activeTaskId: parseTaskId("task-1"),
    activeRunId: parseRunId("run-1"),
    persistent: false,
    reconnectCredential: credential,
    supersededConnectionIds: [],
    createdAt: new SystemClock().now(),
    updatedAt: new SystemClock().now(),
  };
}

describe("SqliteAgentRegistry reconnect (§20.2)", () => {
  it("persists and rotates the reconnect credential", async () => {
    const reg = new SqliteAgentRegistry(openSqlite(":memory:"), new SystemClock());
    await reg.register(makeRecord("conn-a", "secret-1"));

    let rec = await reg.get(parseAgentId("p:reviewer:a1"));
    expect(rec?.reconnectCredential).toBe("secret-1");

    await reg.setReconnectCredential(parseAgentId("p:reviewer:a1"), "secret-2");
    rec = await reg.get(parseAgentId("p:reviewer:a1"));
    expect(rec?.reconnectCredential).toBe("secret-2");
  });

  it("marks a connection superseded and clears it as the active connection", async () => {
    const reg = new SqliteAgentRegistry(openSqlite(":memory:"), new SystemClock());
    await reg.register(makeRecord("conn-a", "secret-1"));

    await reg.markConnectionSuperseded(parseAgentId("p:reviewer:a1"), parseConnectionId("conn-a"));

    const rec = await reg.get(parseAgentId("p:reviewer:a1"));
    expect(rec?.connectionId).toBeNull();
    expect(rec?.supersededConnectionIds).toContain(parseConnectionId("conn-a"));
  });

  it("accumulates multiple superseded connections without duplicates", async () => {
    const reg = new SqliteAgentRegistry(openSqlite(":memory:"), new SystemClock());
    await reg.register(makeRecord("conn-a", "secret-1"));
    await reg.heartbeat(parseAgentId("p:reviewer:a1"), parseConnectionId("conn-b"));
    await reg.markConnectionSuperseded(parseAgentId("p:reviewer:a1"), parseConnectionId("conn-a"));
    await reg.markConnectionSuperseded(parseAgentId("p:reviewer:a1"), parseConnectionId("conn-b"));
    // Re-superseding the same id is idempotent.
    await reg.markConnectionSuperseded(parseAgentId("p:reviewer:a1"), parseConnectionId("conn-a"));

    const rec = await reg.get(parseAgentId("p:reviewer:a1"));
    expect(rec?.supersededConnectionIds).toEqual([
      parseConnectionId("conn-a"),
      parseConnectionId("conn-b"),
    ]);
  });
});
