import { describe, expect, it } from "vitest";
import type { ArtifactRecord } from "../artifacts";
import { parseProjectId, parseTaskId, type TaskId } from "../ids";
import type { RunResult } from "../runs";
import { parseTaskRecord, type TaskRecord } from "../tasks";
import { type TaskBlock, type TaskGraphSnapshot, type TaskReadinessReason } from "./task-readiness";
import {
  evaluateReadiness,
  pureTaskReadinessEvaluator,
  selectRunnableTasks,
} from "./task-readiness.ts.reference";

function task(
  partial: Partial<Omit<TaskRecord, "taskId" | "projectId">> & {
    taskId: string;
    projectId: string;
    status: TaskRecord["status"];
  },
): TaskRecord {
  return parseTaskRecord({
    title: partial.taskId,
    assignedAgentId: null,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...partial,
    taskId: parseTaskId(partial.taskId),
    projectId: parseProjectId(partial.projectId),
  });
}

function snapshot(
  tasks: TaskRecord[],
  extras: { runResults?: RunResult[]; artifacts?: ArtifactRecord[] } = {},
): TaskGraphSnapshot {
  return { tasks, runResults: extras.runResults ?? [], artifacts: extras.artifacts ?? [] };
}

describe("M7-4 TaskReadinessEvaluator: runnable-status gate (AC-2)", () => {
  it("treats created/queued/blocked as potentially runnable statuses", () => {
    const created = task({ taskId: "p1:a", projectId: "p1", status: "created" });
    const queued = task({ taskId: "p1:b", projectId: "p1", status: "queued" });
    const blocked = task({ taskId: "p1:c", projectId: "p1", status: "blocked" });
    const running = task({ taskId: "p1:d", projectId: "p1", status: "running" });
    const completed = task({ taskId: "p1:e", projectId: "p1", status: "completed" });
    const failed = task({ taskId: "p1:f", projectId: "p1", status: "failed" });
    const assigned = task({ taskId: "p1:g", projectId: "p1", status: "assigned" });

    const decisions = evaluateReadiness(
      snapshot([created, queued, blocked, running, completed, failed, assigned]),
    );
    const byId = new Map(decisions.map((d) => [d.taskId, d]));
    expect(byId.get("p1:a" as TaskId)!.runnable).toBe(true);
    expect(byId.get("p1:b" as TaskId)!.runnable).toBe(true);
    expect(byId.get("p1:c" as TaskId)!.runnable).toBe(true);
    expect(byId.get("p1:d" as TaskId)!.runnable).toBe(false);
    expect(byId.get("p1:e" as TaskId)!.runnable).toBe(false);
    expect(byId.get("p1:f" as TaskId)!.runnable).toBe(false);
    expect(byId.get("p1:g" as TaskId)!.runnable).toBe(false);

    expect(byId.get("p1:d" as TaskId)!.reasons).toContain("status-not-runnable");
  });
});

describe("M7-4 TaskReadinessEvaluator: dependency readiness (AC-2)", () => {
  it("runs a task only when all dependencies are completed", () => {
    const root = task({ taskId: "p1:root", projectId: "p1", status: "completed" });
    const child = task({
      taskId: "p1:child",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:root" as TaskId],
    });

    // Dependency completed -> child runnable.
    let decisions = evaluateReadiness(snapshot([root, child]));
    expect(decisions.find((d) => d.taskId === ("p1:child" as TaskId))!.runnable).toBe(true);

    // Dependency not completed -> blocked with a dependency reason.
    const rootQueued = task({ taskId: "p1:root", projectId: "p1", status: "queued" });
    decisions = evaluateReadiness(snapshot([rootQueued, child]));
    const childDecision = decisions.find((d) => d.taskId === ("p1:child" as TaskId))!;
    expect(childDecision.runnable).toBe(false);
    expect(childDecision.reasons).toContain("dependency-incomplete");

    // Dependency failed (terminal but not successful) -> dependency-failed.
    const rootFailed = task({ taskId: "p1:root", projectId: "p1", status: "failed" });
    decisions = evaluateReadiness(snapshot([rootFailed, child]));
    expect(decisions.find((d) => d.taskId === ("p1:child" as TaskId))!.reasons).toContain(
      "dependency-failed",
    );
  });

  it("reports dependency-incomplete for a missing (dangling) dependency", () => {
    const orphan = task({
      taskId: "p1:orphan",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:ghost" as TaskId],
    });
    const decisions = evaluateReadiness(snapshot([orphan]));
    const d = decisions.find((x) => x.taskId === ("p1:orphan" as TaskId))!;
    expect(d.runnable).toBe(false);
    expect(d.reasons).toContain("dependency-incomplete");
  });
});

