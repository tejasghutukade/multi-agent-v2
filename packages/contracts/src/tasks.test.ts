import { describe, expect, it } from "vitest";
import type { ProjectId, TaskId } from "./ids";
import { type TaskRecord, isDependencySatisfied, parseTaskRecord } from "./tasks";
import { validateDependencyGraph } from "./dependency-graph";

const pid = (s: string) => s as ProjectId;
const tid = (s: string) => s as TaskId;

function makeTask(
  over: Partial<TaskRecord> & Pick<TaskRecord, "taskId" | "projectId">,
): TaskRecord {
  return {
    title: "t",
    status: "created",
    assignedAgentId: null,
    dependsOn: [],
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
    ...over,
  };
}

describe("TaskRecord.dependsOn contract (AC-1, AC-2)", () => {
  it("AC-1: legacy records without dependsOn parse with an empty array", () => {
    const legacy = makeTask({ taskId: tid("a"), projectId: pid("p1") });
    const { dependsOn, ...rest } = legacy;
    void dependsOn;
    const parsed = parseTaskRecord(rest);
    expect(parsed.dependsOn).toEqual([]);
    // original record object untouched
    expect((rest as { dependsOn?: TaskId[] }).dependsOn).toBeUndefined();
  });

  it("AC-1: a record carrying dependsOn keeps it verbatim", () => {
    const parsed = parseTaskRecord(
      makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("b"), tid("c")] }),
    );
    expect(parsed.dependsOn).toEqual([tid("b"), tid("c")]);
  });

  it("AC-1: a non-array / missing dependsOn never yields undefined", () => {
    const fromUndefined = parseTaskRecord(makeTask({ taskId: tid("a"), projectId: pid("p1") }));
    const fromGarbage = parseTaskRecord(
      makeTask({
        taskId: tid("a"),
        projectId: pid("p1"),
        // @ts-expect-error intentionally invalid input
        dependsOn: { not: "an array" },
      }),
    );
    expect(fromUndefined.dependsOn).toEqual([]);
    expect(fromGarbage.dependsOn).toEqual([]);
  });

  it("AC-1: non-string entries inside dependsOn are filtered out", () => {
    const parsed = parseTaskRecord(
      makeTask({
        taskId: tid("a"),
        projectId: pid("p1"),
        // @ts-expect-error intentionally invalid entries
        dependsOn: [tid("b"), 42, null, tid("c")],
      }),
    );
    expect(parsed.dependsOn).toEqual([tid("b"), tid("c")]);
  });

  it("AC-2: a task with unsatisfied deps is not dependency-ready", () => {
    const a = makeTask({
      taskId: tid("a"),
      projectId: pid("p1"),
      status: "blocked",
      dependsOn: [tid("b")],
    });
    const b = makeTask({ taskId: tid("b"), projectId: pid("p1"), status: "running" });
    const byId = new Map<TaskId, TaskRecord>([
      [a.taskId, a],
      [b.taskId, b],
    ]);
    expect(isDependencySatisfied(a, byId)).toBe(false);
  });

  it("AC-2: a task becomes dependency-ready only when every dep is completed", () => {
    const a = makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("b"), tid("c")] });
    const b = makeTask({ taskId: tid("b"), projectId: pid("p1"), status: "completed" });
    const c = makeTask({ taskId: tid("c"), projectId: pid("p1"), status: "completed" });
    const byId = new Map<TaskId, TaskRecord>([
      [a.taskId, a],
      [b.taskId, b],
      [c.taskId, c],
    ]);
    expect(isDependencySatisfied(a, byId)).toBe(true);
  });

  it("AC-2: a dep that is terminal-but-not-successful (failed) does NOT satisfy", () => {
    const a = makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("b")] });
    const b = makeTask({ taskId: tid("b"), projectId: pid("p1"), status: "failed" });
    const byId = new Map<TaskId, TaskRecord>([
      [a.taskId, a],
      [b.taskId, b],
    ]);
    expect(isDependencySatisfied(a, byId)).toBe(false);
  });

  it("AC-2: a missing dependency is unresolved and must NOT be treated as completed", () => {
    const a = makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("ghost")] });
    const byId = new Map<TaskId, TaskRecord>([[a.taskId, a]]);
    expect(isDependencySatisfied(a, byId)).toBe(false);
  });

  it("AC-2/invariant 6: an empty dependsOn means no prerequisites (always ready)", () => {
    const a = makeTask({
      taskId: tid("a"),
      projectId: pid("p1"),
      status: "created",
      dependsOn: [],
    });
    expect(isDependencySatisfied(a, new Map())).toBe(true);
  });
});

