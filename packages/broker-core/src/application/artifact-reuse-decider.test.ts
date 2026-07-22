import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";

import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { ArtifactReuseDecider } from "./artifact-reuse-decider";
import { sha256 } from "@contracts/hash";
import { parseArtifactId, parseProjectId, parseTaskId } from "@contracts/ids";

describe("ArtifactReuseDecider", () => {
  it("reuses existing valid artifacts instead of regenerating them (AC-1)", async () => {
    const store = new InMemoryArtifactStore(new FakeClock());
    const tmp = mkdtempSync(join(tmpdir(), "wb0011-reuse-"));
    const report = join(tmp, "report.md");
    writeFileSync(report, "stable");
    await store.create({
      artifactId: parseArtifactId("a1"),
      projectId: parseProjectId("p"),
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s:1",
      type: "report",
    });
    await store.recordArtifact({
      artifactId: parseArtifactId("a1"),
      path: report,
      size: 6,
      hash: sha256("stable"),
    });

    const decider = new ArtifactReuseDecider(store);
    const { reusable, missing } = await decider.planReuse(parseTaskId("t1"), [
      { artifactId: parseArtifactId("a1"), type: "report" },
    ]);

    expect(missing).toHaveLength(0);
    expect(reusable).toHaveLength(1);
    expect(reusable[0]?.record.path).toBe(report);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("regenerates when an artifact is missing or its file is gone (AC-2)", async () => {
    const store = new InMemoryArtifactStore(new FakeClock());
    const tmp = mkdtempSync(join(tmpdir(), "wb0011-missing-"));
    const report = join(tmp, "report.md");
    writeFileSync(report, "stable");
    await store.create({
      artifactId: parseArtifactId("a1"),
      projectId: parseProjectId("p"),
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s:1",
      type: "report",
    });
    await store.recordArtifact({
      artifactId: parseArtifactId("a1"),
      path: report,
      size: 6,
      hash: sha256("stable"),
    });
    // Plan artifact was never produced.
    await store.create({
      artifactId: parseArtifactId("a2"),
      projectId: parseProjectId("p"),
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s:1",
      type: "plan",
    });
    // Destroy the report file so it is no longer reusable.
    rmSync(report);

    const decider = new ArtifactReuseDecider(store);
    const { reusable, missing } = await decider.planReuse(parseTaskId("t1"), [
      { artifactId: parseArtifactId("a1"), type: "report" },
      { artifactId: parseArtifactId("a2"), type: "plan" },
    ]);

    // Neither is reusable: report file is gone, plan was never produced.
    expect(reusable).toHaveLength(0);
    expect(missing.map((m) => m.type).sort()).toEqual(["plan", "report"]);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("regenerates when the recorded hash is absent (invalid manifest entry)", async () => {
    const store = new InMemoryArtifactStore(new FakeClock());
    const tmp = mkdtempSync(join(tmpdir(), "wb0011-nohash-"));
    mkdirSync(join(tmp, "sub"), { recursive: true });
    const report = join(tmp, "sub", "report.md");
    writeFileSync(report, "stable");
    // Created but never recordArtifact'd -> no hash -> not reusable.
    await store.create({
      artifactId: parseArtifactId("a1"),
      projectId: parseProjectId("p"),
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s:1",
      type: "report",
    });

    const decider = new ArtifactReuseDecider(store);
    expect(await decider.canReuse(parseTaskId("t1"), [{ artifactId: parseArtifactId("a1"), type: "report" }])).toBe(false);
    const { reusable, missing } = await decider.planReuse(parseTaskId("t1"), [
      { artifactId: parseArtifactId("a1"), type: "report" },
    ]);
    expect(reusable).toHaveLength(0);
    expect(missing).toHaveLength(1);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("is deterministic across repeated runs for the same task/inputs (AC-3)", async () => {
    const store = new InMemoryArtifactStore(new FakeClock());
    const tmp = mkdtempSync(join(tmpdir(), "wb0011-det-"));
    const report = join(tmp, "report.md");
    writeFileSync(report, "stable");
    await store.create({
      artifactId: parseArtifactId("a1"),
      projectId: parseProjectId("p"),
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s:1",
      type: "report",
    });
    await store.recordArtifact({
      artifactId: parseArtifactId("a1"),
      path: report,
      size: 6,
      hash: sha256("stable"),
    });
    const expected = [{ artifactId: parseArtifactId("a1"), type: "report" as const }];
    const decider = new ArtifactReuseDecider(store);

    const first = await decider.planReuse(parseTaskId("t1"), expected);
    const second = await decider.planReuse(parseTaskId("t1"), expected);
    expect(first).toEqual(second);
    rmSync(tmp, { recursive: true, force: true });
  });
});
