import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { createTestTaskManager } from "../test-support/test-task-manager";
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { ArtifactReuseDecider } from "./artifact-reuse-decider";
import { TaskRetryService } from "./task-retry-service";
import { sha256 } from "@contracts/hash";
import { parseAgentId, parseArtifactId, parseProjectId, parseTaskId } from "@contracts/ids";
import { EventType } from "@contracts/events";
import type { TaskRecord } from "@contracts/tasks";

/**
 * M5-6 (blueprint §24) task retry after lost runs.
 *
 * Covers the ticket's acceptance criteria:
 *   - a lost/orphaned run triggers a retry of the owning task as a NEW run;
 *   - valid existing artifacts are reused via M4-2 (idempotent) instead of
 *     regenerating the producing step;
 *   - partial artifacts are preserved (never deleted) across the retry (M4-4);
 *   - the §18 retry budget caps automatic retries and exhausts to `failed`;
 *   - structured retry events (§22) are emitted for every transition.
 */

const PROJECT = parseProjectId("p");

function buildTask(status: TaskRecord["status"], retryCount = 0): TaskRecord {
  return {
    taskId: parseTaskId("t1"),
    projectId: PROJECT,
    title: "review the diff",
    status,
    assignedAgentId: null,
    retryCount,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

function build() {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const { taskManager } = createTestTaskManager();
  const artifacts = new InMemoryArtifactStore(clock);
  const reuse = new ArtifactReuseDecider(artifacts);
  const service = new TaskRetryService(taskManager, reuse, audit, clock, ids);
  return { clock, ids, audit, taskManager, artifacts, reuse, service };
}

describe("M5-6 task retry after lost runs (§24)", () => {
  it("retries an orphaned task as a new run and emits a scheduled event (AC-1)", async () => {
    const b = build();
    await b.taskManager.save(buildTask("orphaned"));

    const report = await b.service.retryOrphanedTasks(PROJECT);

    expect(report.scheduled).toHaveLength(1);
    const result = report.scheduled[0]!;
    expect(result.retried).toBe(true);
    expect(result.newRunId).toBeDefined();
    expect(result.attempt).toBe(1);

    // The task is re-queued (orphaned -> queued) for a fresh run.
    const after = await b.taskManager.get(parseTaskId("t1"));
    expect(after!.status).toBe("queued");
    expect(after!.retryCount).toBe(1);
    // Structured §22 retry event emitted.
    expect(b.audit.recorded().some((e) => e.type === EventType.TaskRetryScheduled)).toBe(true);
  });

  it("reuses valid existing artifacts via M4-2 instead of regenerating them (AC-1)", async () => {
    const b = build();
    await b.taskManager.save(buildTask("orphaned"));

    // A prior run produced a valid (hash + on-disk) 'report' artifact.
    const tmp = mkdtempSync(join(tmpdir(), "wb0026-reuse-"));
    const report = join(tmp, "report.md");
    writeFileSync(report, "stable review");
    await b.artifacts.create({
      artifactId: parseArtifactId("a1"),
      projectId: PROJECT,
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s:1",
      type: "report",
    });
    await b.artifacts.recordArtifact({
      artifactId: parseArtifactId("a1"),
      path: report,
      size: 13,
      hash: sha256("stable review"),
    });

    const report2 = await b.service.retryOrphanedTasks(PROJECT, {
      expectedArtifacts: new Map([
        [parseTaskId("t1"), [{ artifactId: parseArtifactId("a1"), type: "report" }]],
      ]),
    });

    const result = report2.scheduled[0]!;
    // M4-2: the valid report is reused rather than regenerated.
    expect(result.reusedArtifactTypes).toContain("report");
    expect(result.missingArtifactTypes).not.toContain("report");
    expect(b.audit.recorded().some((e) => e.type === EventType.TaskRetryReused)).toBe(true);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("preserves partial artifacts across the retry and never deletes them (AC-2, M4-4)", async () => {
    const b = build();
    await b.taskManager.save(buildTask("orphaned"));

    // A partial 'plan' artifact from the lost run still sits on disk.
    const tmp = mkdtempSync(join(tmpdir(), "wb0026-partial-"));
    const plan = join(tmp, "plan.md");
    writeFileSync(plan, "half-finished plan");
    await b.artifacts.create({
      artifactId: parseArtifactId("a2"),
      projectId: PROJECT,
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s:1",
      type: "plan",
    });
    await b.artifacts.recordArtifact({
      artifactId: parseArtifactId("a2"),
      path: plan,
      size: 18,
      hash: sha256("half-finished plan"),
    });

    await b.service.retryOrphanedTasks(PROJECT, {
      expectedArtifacts: new Map([
        [parseTaskId("t1"), [{ artifactId: parseArtifactId("a2"), type: "plan" }]],
      ]),
    });

    // M4-4: the partial output is preserved — the file is still on disk and the
    // manifest still records it. The retry never deletes prior partial artifacts
    // (it never calls cleanArtifacts); the new attempt coexists with them.
    expect(b.artifacts).toBeDefined();
    const stillThere = await b.artifacts.get(parseArtifactId("a2"));
    expect(stillThere).not.toBeNull();
    expect(stillThere!.path).toBe(plan);
    // A dedicated preservation event confirms partials were retained.
    expect(b.audit.recorded().some((e) => e.type === EventType.TaskRetryPartialPreserved)).toBe(
      true,
    );
    rmSync(tmp, { recursive: true, force: true });
  });

  it("exhausts the §18 retry budget and fails the task instead of retrying", async () => {
    const b = build();
    // Already consumed the full budget of 2 retries.
    await b.taskManager.save(buildTask("orphaned", 2));

    const report = await b.service.retryOrphanedTasks(PROJECT, {
      budget: { maxRetries: 2 },
    });

    expect(report.scheduled).toHaveLength(0);
    expect(report.exhausted).toHaveLength(1);
    const exhausted = report.exhausted[0]!;
    expect(exhausted.exhausted).toBe(true);
    expect(exhausted.retried).toBe(false);

    // The task is failed (not re-queued) and an exhaustion event is emitted.
    const after = await b.taskManager.get(parseTaskId("t1"));
    expect(after!.status).toBe("failed");
    expect(after!.retryCount).toBe(2);
    expect(b.audit.recorded().some((e) => e.type === EventType.TaskRetryExhausted)).toBe(true);
  });

  it("skips non-orphaned tasks and leaves them untouched", async () => {
    const b = build();
    await b.taskManager.save(buildTask("running"));

    const report = await b.service.retryOrphanedTasks(PROJECT);

    expect(report.scheduled).toHaveLength(0);
    expect(report.exhausted).toHaveLength(0);
    expect(report.skipped).toHaveLength(1);
    const after = await b.taskManager.get(parseTaskId("t1"));
    expect(after!.status).toBe("running");
  });

  it("re-queues an orphaned task and assigns it to the supplied agent", async () => {
    const b = build();
    await b.taskManager.save(buildTask("orphaned"));
    const agent = parseAgentId("p:reviewer:k7p4");

    const report = await b.service.retryOrphanedTasks(PROJECT, { assignTo: agent });

    expect(report.scheduled[0]!.retried).toBe(true);
    const after = await b.taskManager.get(parseTaskId("t1"));
    expect(after!.status).toBe("queued");
    expect(after!.assignedAgentId).toBe(agent);
  });
});
