import { describe, it, expect } from "vitest";
import {
  canTransitionAgent,
  transitionAgent,
  canDrain,
  canForceTerminate,
  canReconnect,
  AGENT_TERMINAL_STATUSES,
  AGENT_LIVE_STATUSES,
} from "./agent-state-machine";
import type { AgentStatus } from "@contracts/agents";
import { InvalidStateTransitionError } from "@contracts/errors";

const LIVE: AgentStatus[] = [
  "allocated",
  "starting",
  "connecting",
  "ready",
  "idle",
  "working",
  "settling",
  "draining",
];

describe("agent state machine", () => {
  it("allows the documented happy path", () => {
    expect(transitionAgent("allocated", "starting")).toBe("starting");
    expect(transitionAgent("starting", "connecting")).toBe("connecting");
    expect(transitionAgent("connecting", "ready")).toBe("ready");
    expect(transitionAgent("ready", "idle")).toBe("idle");
    expect(transitionAgent("idle", "working")).toBe("working");
    expect(transitionAgent("working", "settling")).toBe("settling");
    expect(transitionAgent("settling", "idle")).toBe("idle");
  });

  it("allows any live state to become disconnected", () => {
    for (const from of LIVE) {
      expect(canTransitionAgent(from, "disconnected")).toBe(true);
    }
  });

  it("allows working/idle to drain and terminate", () => {
    expect(transitionAgent("working", "draining")).toBe("draining");
    expect(transitionAgent("idle", "draining")).toBe("draining");
    expect(transitionAgent("draining", "terminated")).toBe("terminated");
  });

  it("rejects illegal transitions", () => {
    expect(canTransitionAgent("allocated", "idle")).toBe(false);
    expect(() => transitionAgent("allocated", "idle")).toThrow(InvalidStateTransitionError);
  });

  it("only allows failed/starting/connecting/working to fail", () => {
    expect(canTransitionAgent("starting", "failed")).toBe(true);
    expect(canTransitionAgent("working", "failed")).toBe(true);
    expect(canTransitionAgent("ready", "failed")).toBe(false);
  });

  it("treats terminated as terminal", () => {
    expect(AGENT_TERMINAL_STATUSES).toContain("terminated");
    expect(canTransitionAgent("terminated", "idle")).toBe(false);
  });
});

describe("M5-0 graceful release (working/idle -> draining -> terminated)", () => {
  it("drains from ready/idle/working/settling", () => {
    expect(transitionAgent("ready", "draining")).toBe("draining");
    expect(transitionAgent("idle", "draining")).toBe("draining");
    expect(transitionAgent("working", "draining")).toBe("draining");
    expect(transitionAgent("settling", "draining")).toBe("draining");
  });

  it("terminates from draining", () => {
    expect(transitionAgent("draining", "terminated")).toBe("terminated");
  });

  it("guards draining with canDrain", () => {
    expect(canDrain("idle")).toBe(true);
    expect(canDrain("working")).toBe(true);
    expect(canDrain("ready")).toBe(true);
    expect(canDrain("settling")).toBe(true);
    expect(canDrain("draining")).toBe(false);
    expect(canDrain("terminated")).toBe(false);
    expect(canDrain("disconnected")).toBe(false);
  });

  it("rejects draining a terminated or disconnected agent", () => {
    expect(canTransitionAgent("terminated", "draining")).toBe(false);
    expect(canTransitionAgent("disconnected", "draining")).toBe(false);
    expect(() => transitionAgent("terminated", "draining")).toThrow(InvalidStateTransitionError);
  });
});

describe("M5-0 forced release (any live state -> terminated, no settle)", () => {
  it("force-terminates every live state directly", () => {
    for (const from of AGENT_LIVE_STATUSES) {
      expect(transitionAgent(from, "terminated")).toBe("terminated");
    }
  });

  it("guards forced termination with canForceTerminate", () => {
    for (const from of AGENT_LIVE_STATUSES) {
      expect(canForceTerminate(from)).toBe(true);
    }
  });

  it("rejects forced termination of an already-terminated agent", () => {
    expect(canForceTerminate("terminated")).toBe(false);
    expect(canTransitionAgent("terminated", "terminated")).toBe(false);
  });

  it("rejects forced termination of a failed agent", () => {
    expect(canForceTerminate("failed")).toBe(false);
    expect(canTransitionAgent("failed", "terminated")).toBe(true); // failed->terminated is allowed cleanup, not force
  });
});

describe("M5-0 reconnect (disconnected -> ready/idle/working)", () => {
  it("reconnects to any re-establishing live state", () => {
    expect(transitionAgent("disconnected", "starting")).toBe("starting");
    expect(transitionAgent("disconnected", "connecting")).toBe("connecting");
    expect(transitionAgent("disconnected", "ready")).toBe("ready");
    expect(transitionAgent("disconnected", "idle")).toBe("idle");
    expect(transitionAgent("disconnected", "working")).toBe("working");
  });

  it("guards reconnect with canReconnect", () => {
    expect(canReconnect("disconnected")).toBe(true);
    for (const from of AGENT_LIVE_STATUSES) {
      expect(canReconnect(from)).toBe(false);
    }
    expect(canReconnect("terminated")).toBe(false);
  });

  it("rejects reconnect except from disconnected", () => {
    expect(canTransitionAgent("working", "ready")).toBe(false);
    expect(canTransitionAgent("idle", "ready")).toBe(false);
    expect(() => transitionAgent("working", "ready")).toThrow(InvalidStateTransitionError);
  });
});

describe("M5-0 registry no-op passthrough", () => {
  it("treats a same-status write as a no-op that does not throw", () => {
    expect(transitionAgent("ready", "ready")).toBe("ready");
    expect(transitionAgent("terminated", "terminated")).toBe("terminated");
    expect(canTransitionAgent("terminated", "terminated")).toBe(false);
  });
});
