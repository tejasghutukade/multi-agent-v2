import type { ArtifactStore } from "@contracts/ports/artifact-store";
import type { AuditLogger } from "@contracts/ports/audit-logger";
import { isWithinArtifactScope } from "@contracts/artifact-scope";
import type { Clock } from "@contracts/ports/clock";
import type { IdGenerator } from "@contracts/ports/id-generator";
import { parseProjectId, parseTaskId, parseArtifactId, parseRunId } from "@contracts/ids";
import { writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, it, expect } from "vitest";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";

export interface ScopeEnforcementHarness {
  /** The backing store, already wrapped in a ScopedArtifactStore. */
  store: ArtifactStore;
  /** The audit sink the scoped store logs violations to. */
  audit: AuditLogger;
  /** The project's artifact root (per M4-0). */
  artifactRoot: string;
  /** A path that resolves INSIDE the artifact root (in-scope). */
  inScopePath: string;
  /** A path that resolves OUTSIDE the artifact root (out-of-scope). */
  outOfScopePath: string;
  /** Clean up any on-disk temp the harness created. */
  cleanup: () => void;
}

/**
 * Build a ScopedArtifactStore over `delegate` whose resolver returns `artifactRoot`
 * for the seeded project, then exercise the three M4-5 acceptance behaviors.
 */
export function describeArtifactScopeEnforcement(
  label: string,
  build: (deps: { clock: Clock; ids: IdGenerator; audit: AuditLogger }) => ScopeEnforcementHarness,
): void {
  describe(`ArtifactScopeEnforcement (${label})`, () => {
    it("AC-2: accepts and records an artifact written inside the project artifact dir", async () => {
      const harness = build(makeDeps());
      try {
        await harness.store.create({
          artifactId: parseArtifactId("a1"),
          projectId: parseProjectId("proj"),
          taskId: parseTaskId("t1"),
          producerAgentId: "proj:s",
          type: "report",
        });
        const recorded = await harness.store.recordArtifact({
          artifactId: parseArtifactId("a1"),
          path: harness.inScopePath,
          size: 3,
          hash: "abc",
          runId: parseRunId("run-1"),
        });
        expect(recorded.path).toBe(harness.inScopePath);
        expect(harness.audit.recorded()).toHaveLength(0);
      } finally {
        harness.cleanup();
      }
    });

    it("AC-1: rejects an artifact path outside the project artifact dir", async () => {
      const harness = build(makeDeps());
      try {
        await harness.store.create({
          artifactId: parseArtifactId("a2"),
          projectId: parseProjectId("proj"),
          taskId: parseTaskId("t1"),
          producerAgentId: "proj:s",
          type: "report",
        });
        await expect(
          harness.store.recordArtifact({
            artifactId: parseArtifactId("a2"),
            path: harness.outOfScopePath,
            size: 3,
            hash: "abc",
            runId: parseRunId("run-1"),
          }),
        ).rejects.toThrow(/artifact_scope_violation|out of scope/i);
        // The out-of-scope write must NOT be recorded by the delegate.
        expect(await harness.store.get(parseArtifactId("a2"))).toMatchObject({ status: "open" });
      } finally {
        harness.cleanup();
      }
    });

    it("AC-3: audit-logs every out-of-scope write attempt as a violation", async () => {
      const harness = build(makeDeps());
      try {
        await harness.store.create({
          artifactId: parseArtifactId("a3"),
          projectId: parseProjectId("proj"),
          taskId: parseTaskId("t1"),
          producerAgentId: "proj:s",
          type: "report",
        });
        const attempt = harness.store.recordArtifact({
          artifactId: parseArtifactId("a3"),
          path: harness.outOfScopePath,
          size: 3,
          hash: "abc",
        });
        await expect(attempt).rejects.toThrow(/out of scope/i);
        await expect(attempt).rejects.toMatchObject({ code: "artifact_scope_violation" });
        const events = harness.audit.recorded();
        expect(events).toHaveLength(1);
        const violation = events[0];
        expect(violation?.type).toBe("artifact.scope_violation");
        expect(violation?.payload.attemptedPath).toBe(harness.outOfScopePath);
        expect(violation?.payload.artifactRoot).toBe(harness.artifactRoot);
      } finally {
        harness.cleanup();
      }
    });

    it("does not falsely reject an in-scope nested path (subdirectory under the root)", async () => {
      const harness = build(makeDeps());
      try {
        const nested = join(harness.artifactRoot, "runs", "run-9", "result.md");
        mkdirSync(join(harness.artifactRoot, "runs", "run-9"), { recursive: true });
        writeFileSync(nested, "ok");
        await harness.store.create({
          artifactId: parseArtifactId("a4"),
          projectId: parseProjectId("proj"),
          taskId: parseTaskId("t1"),
          producerAgentId: "proj:s",
          type: "report",
        });
        const recorded = await harness.store.recordArtifact({
          artifactId: parseArtifactId("a4"),
          path: nested,
          size: 2,
          hash: "x",
        });
        expect(recorded.path).toBe(nested);
        expect(harness.audit.recorded()).toHaveLength(0);
      } finally {
        harness.cleanup();
      }
    });
  });
}

function makeDeps(): { clock: Clock; ids: IdGenerator; audit: AuditLogger } {
  return {
    audit: new RecordingAuditLogger(),
    ids: new DeterministicIdGenerator(),
    clock: new FakeClock(),
  };
}

export { isWithinArtifactScope };

/** Shared temp-dir scaffolding for a scope enforcement harness. Creates a real
 * on-disk artifact root (under tmpdir) so the scoped store can read/validate paths. */
export function makeScopeTemp(): {
  artifactRoot: string;
  inScopePath: string;
  outOfScopePath: string;
  dir: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "scope-"));
  const artifactRoot = join(dir, "artifacts");
  mkdirSync(artifactRoot, { recursive: true });
  const inScopePath = join(artifactRoot, "result.md");
  const outOfScopePath = join(dir, "escape.md");
  writeFileSync(inScopePath, "in");
  writeFileSync(outOfScopePath, "out");
  return {
    artifactRoot,
    inScopePath,
    outOfScopePath,
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
