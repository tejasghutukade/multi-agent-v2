import { describe, it, expect } from "vitest";
import { canTransitionTask, transitionTask } from "./task-state-machine";
import { InvalidStateTransitionError } from "@contracts/errors";

describe("task state machine", () => {
  it("allows the documented happy path", () => {
    expect(transitionTask("created", "queued")).toBe("queued");
    expect(transitionTask("queued", "assigned")).toBe("assigned");
    expect(transitionTask("assigned", "running")).toBe("running");
    expect(transitionTask("running", "completing")).toBe("completing");
    expect(transitionTask("completing", "completed")).toBe("completed");
  });

  it("allows block and recovery", () => {
    expect(transitionTask("running", "blocked")).toBe("blocked");
    expect(transitionTask("blocked", "running")).toBe("running");
  });

  it("allows a failed task to be retried", () => {
    expect(transitionTask("running", "failed")).toBe("failed");
    expect(transitionTask("failed", "queued")).toBe("queued");
  });

  it("allows an orphaned (lost-run) task to be retried as a new run (M5-6, §7.2)", () => {
    expect(canTransitionTask("orphaned", "queued")).toBe(true);
    expect(transitionTask("orphaned", "queued")).toBe("queued");
  });

  it("rejects illegal transitions out of orphaned (only retry-to-queued is allowed)", () => {
    expect(canTransitionTask("orphaned", "running")).toBe(false);
    expect(canTransitionTask("orphaned", "completed")).toBe(false);
    expect(() => transitionTask("orphaned", "running")).toThrow(InvalidStateTransitionError);
  });

  it("rejects illegal transitions", () => {
    expect(canTransitionTask("completed", "running")).toBe(false);
    expect(() => transitionTask("completed", "running")).toThrow(InvalidStateTransitionError);
  });
});
