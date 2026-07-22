import { describe, expect, it } from "vitest";
import type { ProjectId, TaskId } from "./ids";
import {
  type ArtifactInputDeclaration,
  type ArtifactOutputDeclaration,
  type TaskArtifactDeclarations,
  expectedArtifactTypesForTask,
  validateArtifactDeclarations,
} from "./artifacts";
import type { TaskRecord } from "./tasks";

/** Mirrors how a store normalizes a persisted `TaskRecord` after `JSON.parse`:
 *  optional declaration arrays default to `[]` so application code never has to
 *  null-check them (M7-2 backward compatibility, AC-3). The returned shape has
 *  the declaration arrays as required (always `[]` when absent) to model the
 *  post-normalization contract. */
interface NormalizedTaskRecord extends TaskRecord {
  outputArtifacts: ArtifactOutputDeclaration[];
  inputArtifacts: ArtifactInputDeclaration[];
}

function normalizeTaskRecord(raw: unknown): NormalizedTaskRecord {
  const rec = raw as Record<string, unknown>;
  return {
    ...(rec as unknown as TaskRecord),
    outputArtifacts: (rec.outputArtifacts as ArtifactOutputDeclaration[] | undefined) ?? [],
    inputArtifacts: (rec.inputArtifacts as ArtifactInputDeclaration[] | undefined) ?? [],
  };
}

describe("M7-2 artifact declarations: backward compatibility (AC-3)", () => {
  it("parses a pre-M7-2 TaskRecord (no declarations) with empty arrays", () => {
    const legacy: TaskRecord = {
      taskId: "p1:t1" as TaskId,
      projectId: "p1" as ProjectId,
      title: "legacy task",
      status: "completed",
      assignedAgentId: null,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    };
    const normalized = normalizeTaskRecord(JSON.parse(JSON.stringify(legacy)));
    expect(normalized.outputArtifacts).toEqual([]);
    expect(normalized.inputArtifacts).toEqual([]);
  });

  it("preserves declared outputs/inputs when present", () => {
    const raw = {
      taskId: "p1:t1",
      projectId: "p1",
      title: "producer",
      status: "running",
      assignedAgentId: "p1:worker:1",
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
      outputArtifacts: [{ name: "plan", type: "plan", required: true }],
      inputArtifacts: [],
    };
    const normalized = normalizeTaskRecord(raw);
    expect(normalized.outputArtifacts[0]).toEqual({ name: "plan", type: "plan", required: true });
    expect(normalized.inputArtifacts).toEqual([]);
  });

  it("treats a missing field and an explicit [] equivalently", () => {
    const a = normalizeTaskRecord({ outputArtifacts: undefined });
    const b = normalizeTaskRecord({ outputArtifacts: [] });
    expect(a.outputArtifacts).toEqual(b.outputArtifacts);
  });
});

