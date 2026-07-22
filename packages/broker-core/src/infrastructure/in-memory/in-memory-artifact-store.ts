import type { ArtifactRecord, ArtifactType } from "@contracts/artifacts";
import { sha256 } from "@contracts/hash";
import type { ArtifactId, RunId, TaskId } from "@contracts/ids";
import { parseAgentId } from "@contracts/ids";
import type { ArtifactStore, CleanArtifactsInput, CreateArtifactInput, MarkPartialInput, RecordArtifactInput } from "@contracts/ports/artifact-store";
import type { Clock } from "@contracts/ports/clock";
import { readFileSync } from "node:fs";

export class InMemoryArtifactStore implements ArtifactStore {
  private readonly artifacts = new Map<string, ArtifactRecord>();

  constructor(private readonly clock: Clock) {}

  async create(input: CreateArtifactInput): Promise<ArtifactRecord> {
    const now = this.clock.now();
    const record: ArtifactRecord = {
      artifactId: input.artifactId,
      projectId: input.projectId,
      taskId: input.taskId,
      producerAgentId: parseAgentId(input.producerAgentId),
      type: input.type as ArtifactType,
      status: "open",
      createdAt: now,
      updatedAt: now,
    };
    this.artifacts.set(input.artifactId, record);
    return { ...record };
  }

  async get(artifactId: ArtifactId): Promise<ArtifactRecord | null> {
    const found = this.artifacts.get(artifactId);
    return found ? { ...found } : null;
  }

  async listByTask(taskId: TaskId): Promise<ArtifactRecord[]> {
    return [...this.artifacts.values()]
      .filter((artifact) => artifact.taskId === taskId)
      .map((artifact) => ({ ...artifact }));
  }

  /** Record the on-disk path/size/hash the producing run left for an artifact. */
  async recordArtifact(input: RecordArtifactInput): Promise<ArtifactRecord> {
    const existing = this.artifacts.get(input.artifactId);
    if (!existing) throw new Error(`unknown artifact: ${input.artifactId}`);
    const content = readFileSync(input.path);
    const record: ArtifactRecord = {
      ...existing,
      path: input.path,
      size: input.size,
      hash: sha256(content),
      updatedAt: this.clock.now(),
    };
    if (input.runId !== undefined) record.runId = input.runId;
    this.artifacts.set(input.artifactId, record);
    return { ...record };
  }

  /** Return all artifacts recorded for a task or run (the manifest). */
  async getManifest(selector: { taskId?: TaskId; runId?: RunId }): Promise<ArtifactRecord[]> {
    return [...this.artifacts.values()]
      .filter(
        (artifact) =>
          (selector.taskId === undefined || artifact.taskId === selector.taskId) &&
          (selector.runId === undefined || artifact.runId === selector.runId),
      )
      .map((artifact) => ({ ...artifact }));
  }

  /** Re-run reuse (M4-2): existing hash-bearing artifacts recorded for a task. */
  async findExisting(taskId: TaskId): Promise<ArtifactRecord[]> {
    return (await this.getManifest({ taskId })).filter((a) => typeof a.hash === "string");
  }

  /** Re-run reuse (M4-2): every expected type already recorded with a hash. */
  async hasArtifacts(taskId: TaskId, expectedTypes?: ArtifactType[]): Promise<boolean> {
    const existing = await this.findExisting(taskId);
    if (expectedTypes === undefined) return existing.length > 0;
    const present = new Set(existing.map((a) => a.type));
    return expectedTypes.every((type) => present.has(type));
  }

  /** Mark every artifact produced by a run 'partial' (retained, never auto-deleted). */
  async markPartial(input: MarkPartialInput): Promise<void> {
    for (const [artifactId, record] of this.artifacts) {
      if (record.runId === input.runId) {
        this.artifacts.set(artifactId, { ...record, status: "partial", updatedAt: this.clock.now() });
      }
    }
  }

  /** Explicitly remove the selected artifacts. Partial artifacts survive unless cleaned here. */
  async cleanArtifacts(input: CleanArtifactsInput): Promise<void> {
    for (const [artifactId, record] of this.artifacts) {
      const matches =
        (input.runId === undefined || record.runId === input.runId) &&
        (input.taskId === undefined || record.taskId === input.taskId);
      if (matches) this.artifacts.delete(artifactId);
    }
  }
}
