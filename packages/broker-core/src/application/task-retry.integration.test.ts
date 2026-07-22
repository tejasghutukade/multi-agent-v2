import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
import { createTestTaskManager } from "../test-support/test-task-manager";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository";
import { InMemoryMessageBroker } from "../infrastructure/in-memory/in-memory-message-broker";
import { FakePiRuntimeAdapter } from "../infrastructure/in-memory/fake-pi-runtime-adapter";
import { FakeSurfaceManager } from "../infrastructure/in-memory/fake-surface-manager";
import { FakeGitBackend } from "../test-support/fake-git-backend";
import { InMemoryWorkspaceManager } from "../infrastructure/in-memory/in-memory-workspace-manager";
import { InMemoryPersonaStore } from "../infrastructure/in-memory/in-memory-persona-store";
import { InMemorySpawnRequestRepository } from "../infrastructure/in-memory/in-memory-spawn-request-repository";
import { InMemoryProjectRepository } from "../infrastructure/in-memory/in-memory-project-repository";
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { InMemoryLeaseRepository } from "../infrastructure/in-memory/in-memory-lease-repository";
import { ScopedArtifactStore } from "@contracts/artifact-scope";
import { ArtifactReuseDecider } from "./artifact-reuse-decider";
import { TaskRetryService } from "./task-retry-service";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { Broker } from "./broker";
import { OrchestratorLeaseNotHeldError } from "@contracts/errors";
import {
  parseArtifactId,
  parseInstanceId,
  parseProjectId,
  parseTaskId,
  orchestratorAgentId,
  type InstanceId,
  type AgentId,
} from "@contracts/ids";
import { sha256 } from "@contracts/hash";
import { EventType } from "@contracts/events";

/**
 * M5-6 (blueprint §24) privileged broker command `retryOrphanedTasks`.
 *
 * Drives the broker command end-to-end (fencing-checked privileged command):
 * an `orphaned` task (the M5-4 lost-run outcome) is retried as a new run,
 * valid artifacts are reused via M4-2, partial outputs are preserved (M4-4),
 * and structured §22 events are emitted. A stale orchestrator's retry is
 * rejected (M5-7 fencing).
 */

const PROJECT = parseProjectId("p");

interface Built {
  clock: FakeClock;
  ids: DeterministicIdGenerator;
  audit: RecordingAuditLogger;
  taskManager: ReturnType<typeof createTestTaskManager>["taskManager"];
  artifacts: ScopedArtifactStore;
  lease: OrchestratorLeaseService;
  client: Broker;
  orchId: AgentId;
  instanceId: InstanceId;
}

async function build(): Promise<Built> {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const { taskManager } = createTestTaskManager();
  const messages = new InMemoryMessageRepository();
  const broker = new InMemoryMessageBroker(messages, registry, clock, ids, audit);
  const runtime = new FakePiRuntimeAdapter(ids);
  const surfaces = new FakeSurfaceManager(ids);
  const workspaces = new InMemoryWorkspaceManager(ids, new FakeGitBackend());
  const personas = new InMemoryPersonaStore();
  const spawnRequests = new InMemorySpawnRequestRepository();
  const projects = new InMemoryProjectRepository([]);
  const artifactStore = new ScopedArtifactStore(new InMemoryArtifactStore(clock), {
    resolver: projects,
    audit,
    clock,
    ids,
  });
  const leaseRepo = new InMemoryLeaseRepository();
  const lease = new OrchestratorLeaseService(leaseRepo, clock, ids, audit);
  const client = new Broker({
    registry,
    broker,
    messages,
    taskManager,
    runtime,
    surfaces,
    workspaces,
    personas,
    spawnRequests,
    projects,
    artifacts: artifactStore,
    audit,
    clock,
    ids,
    lease,
    brokerSocketPath: "",
    taskRetry: new TaskRetryService(
      taskManager,
      new ArtifactReuseDecider(artifactStore),
      audit,
      clock,
      ids,
    ),
  });

  const orchId = orchestratorAgentId(PROJECT);
  const instanceId = parseInstanceId("inst-1");
  await lease.acquireOrchestrator(PROJECT, orchId, instanceId);

  return { clock, ids, audit, taskManager, artifacts: artifactStore, lease, client, orchId, instanceId };
}

const authFor = (b: Built, token: number) => ({
  projectId: PROJECT,
  holderAgentId: b.orchId,
  holderInstanceId: b.instanceId,
  fencingToken: token,
});

describe("M5-6 broker retryOrphanedTasks command (§24)", () => {
  it("retries an orphaned task as a new run, reusing valid artifacts and preserving partials", async () => {
    const b = build();
    const resolved = await b;
    await resolved.taskManager.save({
      taskId: parseTaskId("t1"),
      projectId: PROJECT,
      title: "review the diff",
      status: "orphaned",
      assignedAgentId: null,
      retryCount: 0,
      createdAt: resolved.clock.now(),
      updatedAt: resolved.clock.now(),
    });

    // A valid prior 'report' artifact exists on disk (reusable via M4-2).
    const tmp = mkdtempSync(join(tmpdir(), "wb0026-cmd-"));
    const report = join(tmp, "report.md");
    writeFileSync(report, "prior review");
    await resolved.artifacts.create({
      artifactId: parseArtifactId("a1"),
      projectId: PROJECT,
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s:1",
      type: "report",
    });
    await resolved.artifacts.recordArtifact({
      artifactId: parseArtifactId("a1"),
      path: report,
      size: 12,
      hash: sha256("prior review"),
    });

    const lease = await resolved.lease.getCurrentLease(PROJECT);
    const report2 = await resolved.client.retryOrphanedTasks(
      authFor(resolved, lease!.fencingToken),
      {
        projectId: PROJECT,
        expectedArtifacts: [{ taskId: parseTaskId("t1"), types: ["report"] }],
      },
    );

    expect(report2.scheduled).toHaveLength(1);
    expect(report2.scheduled[0]!.newRunId).toBeDefined();
    expect(report2.scheduled[0]!.reusedArtifactTypes).toContain("report");

    // Task is re-queued for a fresh run.
    const after = await resolved.taskManager.get(parseTaskId("t1"));
    expect(after!.status).toBe("queued");
    expect(after!.retryCount).toBe(1);

    // Structured §22 retry events emitted.
    expect(resolved.audit.recorded().some((e) => e.type === EventType.TaskRetryScheduled)).toBe(
      true,
    );
    expect(resolved.audit.recorded().some((e) => e.type === EventType.TaskRetryReused)).toBe(true);
    expect(
      resolved.audit.recorded().some((e) => e.type === EventType.TaskRetryPartialPreserved),
    ).toBe(true);

    // The partial artifact was NOT deleted by the retry (M4-4).
    const stillThere = await resolved.artifacts.get(parseArtifactId("a1"));
    expect(stillThere).not.toBeNull();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("rejects a stale orchestrator's retry (M5-7 fencing)", async () => {
    const b = build();
    const resolved = await b;
    const lease = await resolved.lease.getCurrentLease(PROJECT);
    await expect(
      resolved.client.retryOrphanedTasks(authFor(resolved, lease!.fencingToken + 100), {
        projectId: PROJECT,
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseNotHeldError);
  });
});