describe("M7-2 artifact declarations: linkage validation (AC-2)", () => {
  const producerId = "p1:producer" as TaskId;
  const consumerId = "p1:consumer" as TaskId;
  const upstreamOutputs: ArtifactOutputDeclaration[] = [
    { name: "plan", type: "plan", required: true },
    { name: "report", type: "report", required: false },
  ];

  const upstream = new Map<TaskId, readonly ArtifactOutputDeclaration[]>([
    [producerId, upstreamOutputs],
  ]);

  it("accepts a valid input linking to an existing upstream output", () => {
    const task: TaskArtifactDeclarations = {
      taskId: consumerId,
      inputArtifacts: [
        {
          name: "upstreamPlan",
          type: "plan",
          from: { taskId: producerId, outputName: "plan" },
          required: true,
        },
      ],
      outputArtifacts: [],
    };
    expect(validateArtifactDeclarations(task, upstream)).toEqual([]);
  });

  it("rejects a type-incompatible input link", () => {
    const task: TaskArtifactDeclarations = {
      taskId: consumerId,
      inputArtifacts: [
        {
          name: "bad",
          type: "report",
          from: { taskId: producerId, outputName: "plan" },
          required: true,
        },
      ],
      outputArtifacts: [],
    };
    const errors = validateArtifactDeclarations(task, upstream);
    expect(errors).toHaveLength(1);
    const [first] = errors;
    expect(first!.kind).toBe("input");
    expect(first!.message).toContain("incompatible");
  });

  it("rejects an input referencing an unknown upstream output name", () => {
    const task: TaskArtifactDeclarations = {
      taskId: consumerId,
      inputArtifacts: [
        {
          name: "missing",
          type: "plan",
          from: { taskId: producerId, outputName: "nope" },
          required: true,
        },
      ],
      outputArtifacts: [],
    };
    const errors = validateArtifactDeclarations(task, upstream);
    expect(errors).toHaveLength(1);
    const [first] = errors;
    expect(first!.message).toContain("unknown upstream output");
  });

  it("rejects an input referencing an unknown upstream task", () => {
    const task: TaskArtifactDeclarations = {
      taskId: consumerId,
      inputArtifacts: [
        {
          name: "ghost",
          type: "plan",
          from: { taskId: "p1:ghost" as TaskId, outputName: "plan" },
          required: true,
        },
      ],
      outputArtifacts: [],
    };
    const errors = validateArtifactDeclarations(task, upstream);
    expect(errors).toHaveLength(1);
    const [first] = errors;
    expect(first!.message).toContain("unknown upstream task");
  });

  it("rejects duplicate output names within a task", () => {
    const task: TaskArtifactDeclarations = {
      taskId: producerId,
      inputArtifacts: [],
      outputArtifacts: [
        { name: "dup", type: "plan", required: true },
        { name: "dup", type: "report", required: false },
      ],
    };
    const errors = validateArtifactDeclarations(task, new Map());
    expect(errors).toHaveLength(1);
    const [first] = errors;
    expect(first!.kind).toBe("output");
    expect(first!.message).toContain("duplicate output");
  });

  it("rejects duplicate input names within a task", () => {
    const task: TaskArtifactDeclarations = {
      taskId: consumerId,
      outputArtifacts: [],
      inputArtifacts: [
        {
          name: "dup",
          type: "plan",
          from: { taskId: producerId, outputName: "plan" },
          required: true,
        },
        {
          name: "dup",
          type: "report",
          from: { taskId: producerId, outputName: "report" },
          required: false,
        },
      ],
    };
    const errors = validateArtifactDeclarations(task, upstream);
    expect(errors).toHaveLength(1);
    const [first] = errors;
    expect(first!.kind).toBe("input");
    expect(first!.message).toContain("duplicate input");
  });

  it("does not enforce required/optional (shape & linkage only)", () => {
    // A required input whose upstream output is optional must still validate:
    // `required` is an M7-4 readiness concern, not a linkage concern.
    const task: TaskArtifactDeclarations = {
      taskId: consumerId,
      inputArtifacts: [
        {
          name: "optInput",
          type: "report",
          from: { taskId: producerId, outputName: "report" },
          required: true,
        },
      ],
      outputArtifacts: [],
    };
    expect(validateArtifactDeclarations(task, upstream)).toEqual([]);
  });
});

describe("M7-2 expected-artifact alignment (AC-4)", () => {
  const producerId = "p1:producer" as TaskId;
  const outputs: ArtifactOutputDeclaration[] = [
    { name: "plan", type: "plan", required: true },
    { name: "report", type: "report", required: false },
    { name: "report2", type: "report", required: true }, // duplicate type, deduped
  ];

  it("derives the type-only projection used by RetryOrphanedRequest", () => {
    const derived = expectedArtifactTypesForTask(producerId, outputs);
    // Note: `types` is `ArtifactType[]`, the same vocabulary RetryOrphanedRequest uses.
    expect(derived).toEqual({ taskId: producerId, types: ["plan", "report"] });
  });

  it("can restrict to required outputs only", () => {
    const derived = expectedArtifactTypesForTask(producerId, outputs, true);
    expect(derived.types).toEqual(["plan", "report"]); // report2 also required but same type
  });

  it("produces an empty type list when there are no outputs", () => {
    expect(expectedArtifactTypesForTask(producerId, [])).toEqual({
      taskId: producerId,
      types: [],
    });
  });
});