describe("M7-4 TaskReadinessEvaluator: artifact readiness (AC-2)", () => {
  it("requires a produced ArtifactRecord for a required input", () => {
    const producer = task({ taskId: "p1:producer", projectId: "p1", status: "completed" });
    const consumer = task({
      taskId: "p1:consumer",
      projectId: "p1",
      status: "created",
      inputArtifacts: [
        {
          name: "plan",
          type: "plan",
          from: { taskId: "p1:producer" as TaskId, outputName: "plan" },
          required: true,
        },
      ],
    });

    // No artifact produced yet -> artifact-missing.
    let decisions = evaluateReadiness(snapshot([producer, consumer]));
    const missing = decisions.find((d) => d.taskId === ("p1:consumer" as TaskId))!;
    expect(missing.runnable).toBe(false);
    expect(missing.reasons).toContain("artifact-missing");

    // Producer emitted the matching artifact -> runnable.
    const artifact: ArtifactRecord = {
      artifactId: "a1" as never,
      projectId: "p1" as never,
      taskId: "p1:producer" as TaskId,
      producerAgentId: "p1:worker:1" as never,
      type: "plan",
      status: "complete",
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    };
    decisions = evaluateReadiness(snapshot([producer, consumer], { artifacts: [artifact] }));
    expect(decisions.find((d) => d.taskId === ("p1:consumer" as TaskId))!.runnable).toBe(true);
  });

  it("ignores optional inputs that are unsatisfied", () => {
    const producer = task({ taskId: "p1:producer", projectId: "p1", status: "completed" });
    const consumer = task({
      taskId: "p1:consumer",
      projectId: "p1",
      status: "created",
      inputArtifacts: [
        {
          name: "plan",
          type: "plan",
          from: { taskId: "p1:producer" as TaskId, outputName: "plan" },
          required: false, // optional, may legitimately be absent
        },
      ],
    });
    const decisions = evaluateReadiness(snapshot([producer, consumer]));
    expect(decisions.find((d) => d.taskId === ("p1:consumer" as TaskId))!.runnable).toBe(true);
  });
});

describe("M7-4 TaskReadinessEvaluator: explicit holds (manual/policy/external)", () => {
  it("blocks on a persisted manual hold carried on the TaskRecord", () => {
    const held = task({
      taskId: "p1:held",
      projectId: "p1",
      status: "created",
      block: { kind: "manual", reason: "awaiting human approval" },
    });
    const decisions = evaluateReadiness(snapshot([held]));
    const d = decisions.find((x) => x.taskId === ("p1:held" as TaskId))!;
    expect(d.runnable).toBe(false);
    expect(d.reasons).toContain("manually-blocked");
  });

  it("blocks on an explicit external hold passed via options", () => {
    const task1 = task({ taskId: "p1:gated", projectId: "p1", status: "created" });
    const blocks = new Map<TaskId, TaskBlock>([
      [parseTaskId("p1:gated"), { kind: "external", reason: "gate closed" }],
    ]);
    const decisions = evaluateReadiness(snapshot([task1]), { blocks });
    const d = decisions.find((x) => x.taskId === ("p1:gated" as TaskId))!;
    expect(d.runnable).toBe(false);
    expect(d.reasons).toContain("external-blocked");
  });

  it("blocks on a policy hold", () => {
    const task1 = task({ taskId: "p1:policy", projectId: "p1", status: "created" });
    const blocks = new Map<TaskId, TaskBlock>([[parseTaskId("p1:policy"), { kind: "policy" }]]);
    const decisions = evaluateReadiness(snapshot([task1]), { blocks });
    expect(decisions.find((x) => x.taskId === ("p1:policy" as TaskId))!.reasons).toContain(
      "policy-blocked",
    );
  });

  it("explicit holds persist independently of dependency/artifact satisfaction", () => {
    const root = task({ taskId: "p1:root", projectId: "p1", status: "completed" });
    const child = task({
      taskId: "p1:child",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:root" as TaskId],
      block: { kind: "manual" },
    });
    const decisions = evaluateReadiness(snapshot([root, child]));
    const d = decisions.find((x) => x.taskId === ("p1:child" as TaskId))!;
    expect(d.runnable).toBe(false);
    // Dependency is satisfied but the manual block still wins.
    expect(d.reasons).toEqual(["manually-blocked"]);
  });
});

