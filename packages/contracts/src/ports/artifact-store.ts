import type { ArtifactRecord, ArtifactType } from "../artifacts";
import type { ArtifactId, ProjectId, RunId, TaskId } from "../ids";

export interface CreateArtifactInput {
  artifactId: ArtifactId;
  projectId: ProjectId;
  taskId: TaskId;
  producerAgentId: string;
  type: string;
}

/** Captures what a run produced for an already-created artifact: path, size, content hash. */
export interface RecordArtifactInput {
  artifactId: ArtifactId;
  /** Absolute on-disk path the artifact was written to. */
  path: string;
  /** Size in bytes of the content at `path`. */
  size: number;
  /** sha256 of the content at `path`, computed by the caller (or store) for idempotency. */
  hash: string;
  /** Run that produced this artifact. */
  runId?: RunId;
}

/** Mark every artifact produced by a run as 'partial'. Used when a run ends
 * incomplete or aborted so its output stays discoverable (never auto-deleted). */
export interface MarkPartialInput {
  runId: RunId;
}

/** Selector for explicit artifact cleanup. */
export interface CleanArtifactsInput {
  taskId?: TaskId;
  runId?: RunId;
}

export interface ArtifactStore {
  create(input: CreateArtifactInput): Promise<ArtifactRecord>;
  get(artifactId: ArtifactId): Promise<ArtifactRecord | null>;
  listByTask(taskId: TaskId): Promise<ArtifactRecord[]>;
  /** Record the on-disk path, size, and content hash an agent produced for an artifact. */
  recordArtifact(input: RecordArtifactInput): Promise<ArtifactRecord>;
  /** Return all artifacts recorded for a task or run (manifest). */
  getManifest(selector: { taskId?: TaskId; runId?: RunId }): Promise<ArtifactRecord[]>;
  /**
   * Re-run reuse (M4-2): return the existing recorded artifacts for a task that are
   * candidates for reuse. An artifact is reusable only when it carries a content hash
   * (the validity signal from M4-1); records without a hash cannot be trusted.
   */
  findExisting(taskId: TaskId): Promise<ArtifactRecord[]>;
  /**
   * Re-run reuse (M4-2): true when the manifest already holds every expected artifact
   * type, each with a content hash. Pass `expectedTypes` to require specific types;
   * omit it to require only that some hash-bearing artifact exists for the task.
   */
  hasArtifacts(taskId: TaskId, expectedTypes?: ArtifactType[]): Promise<boolean>;
  /** Mark every artifact produced by a run 'partial' (retained, never auto-deleted). */
  markPartial(input: MarkPartialInput): Promise<void>;
  /** Explicitly remove artifacts. Partial artifacts are preserved unless cleaned here. */
  cleanArtifacts(input: CleanArtifactsInput): Promise<void>;
}
