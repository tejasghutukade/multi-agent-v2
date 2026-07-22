import { describe, it, expect } from "vitest";

import type { ArtifactStore } from "@contracts/ports/artifact-store";
import { sha256 } from "@contracts/hash";
import {
  parseArtifactId,
  parseProjectId,
  parseRunId,
  parseTaskId,
} from "@contracts/ids";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

export function describeArtifactStoreContract(create: () => ArtifactStore): void {
  describe("ArtifactStore contract", () => {
    it("creates, gets, and lists artifacts by task", async () => {
      const store = create();
      const created = await store.create({
        artifactId: parseArtifactId("a1"),
        projectId: parseProjectId("proj"),
        taskId: parseTaskId("t1"),
        producerAgentId: "proj:s",
        type: "report",
      });
      expect(created.artifactId).toBe(parseArtifactId("a1"));
      expect((await store.get(parseArtifactId("a1")))?.status).toBe("open");
      expect(await store.listByTask(parseTaskId("t1"))).toHaveLength(1);
    });

    it("returns null for a missing artifact", async () => {
      const store = create();
      expect(await store.get(parseArtifactId("missing"))).toBeNull();
    });

    it("records path, size, and content hash, and returns them in the manifest", async () => {
      const store = create();
      const tmp = mkdtempSync(join(tmpdir(), "wb0010-artifact-"));
      const report = join(tmp, "report.md");
      const plan = join(tmp, "plan.md");
      writeFileSync(report, "data");
      writeFileSync(plan, "content");
      await store.create({
        artifactId: parseArtifactId("a1"),
        projectId: parseProjectId("proj"),
        taskId: parseTaskId("t1"),
        producerAgentId: "proj:s",
        type: "report",
      });
      await store.create({
        artifactId: parseArtifactId("a2"),
        projectId: parseProjectId("proj"),
        taskId: parseTaskId("t1"),
        producerAgentId: "proj:s",
        type: "plan",
      });
      const first = await store.recordArtifact({
        artifactId: parseArtifactId("a1"),
        path: report,
        size: 4,
        hash: sha256("data"),
        runId: parseRunId("run-1"),
      });
      expect(first.path).toBe(report);
      expect(first.size).toBe(4);
      expect(typeof first.hash).toBe("string");
      expect(first.runId).toBe(parseRunId("run-1"));
      const second = await store.recordArtifact({
        artifactId: parseArtifactId("a2"),
        path: plan,
        size: 7,
        hash: sha256("content"),
        runId: parseRunId("run-1"),
      });
      expect(second.path).toBe(plan);

      const byTask = await store.getManifest({ taskId: parseTaskId("t1") });
      expect(byTask).toHaveLength(2);
      const byRun = await store.getManifest({ runId: parseRunId("run-1") });
      expect(byRun).toHaveLength(2);
      rmSync(tmp, { recursive: true, force: true });
    });

    it("findExisting returns only hash-bearing artifacts; hasArtifacts checks expected types", async () => {
      const store = create();
      const tmp = mkdtempSync(join(tmpdir(), "wb0011-artifact-"));
      const report = join(tmp, "report.md");
      writeFileSync(report, "data");
      await store.create({
        artifactId: parseArtifactId("a1"),
        projectId: parseProjectId("proj"),
        taskId: parseTaskId("t1"),
        producerAgentId: "proj:s",
        type: "report",
      });
      // No hash yet: nothing is reusable, and hasArtifacts is false for any type.
      expect(await store.findExisting(parseTaskId("t1"))).toHaveLength(0);
      expect(await store.hasArtifacts(parseTaskId("t1"), ["report"])).toBe(false);
      await store.recordArtifact({
        artifactId: parseArtifactId("a1"),
        path: report,
        size: 4,
        hash: sha256("data"),
        runId: parseRunId("run-1"),
      });
      expect(await store.findExisting(parseTaskId("t1"))).toHaveLength(1);
      expect(await store.hasArtifacts(parseTaskId("t1"), ["report"])).toBe(true);
      // A type that was never produced is not satisfied.
      expect(await store.hasArtifacts(parseTaskId("t1"), ["report", "plan"])).toBe(false);
      rmSync(tmp, { recursive: true, force: true });
    });

    it("marks a run's artifacts 'partial' and retains them (never auto-deleted)", async () => {
      const store = create();
      const tmp = join(tmpdir(), `wb0014-partial-${process.pid}-${Date.now()}`);
      writeFileSync(tmp, "data");
      await store.create({
        artifactId: parseArtifactId("a1"),
        projectId: parseProjectId("proj"),
        taskId: parseTaskId("t1"),
        producerAgentId: "proj:s",
        type: "report",
      });
      await store.recordArtifact({
        artifactId: parseArtifactId("a1"),
        path: tmp,
        size: 4,
        hash: "x",
        runId: parseRunId("run-1"),
      });

      await store.markPartial({ runId: parseRunId("run-1") });

      const manifest = await store.getManifest({ runId: parseRunId("run-1") });
      expect(manifest).toHaveLength(1);
      expect(manifest[0]?.status).toBe("partial");
      // Partial artifacts are retained: still discoverable, never auto-deleted.
      expect(await store.get(parseArtifactId("a1"))).not.toBeNull();
      rmSync(tmp, { force: true });
    });

    it("removes artifacts only via explicit cleanArtifacts", async () => {
      const store = create();
      const tmp = join(tmpdir(), `wb0014-clean-${process.pid}-${Date.now()}`);
      writeFileSync(tmp, "data");
      await store.create({
        artifactId: parseArtifactId("a1"),
        projectId: parseProjectId("proj"),
        taskId: parseTaskId("t1"),
        producerAgentId: "proj:s",
        type: "report",
      });
      await store.recordArtifact({
        artifactId: parseArtifactId("a1"),
        path: tmp,
        size: 4,
        hash: "x",
        runId: parseRunId("run-1"),
      });
      await store.markPartial({ runId: parseRunId("run-1") });

      expect((await store.getManifest({ runId: parseRunId("run-1") }))).toHaveLength(1);
      await store.cleanArtifacts({ runId: parseRunId("run-1") });
      expect((await store.getManifest({ runId: parseRunId("run-1") }))).toHaveLength(0);
      expect(await store.get(parseArtifactId("a1"))).toBeNull();
      rmSync(tmp, { force: true });
    });
  });
}
