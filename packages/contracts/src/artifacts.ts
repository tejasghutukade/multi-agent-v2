import type { AgentId, ArtifactId, ProjectId, RunId, TaskId } from "./ids";

export type ArtifactType = "plan" | "review" | "patch" | "report" | "log" | "other";

export type ArtifactStatus = "open" | "complete" | "partial" | "incomplete" | "failed";

/**
 * Deterministic artifact declaration emitted by a producing task (M7-2).
 *
 * Declarations are CONTRACTS only — they describe the logical artifacts a task
 * promises to produce. They are intentionally separate from {@link ArtifactRecord}
 * / {@link ArtifactReference} instances, which are recorded post-hoc once an
 * artifact actually exists on disk.
 *
 * Linkage is deterministic: a downstream `inputArtifacts` entry binds to a
 * specific upstream `outputArtifacts` entry by the combination of the upstream
 * `taskId` + this logical `name` + `type`. The `type` alone is ambiguous when
 * multiple upstreams emit the same type, so it is never used as the sole key.
 *
 * - `name` MUST be unique within a single task's `outputArtifacts`.
 * - `required: true` outputs MUST be satisfied (an `ArtifactRecord` of matching
 *   `type` produced by this task exists) before the task may complete
 *   successfully. Enforcement is owned by the M7-4 readiness evaluator, not here.
 * - `required: false` outputs are explicitly optional and may be legitimately
 *   absent at completion.
 */
export interface ArtifactOutputDeclaration {
  /** Logical output name, unique within the producing task. */
  name: string;
  /** Artifact type, drawn from the shared {@link ArtifactType} vocabulary. */
  type: ArtifactType;
  /** When true, the M7-4 readiness evaluator requires this output to be produced before completion. */
  required: boolean;
}

/**
 * Deterministic artifact declaration consumed by a task (M7-2).
 *
 * An input binds to a specific upstream output by `from.taskId` +
 * `from.outputName`, never by type alone. The referenced upstream `taskId` and
 * output `name` MUST exist on the upstream task's `outputArtifacts`, and the
 * upstream output's `type` MUST be compatible with this input's `type`.
 *
 * - `name` MUST be unique within a single task's `inputArtifacts`.
 * - `required: true` inputs MUST be satisfied (a produced `ArtifactRecord` of
 *   matching type from the referenced upstream task) before the task may start.
 * - `required: false` inputs are explicitly optional.
 */
export interface ArtifactInputDeclaration {
  /** Logical input name, unique within the consuming task. */
  name: string;
  /** Expected artifact type, drawn from the shared {@link ArtifactType} vocabulary. */
  type: ArtifactType;
  /** Deterministic link to the upstream task's logical output. */
  from: {
    /** Upstream task that produces the referenced output. */
    taskId: TaskId;
    /** Logical output name declared on the upstream task's `outputArtifacts`. */
    outputName: string;
  };
  /** When true, the M7-4 readiness evaluator requires this input before the task may start. */
  required: boolean;
}

