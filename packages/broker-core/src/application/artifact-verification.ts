import { statSync } from "node:fs";

import type { ArtifactRecord, ArtifactType } from "@contracts/artifacts";
import type { TaskId } from "@contracts/ids";
import type { ArtifactStore } from "@contracts/ports/artifact-store";

export interface VerificationResult {
  /** True only when the manifest has at least one entry and every entry is a non-empty on-disk file. */
  ok: boolean;
  /** Manifest entries whose on-disk path does not exist. */
  missing: string[];
  /** Manifest entries whose on-disk file exists but is 0 bytes. */
  empty: string[];
}

/**
 * M4-3 (blueprint §25): verify that the deliverables recorded in the artifact
 * manifest actually exist on disk and are non-empty. We never trust the DB
 * record alone — verification reads real on-disk file sizes via `fs.statSync`.
 *
 * The manifest (from `ArtifactStore.getManifest`) tells us which artifacts a
 * run was expected to produce and where; this checks each path resolves to a
 * regular file with size > 0.
 */
export async function verifyArtifacts(
  artifactStore: ArtifactStore,
  taskId: TaskId,
  expectedTypes?: readonly ArtifactType[],
): Promise<VerificationResult> {
  const manifest = await artifactStore.getManifest({ taskId });
  const candidates = expectedTypes
    ? manifest.filter((entry) => expectedTypes.includes(entry.type))
    : manifest;

  const missing: string[] = [];
  const empty: string[] = [];

  if (candidates.length === 0) {
    // No recorded deliverables means there is nothing to attest — treat as a
    // silent empty delivery and refuse to declare completion.
    return { ok: false, missing: [`task:${taskId}`], empty };
  }

  for (const entry of candidates) {
    checkOnDisk(entry, missing, empty);
  }

  return { ok: missing.length === 0 && empty.length === 0, missing, empty };
}

function checkOnDisk(entry: ArtifactRecord, missing: string[], empty: string[]): void {
  const path = entry.path;
  if (!path) {
    missing.push(`artifact:${entry.artifactId}`);
    return;
  }
  let size: number;
  try {
    const stats = statSync(path);
    if (!stats.isFile()) {
      missing.push(`artifact:${entry.artifactId}`);
      return;
    }
    size = stats.size;
  } catch {
    missing.push(`artifact:${entry.artifactId}`);
    return;
  }
  if (size === 0) {
    empty.push(`artifact:${entry.artifactId}`);
  }
}
