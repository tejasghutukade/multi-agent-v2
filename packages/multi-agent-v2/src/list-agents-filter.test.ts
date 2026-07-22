import { describe, expect, it } from "vitest";

import type { AgentView } from "@contracts/agents";
import { parseAgentId, parsePersonaId } from "@contracts/ids";

import { filterListedAgents } from "./list-agents-filter.js";

function agent(overrides: Partial<AgentView> & Pick<AgentView, "agentId" | "status" | "connected">): AgentView {
  return {
    persona: parsePersonaId("scout"),
    role: "specialist",
    persistent: false,
    ...overrides,
  };
}

describe("filterListedAgents", () => {
  const liveTemp = agent({
    agentId: parseAgentId("a-live"),
    status: "ready",
    connected: true,
    persistent: false,
  });
  const offlineTemp = agent({
    agentId: parseAgentId("a-offline-temp"),
    status: "disconnected",
    connected: false,
    persistent: false,
  });
  const offlinePersistent = agent({
    agentId: parseAgentId("a-offline-persist"),
    status: "idle",
    connected: false,
    persistent: true,
  });
  const terminatedTemp = agent({
    agentId: parseAgentId("a-term"),
    status: "terminated",
    connected: false,
    persistent: false,
  });
  const terminatedPersistent = agent({
    agentId: parseAgentId("a-term-persist"),
    status: "terminated",
    connected: false,
    persistent: true,
  });
  const failed = agent({
    agentId: parseAgentId("a-failed"),
    status: "failed",
    connected: false,
  });
  const all = [
    liveTemp,
    offlineTemp,
    offlinePersistent,
    terminatedTemp,
    terminatedPersistent,
    failed,
  ];

  it("defaults to live-only", () => {
    expect(filterListedAgents(all).map((a) => String(a.agentId))).toEqual(["a-live"]);
  });

  it("includePersistentOffline adds non-terminal persistent offline", () => {
    expect(
      filterListedAgents(all, { includePersistentOffline: true }).map((a) => String(a.agentId)),
    ).toEqual(["a-live", "a-offline-persist"]);
  });

  it("includeTerminated adds terminated and failed", () => {
    expect(
      filterListedAgents(all, { includeTerminated: true }).map((a) => String(a.agentId)),
    ).toEqual(["a-live", "a-term", "a-term-persist", "a-failed"]);
  });

  it("both flags combine", () => {
    expect(
      filterListedAgents(all, {
        includePersistentOffline: true,
        includeTerminated: true,
      }).map((a) => String(a.agentId)),
    ).toEqual(["a-live", "a-offline-persist", "a-term", "a-term-persist", "a-failed"]);
  });
});