describe("M7-4 TaskReadinessEvaluator: structural graph validity (AC-2)", () => {
  it("marks every task graph-invalid when the graph has a cycle (fail-closed default)", () => {
    const a = task({
      taskId: "p1:a",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:b" as TaskId],
    });
    const b = task({
      taskId: "p1:b",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:a" as TaskId],
    });
    const decisions = evaluateReadiness(snapshot([a, b]));
    for (const d of decisions) {
      expect(d.runnable).toBe(false);
      expect(d.reasons).toContain("graph-invalid");
    }
  });

  it("does not fail-closed when failClosedOnInvalidGraph is false", () => {
    const a = task({
      taskId: "p1:a",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:b" as TaskId],
    });
    const b = task({
      taskId: "p1:b",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:a" as TaskId],
    });
    const c = task({ taskId: "p1:c", projectId: "p1", status: "created" });
    const decisions = evaluateReadiness(snapshot([a, b, c]), { failClosedOnInvalidGraph: false });
    const byId = new Map(decisions.map((d) => [d.taskId, d]));
    // The cycle only involves a and b; c is untouched.
    expect(byId.get("p1:a" as TaskId)!.reasons).toContain("graph-invalid");
    expect(byId.get("p1:b" as TaskId)!.reasons).toContain("graph-invalid");
    expect(byId.get("p1:c" as TaskId)!.runnable).toBe(true);
  });
});

describe("M7-4 TaskReadinessEvaluator: selectRunnableTasks convenience (AC-1/AC-3)", () => {
  it("selects only runnable ids over a small DAG, derived from evaluateReadiness", () => {
    const root = task({ taskId: "p1:root", projectId: "p1", status: "completed" });
    const a = task({
      taskId: "p1:a",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:root" as TaskId],
    });
    const b = task({ taskId: "p1:b", projectId: "p1", status: "queued" });
    const c = task({ taskId: "p1:c", projectId: "p1", status: "running" }); // not runnable status

    const runnable = selectRunnableTasks(snapshot([root, a, b, c]));
    expect(runnable.sort()).toEqual(["p1:a", "p1:b"]);
  });

  it("the port implementation and free function agree", () => {
    const root = task({ taskId: "p1:root", projectId: "p1", status: "completed" });
    const a = task({
      taskId: "p1:a",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:root" as TaskId],
    });
    const snap = snapshot([root, a]);
    expect(pureTaskReadinessEvaluator.selectRunnableTasks(snap).sort()).toEqual(
      selectRunnableTasks(snap).sort(),
    );
    expect(pureTaskReadinessEvaluator.evaluateReadiness(snap)).toEqual(evaluateReadiness(snap));
  });
});

describe("M7-4 TaskReadinessEvaluator: purity and no-coupling guarantees (AC-4)", () => {
  it("does not mutate the input snapshot", () => {
    const root = task({ taskId: "p1:root", projectId: "p1", status: "completed" });
    const child = task({
      taskId: "p1:child",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:root" as TaskId],
    });
    const snap = snapshot([root, child]);
    const before = JSON.stringify(snap);
    evaluateReadiness(snap);
    expect(JSON.stringify(snap)).toBe(before);
  });

  it("consumes stored RunResults only as a completion signal (no execution/persistence)", () => {
    const root = task({ taskId: "p1:root", projectId: "p1", status: "completed" });
    const runResult: RunResult = {
      runId: "r1" as never,
      taskId: "p1:root" as TaskId,
      agentId: "p1:worker:1" as never,
      outcome: "completed",
      summary: "done",
      artifactIds: [],
      warnings: [],
      nextActions: [],
      completedAt: "2024-01-01T00:00:00Z",
    };
    const child = task({
      taskId: "p1:child",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:root" as TaskId],
    });
    // Readiness is driven by TaskRecord.status === 'completed', not by the RunResult
    // directly; the RunResult is present in the snapshot as the stored signal.
    const decisions = evaluateReadiness(snapshot([root, child], { runResults: [runResult] }));
    expect(decisions.find((d) => d.taskId === ("p1:child" as TaskId))!.runnable).toBe(true);
  });

  it("accumulates multiple independent reasons for one blocked task", () => {
    const held = task({
      taskId: "p1:held",
      projectId: "p1",
      status: "created",
      dependsOn: ["p1:missing" as TaskId],
      inputArtifacts: [
        {
          name: "plan",
          type: "plan",
          from: { taskId: "p1:producer" as TaskId, outputName: "plan" },
          required: true,
        },
      ],
      block: { kind: "policy" },
    });
    const decisions = evaluateReadiness(snapshot([held]));
    const reasons: TaskReadinessReason[] = decisions[0]!.reasons;
    expect(reasons).toContain("dependency-incomplete");
    expect(reasons).toContain("artifact-missing");
    expect(reasons).toContain("policy-blocked");
    expect(decisions[0]!.runnable).toBe(false);
  });
});
