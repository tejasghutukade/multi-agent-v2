import type { ArtifactRecord, ArtifactType } from "@contracts/artifacts";
import type { ArtifactId, TaskId } from "@contracts/ids";
import type { ArtifactStore } from "@contracts/ports/artifact-store";
import { existsSync } from "node:fs";

/** One artifact a re-run expects to (re)produce. */
export interface ExpectedArtifact {
  artifactId: ArtifactId;
  type: ArtifactType;
}

/** An existing artifact the re-run can reuse instead of regenerating. */
export interface ReusableArtifact {
  artifactId: ArtifactId;
  record: ArtifactRecord;
}

/**
 * Re-run reuse decision (M4-2, blueprint §28).
 *
 * The decision is made here, in the broker/orchestrator layer, by reading the
 * manifest — the store does not silently redirect writes. An existing artifact
 * is reusable only when its manifest record carries a content hash (the validity
 * signal from M4-1) AND its on-disk path still exists. Anything missing or
 * invalid must be regenerated. The decision depends solely on the manifest
 * (type + hash) and file existence, never on wall-clock time.
 */
export class ArtifactReuseDecider {
  constructor(private readonly store: ArtifactStore) {}

  /** True when every expected artifact type is already present with a hash. */
  async canReuse(taskId: TaskId, expected: ExpectedArtifact[]): Promise<boolean> {
    return this.store.hasArtifacts(
      taskId,
      expected.map((e) => e.type),
    );
  }

  /**
   * Split the expected artifacts into those that can be reused (existing valid
   * record + file present) and those that must be regenerated. Deterministic for
   * the same task/inputs.
   */
  async planReuse(
    taskId: TaskId,
    expected: ExpectedArtifact[],
  ): Promise<{ reusable: ReusableArtifact[]; missing: ExpectedArtifact[] }> {
    const existing = await this.store.findExisting(taskId);
    const byType = new Map<ArtifactType, ArtifactRecord>();
    for (const record of existing) {
      if (record.path && existsSync(record.path)) byType.set(record.type, record);
    }
    const reusable: ReusableArtifact[] = [];
    const missing: ExpectedArtifact[] = [];
    for (const want of expected) {
      const record = byType.get(want.type);
      if (record) reusable.push({ artifactId: want.artifactId, record });
      else missing.push(want);
    }
    return { reusable, missing };
  }
}