export interface ArtifactRecord {
  artifactId: ArtifactId;
  projectId: ProjectId;
  taskId: TaskId;
  /** Run that produced this artifact. Optional so pre-run metadata records remain valid. */
  runId?: RunId;
  producerAgentId: AgentId;
  type: ArtifactType;
  status: ArtifactStatus;
  /** On-disk path the artifact was written to (per-project artifact dir, M4-0). */
  path?: string;
  /** Size in bytes of the artifact content. */
  size?: number;
  /** Deterministic sha256 of the artifact content, computed by the store on record. */
  hash?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ArtifactReference {
  artifactId: ArtifactId;
  type: ArtifactType;
  uri: string;
}

/**
 * Validation error produced by {@link validateArtifactDeclarations}. Pure:
 * takes declarative inputs and returns a list of human-readable problems, with
 * no side effects and no storage access.
 */
export interface ArtifactDeclarationError {
  /** "output" when the error is on a producing task, "input" for a consuming task. */
  kind: "output" | "input";
  /** The task the declaration belongs to (producer for outputs, consumer for inputs). */
  taskId: TaskId;
  /** The offending declaration's logical name (empty string for collection-level errors). */
  declarationName: string;
  message: string;
}

/**
 * Aggregated artifact declarations for a single task (producer + consumer side).
 * Used by {@link validateArtifactDeclarations} to cross-check inputs against the
 * upstream outputs they reference.
 */
export interface TaskArtifactDeclarations {
  taskId: TaskId;
  inputArtifacts: readonly ArtifactInputDeclaration[];
  outputArtifacts: readonly ArtifactOutputDeclaration[];
}

/**
 * Pure cross-task validation of artifact declarations (M7-2).
 *
 * Enforces the documented invariants:
 *  - output names unique within a task;
 *  - input names unique within a task;
 *  - every input identifies an existing upstream task + output name;
 *  - the referenced upstream output exists on that task;
 *  - the referenced upstream output's type is compatible with the input's type.
 *
 * Required/optional (`required: boolean`) is explicitly represented per
 * declaration but is NOT enforced here — it is the M7-4 readiness evaluator's
 * job to require satisfied required outputs before completion and satisfied
 * required inputs before start. This function only validates the *shape and
 * linkage* of the contract, so it can run at declaration/parse time.
 *
 * `upstream` maps an upstream `taskId` to the output declarations it declares.
 * An input whose `from.taskId` is absent from `upstream` is reported as an
 * unresolved reference (never silently treated as satisfiable).
 *
 * @returns A list of errors; empty means the declarations are linkable.
 */
export function validateArtifactDeclarations(
  task: TaskArtifactDeclarations,
  upstream: ReadonlyMap<TaskId, readonly ArtifactOutputDeclaration[]>,
): ArtifactDeclarationError[] {
  const errors: ArtifactDeclarationError[] = [];

  // Output name uniqueness within the task.
  const seenOutputs = new Set<string>();
  for (const out of task.outputArtifacts) {
    if (seenOutputs.has(out.name)) {
      errors.push({
        kind: "output",
        taskId: task.taskId,
        declarationName: out.name,
        message: `duplicate output declaration name "${out.name}" within task ${task.taskId}`,
      });
    }
    seenOutputs.add(out.name);
  }

  // Input name uniqueness within the task.
  const seenInputs = new Set<string>();
  for (const inp of task.inputArtifacts) {
    if (seenInputs.has(inp.name)) {
      errors.push({
        kind: "input",
        taskId: task.taskId,
        declarationName: inp.name,
        message: `duplicate input declaration name "${inp.name}" within task ${task.taskId}`,
      });
    }
    seenInputs.add(inp.name);
  }

  // Each input must reference an existing upstream task + output name with a compatible type.
  for (const inp of task.inputArtifacts) {
    const upstreamOutputs = upstream.get(inp.from.taskId);
    if (!upstreamOutputs) {
      errors.push({
        kind: "input",
        taskId: task.taskId,
        declarationName: inp.name,
        message: `input "${inp.name}" references unknown upstream task ${inp.from.taskId}`,
      });
      continue;
    }
    const upstreamOutput = upstreamOutputs.find((o) => o.name === inp.from.outputName);
    if (!upstreamOutput) {
      errors.push({
        kind: "input",
        taskId: task.taskId,
        declarationName: inp.name,
        message: `input "${inp.name}" references unknown upstream output "${inp.from.outputName}" on task ${inp.from.taskId}`,
      });
      continue;
    }
    if (upstreamOutput.type !== inp.type) {
      errors.push({
        kind: "input",
        taskId: task.taskId,
        declarationName: inp.name,
        message: `input "${inp.name}" type "${inp.type}" is incompatible with upstream output "${inp.from.outputName}" type "${upstreamOutput.type}"`,
      });
    }
  }

  return errors;
}

/**
 * Derive the canonical expected artifact types for a producing task from its
 * declared `outputArtifacts` (M7-2 alignment with M4-2 idempotent reuse).
 *
 * The narrower, retry-only `RetryOrphanedRequest.expectedArtifacts` field
 * (broker-client.ts) is a TYPE-ONLY projection of these declarations; this
 * helper is the single source of truth that maps declarations -> the
 * `{ taskId, types }` shape the retry request expects, so the two never diverge
 * into a competing model. `filterRequired`, when true, restricts the result to
 * `required: true` outputs (the artifacts a retry MUST be able to reuse).
 */
export function expectedArtifactTypesForTask(
  taskId: TaskId,
  outputs: readonly ArtifactOutputDeclaration[],
  filterRequired = false,
): { taskId: TaskId; types: ArtifactType[] } {
  const types = (filterRequired ? outputs.filter((o) => o.required) : outputs).map((o) => o.type);
  // De-duplicate while preserving order so the retry request is stable.
  const seen = new Set<ArtifactType>();
  const unique: ArtifactType[] = [];
  for (const t of types) {
    if (!seen.has(t)) {
      seen.add(t);
      unique.push(t);
    }
  }
  return { taskId, types: unique };
}
