import { describe, expect, it } from "vitest";
import {
  parseAgentId,
  parseConnectionId,
  parsePersonaId,
  parseProjectId,
  parseSurfaceId,
  parseWorkspaceId,
} from "@contracts/ids";
import type { AgentRecord, AgentStatus } from "@contracts/agents";
import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { HeartbeatMonitor } from "./heartbeat-monitor";

const PROJECT = parseProjectId("m2h");
const T0 = "2024-01-01T00:00:00.000Z";
const TIMEOUT = 5000;

function makeAgent(
  id: string,
  status: AgentStatus,
  opts: { lastHeartbeatAt?: string; connectionId?: string } = {},
): AgentRecord {
  const record: AgentRecord = {
    agentId: parseAgentId(`m2h:reviewer:${id}`),
    projectId: PROJECT,
    persona: parsePersonaId("reviewer"),
    role: "specialist",
    status,
    connectionId: opts.connectionId ? parseConnectionId(opts.connectionId) : null,
    sessionId: null,
    surfaceId: parseSurfaceId("surf"),
    workspaceId: parseWorkspaceId("ws"),
    activeTaskId: null,
    activeRunId: null,
    persistent: false,
    reconnectCredential: null,
    supersededConnectionIds: [],
    createdAt: T0,
    updatedAt: T0,
  };
  if (opts.lastHeartbeatAt) record.lastHeartbeatAt = opts.lastHeartbeatAt;
  return record;
}

function setup() {
  const clock = new FakeClock(T0);
  const registry = new InMemoryAgentRegistry(clock);
  const monitor = new HeartbeatMonitor(registry, clock, TIMEOUT);
  return { clock, registry, monitor };
}

describe("HeartbeatMonitor", () => {
  it("leaves a freshly-heartbeating agent connected", async () => {
    const { registry, monitor } = setup();
    await registry.register(makeAgent("a", "ready", { lastHeartbeatAt: T0 }));
    await monitor.tick();
    expect((await registry.get(parseAgentId("m2h:reviewer:a")))?.status).toBe("ready");
  });

  it("marks a stale live agent disconnected", async () => {
    const { registry, monitor, clock } = setup();
    await registry.register(makeAgent("a", "ready", { lastHeartbeatAt: T0 }));
    clock.advance(TIMEOUT + 1);
    await monitor.tick();
    expect((await registry.get(parseAgentId("m2h:reviewer:a")))?.status).toBe("disconnected");
  });

  it("does not touch terminated or already-disconnected agents", async () => {
    const { registry, monitor, clock } = setup();
    await registry.register(makeAgent("t", "terminated", { lastHeartbeatAt: T0 }));
    await registry.register(makeAgent("d", "disconnected", { lastHeartbeatAt: T0 }));
    clock.advance(TIMEOUT + 1);
    await monitor.tick();
    expect((await registry.get(parseAgentId("m2h:reviewer:t")))?.status).toBe("terminated");
    expect((await registry.get(parseAgentId("m2h:reviewer:d")))?.status).toBe("disconnected");
  });

  it("uses creation time when no heartbeat has been recorded", async () => {
    const { registry, monitor, clock } = setup();
    await registry.register(makeAgent("a", "ready"));
    clock.advance(TIMEOUT + 1);
    await monitor.tick();
    expect((await registry.get(parseAgentId("m2h:reviewer:a")))?.status).toBe("disconnected");
  });
});