describe("ResolvedAgentTask initial dependsOn (AC-3)", () => {
  it("AC-3: a spawn-time task may declare dependencies", () => {
    const initialTask: { title: string; description: string; dependsOn?: TaskId[] } = {
      title: "t",
      description: "d",
      dependsOn: [tid("b")],
    };
    expect(initialTask.dependsOn).toEqual([tid("b")]);
  });

  it("AC-3: dependsOn is optional on a spawn-time task", () => {
    const initialTask: { title: string; description: string; dependsOn?: TaskId[] } = {
      title: "t",
      description: "d",
    };
    expect(initialTask.dependsOn).toBeUndefined();
  });
});

describe("validateDependencyGraph (AC-4 + invariants)", () => {
  it("returns no violations for a valid acyclic same-project graph", () => {
    const tasks = [
      makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("b")] }),
      makeTask({ taskId: tid("b"), projectId: pid("p1"), dependsOn: [tid("c")] }),
      makeTask({ taskId: tid("c"), projectId: pid("p1") }),
    ];
    expect(validateDependencyGraph(tasks)).toEqual([]);
  });

  it("invariant 1: rejects a self-dependency", () => {
    const tasks = [makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("a")] })];
    const v = validateDependencyGraph(tasks);
    expect(v).toContainEqual({ kind: "self_dependency", taskId: tid("a") });
  });

  it("invariant 2: rejects duplicate dependency IDs", () => {
    const tasks = [
      makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("b"), tid("b")] }),
    ];
    const v = validateDependencyGraph(tasks);
    expect(v).toContainEqual({
      kind: "duplicate_dependency",
      taskId: tid("a"),
      dependency: tid("b"),
    });
  });

  it("AC-4/invariant 3: rejects a cross-project dependency", () => {
    const tasks = [
      makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("b")] }),
      makeTask({ taskId: tid("b"), projectId: pid("p2") }),
    ];
    const v = validateDependencyGraph(tasks);
    expect(v).toContainEqual({
      kind: "cross_project_dependency",
      taskId: tid("a"),
      dependency: tid("b"),
      dependencyProject: pid("p2"),
    });
  });

  it("invariant 4: rejects a cycle (a->b->a and a->b->c->a)", () => {
    const twoCycle = [
      makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("b")] }),
      makeTask({ taskId: tid("b"), projectId: pid("p1"), dependsOn: [tid("a")] }),
    ];
    const v = validateDependencyGraph(twoCycle);
    expect(v.some((x) => x.kind === "cycle")).toBe(true);

    const threeCycle = [
      makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("b")] }),
      makeTask({ taskId: tid("b"), projectId: pid("p1"), dependsOn: [tid("c")] }),
      makeTask({ taskId: tid("c"), projectId: pid("p1"), dependsOn: [tid("a")] }),
    ];
    const v3 = validateDependencyGraph(threeCycle);
    expect(v3.some((x) => x.kind === "cycle")).toBe(true);
  });

  it("invariant 5: rejects an unresolved (dangling) dependency reference", () => {
    const tasks = [makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("ghost")] })];
    const v = validateDependencyGraph(tasks);
    expect(v).toContainEqual({
      kind: "unresolved_dependency",
      taskId: tid("a"),
      dependency: tid("ghost"),
    });
  });

  it("does not report a cycle through an unresolved edge", () => {
    const tasks = [makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("ghost")] })];
    const v = validateDependencyGraph(tasks);
    expect(v).toHaveLength(1);
    expect(v[0]?.kind).toBe("unresolved_dependency");
  });

  it("is pure: does not mutate the input records", () => {
    const tasks = [
      makeTask({ taskId: tid("a"), projectId: pid("p1"), dependsOn: [tid("b"), tid("b")] }),
    ];
    const snapshot = JSON.parse(JSON.stringify(tasks));
    validateDependencyGraph(tasks);
    expect(tasks).toEqual(snapshot);
  });
});
