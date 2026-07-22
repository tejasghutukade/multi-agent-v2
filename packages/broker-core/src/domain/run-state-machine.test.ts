import { describe, it, expect } from "vitest";
import { canTransitionRun, transitionRun } from "./run-state-machine";
import { InvalidStateTransitionError } from "@contracts/errors";

describe("run state machine", () => {
  it("allows the documented happy path", () => {
    expect(transitionRun("pending", "started")).toBe("started");
    expect(transitionRun("started", "active")).toBe("active");
    expect(transitionRun("active", "settling")).toBe("settling");
    expect(transitionRun("settling", "succeeded")).toBe("succeeded");
  });

  it("allows abort and loss", () => {
    expect(transitionRun("active", "aborted")).toBe("aborted");
    expect(transitionRun("started", "lost")).toBe("lost");
  });

  it("rejects illegal transitions", () => {
    expect(canTransitionRun("succeeded", "active")).toBe(false);
    expect(() => transitionRun("succeeded", "active")).toThrow(InvalidStateTransitionError);
  });
});
