import { describe, expect, it } from "vitest";
import { parseAgentId, parseRunId } from "@contracts/ids";
import type { AgentStatus } from "@contracts/agents";
import {
  type LifecycleEventType,
  type StructuredLifecycleEvent,
  mapLifecycleEvent,
} from "./lifecycle-event-mapper";

const agentId = parseAgentId("agent-1");
const runId = parseRunId("run-1");

function ev(type: LifecycleEventType, run?: boolean): StructuredLifecycleEvent {
  return { type, agentId, runId: run ? runId : null };
}

describe("LifecycleEventMapper — agent transitions (AC-1)", () => {
  // [type, sourceAgentState, expectedAgentTarget]
  const cases: Array<[LifecycleEventType, AgentStatus, AgentStatus]> = [
    ["session.initialized", "allocated", "starting"],
    ["agent.ready", "connecting", "ready"],
    ["agent.idle", "ready", "idle"],
    ["run.working", "idle", "working"],
    ["run.settling", "working", "settling"],
    ["agent.settled", "settling", "settled"],
    ["run.failed", "working", "failed"],
    ["agent.disconnected", "working", "disconnected"],
    ["session.terminated", "idle", "terminated"],
  ];

  for (const [type, from, to] of cases) {
    it(`maps ${type} -> agent ${to} from a valid source state`, () => {
      const intents = mapLifecycleEvent(ev(type, false), { agent: from });
      expect(intents).toContainEqual({ kind: "agent", agentId, to });
    });
  }

  it("maps run.started as run-scoped only (no agent transition)", () => {
    const intents = mapLifecycleEvent(ev("run.started", true), {
      agent: "ready",
      run: "pending",
    });
    expect(intents).toEqual([{ kind: "run", runId, to: "started" }]);
  });
});

describe("LifecycleEventMapper — run transitions (AC-1)", () => {
  it("run.started: pending -> started", () => {
    expect(mapLifecycleEvent(ev("run.started", true), { agent: "ready", run: "pending" })).toEqual([
      { kind: "run", runId, to: "started" },
    ]);
  });

  it("run.working: started -> active", () => {
    expect(mapLifecycleEvent(ev("run.working", true), { agent: "working", run: "started" })).toEqual([
      { kind: "run", runId, to: "active" },
    ]);
  });

  it("run.settling: active -> settling", () => {
    expect(mapLifecycleEvent(ev("run.settling", true), { agent: "settling", run: "active" })).toEqual([
      { kind: "run", runId, to: "settling" },
    ]);
  });

  it("run.failed: active -> failed (agent AND run both fail)", () => {
    expect(mapLifecycleEvent(ev("run.failed", true), { agent: "working", run: "active" })).toEqual([
      { kind: "agent", agentId, to: "failed" },
      { kind: "run", runId, to: "failed" },
    ]);
  });

  it("ignores run-scoped events when no active run exists", () => {
    expect(mapLifecycleEvent(ev("run.started", true), { agent: "ready" })).toEqual([]);
  });
});

describe("LifecycleEventMapper — settle invariant (AC-2)", () => {
  it("agent.settled transitions the agent but NEVER completes the run", () => {
    const intents = mapLifecycleEvent(ev("agent.settled", true), {
      agent: "settling",
      run: "active",
    });
    expect(intents).toEqual([{ kind: "agent", agentId, to: "settled" }]);
    expect(intents.some((i) => i.kind === "run")).toBe(false);
  });

  it("run stays non-terminal after settle (no succeeded/completed emitted)", () => {
    const intents = mapLifecycleEvent(ev("agent.settled", true), {
      agent: "settling",
      run: "settling",
    });
    expect(intents).toEqual([{ kind: "agent", agentId, to: "settled" }]);
  });
});

describe("LifecycleEventMapper — structured-only, no output inference (AC-3)", () => {
  it("does not emit illegal transitions; out-of-order events are no-ops", () => {
    // terminated agent cannot go back to ready via agent.ready
    expect(mapLifecycleEvent(ev("agent.ready"), { agent: "terminated" })).toEqual([]);
  });

  it("only consumes the documented structured event types (compile-time exhaustiveness)", () => {
    const types: LifecycleEventType[] = [
      "session.initialized",
      "agent.ready",
      "agent.idle",
      "run.started",
      "run.working",
      "run.settling",
      "agent.settled",
      "run.failed",
      "agent.disconnected",
      "session.terminated",
    ];
    for (const t of types) {
      const out = mapLifecycleEvent(ev(t, t === "run.started"), { agent: "working", run: "started" });
      expect(Array.isArray(out)).toBe(true);
    }
  });

  it("handles agent.disconnected and session.terminated as terminal-ish agent events", () => {
    expect(mapLifecycleEvent(ev("agent.disconnected"), { agent: "working" })).toEqual([
      { kind: "agent", agentId, to: "disconnected" },
    ]);
    expect(mapLifecycleEvent(ev("session.terminated"), { agent: "idle" })).toEqual([
      { kind: "agent", agentId, to: "terminated" },
    ]);
  });
});
