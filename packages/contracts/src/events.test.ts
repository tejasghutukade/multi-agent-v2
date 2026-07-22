import { describe, expect, it } from "vitest";
import { parseArtifactId, parseRunId, parseTaskId } from "./ids";
import type { ArtifactId, RunId, TaskId } from "./ids";
import { EventType, makeTaskTerminalPayload, type TaskTerminalEvent } from "./events";

describe("M7-3 (WB-0048): task.terminal event contract", () => {
  const taskId = parseTaskId("task-m7-3") as TaskId;
  const runId = parseRunId("run-m7-3") as RunId;
  const artifactId = parseArtifactId("art-m7-3") as ArtifactId;

  it("EventType gains a single task terminal event ('task.terminal')", () => {
    expect(EventType.TaskTerminal).toBe("task.terminal");
  });

  it("AC-1/AC-2: the task terminal payload is structured and mirrors RunResult vocabulary", () => {
    const payload: TaskTerminalEvent = {
      taskId,
      terminalStatus: "completed",
      outcome: "completed",
      summary: "task finished",
      artifactIds: [artifactId],
      runIds: [runId],
      finalRunId: runId,
    };
    const built = makeTaskTerminalPayload(payload);
    expect(built).toMatchObject({
      taskId,
      terminalStatus: "completed",
      outcome: "completed",
      summary: "task finished",
      artifactIds: [artifactId],
      runIds: [runId],
    });
    // References the final result by id; does NOT copy the RunResult object.
    expect(built.finalRunId).toBe(runId);
    expect((built as unknown as Record<string, unknown>).result).toBeUndefined();
  });

  it("supports failed and cancelled terminal statuses with generic outcomes", () => {
    const failed = makeTaskTerminalPayload({
      taskId,
      terminalStatus: "failed",
      outcome: "failed",
      summary: "run aborted",
      artifactIds: [],
      runIds: [runId],
      finalRunId: runId,
    });
    expect(failed.terminalStatus).toBe("failed");
    expect(failed.outcome).toBe("failed");

    const cancelled = makeTaskTerminalPayload({
      taskId,
      terminalStatus: "cancelled",
      outcome: "failed",
      summary: "task cancelled",
      artifactIds: [],
      runIds: [],
    });
    expect(cancelled.terminalStatus).toBe("cancelled");
    // cancelled with no final run -> finalRunId omitted (exactOptionalPropertyTypes).
    expect((cancelled as unknown as Record<string, unknown>).finalRunId).toBeUndefined();
  });

  it("reuses the generic ExternalReference for optional correlation", () => {
    const withRef = makeTaskTerminalPayload({
      taskId,
      terminalStatus: "completed",
      outcome: "completed",
      summary: "task finished",
      artifactIds: [],
      runIds: [runId],
      externalReference: { system: "pi-workboard", entityType: "ticket", entityId: "WB-0048" },
    });
    expect(withRef.externalReference).toEqual({
      system: "pi-workboard",
      entityType: "ticket",
      entityId: "WB-0048",
    });
  });
});
