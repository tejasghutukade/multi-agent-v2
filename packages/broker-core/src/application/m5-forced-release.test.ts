import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentId, ProjectId, RunId, SessionId, SurfaceId } from "@contracts/ids";
import {
  parseAgentId,
  parseArtifactId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  orchestratorAgentId,
} from "@contracts/ids";
import { sha256 } from "@contracts/hash";
import type { PersonaDefinition } from "@contracts/persona";
import type { WorkspaceManager } from "@contracts/ports/workspace-manager";
import type { ProjectRepository } from "@contracts/ports/project-repository";
import type { ArtifactStore } from "@contracts/ports/artifact-store";
import { InMemoryAgentRegistry } from "@broker-core/infrastructure/in-memory/in-memory-agent-registry";
import { InMemoryMessageRepository } from "@broker-core/infrastructure/in-memory/in-memory-message-repository";
import { InMemoryLeaseRepository } from "@broker-core/infrastructure/in-memory/in-memory-lease-repository";
import { InMemoryPersonaStore } from "@broker-core/infrastructure/in-memory/in-memory-persona-store";
import { FakeSurfaceManager } from "@broker-core/infrastructure/in-memory/fake-surface-manager";
import { FakePiRuntimeAdapter } from "@broker-core/infrastructure/in-memory/fake-pi-runtime-adapter";
import { InMemoryMessageBroker } from "@broker-core/infrastructure/in-memory/in-memory-message-broker";
import { FakeClock } from "@broker-core/infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "@broker-core/infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "@broker-core/infrastructure/in-memory/recording-audit-logger";
import { InMemoryWorkspaceManager } from "@broker-core/infrastructure/in-memory/in-memory-workspace-manager";
import { InMemorySpawnRequestRepository } from "@broker-core/infrastructure/in-memory/in-memory-spawn-request-repository";
import { FakeGitBackend } from "@broker-core/test-support/fake-git-backend";
import { createTestTaskManager } from "@broker-core/test-support/test-task-manager";
import { OrchestratorLeaseService } from "@broker-core/application/orchestrator-lease-service";
import { Broker } from "@broker-core/application/broker";
import { createSqliteStores, openSqlite } from "@broker/persistence-sqlite";

/**
 * M5-2 (blueprint §25 "Forced release"): orchestrator forced-release request must
 * abort the active runtime (kill signal), close the cmux pane, preserve partial
 * artifacts and the dirty workspace per the M4-4 retention contract (never
 * auto-deleted), mark the run `aborted`/`lost`, and emit structured lifecycle
 * events. Verified with the fake git backend + real artifact dir (fast-path); the
 * real-git/real-cmux variant proving the same contract lives in
 * m5-forced-release-e2e.test.ts.
 */

const REPO_ROOT = "/repo/m5fr";
const BASE_BRANCH = "main";

const writerPersona: PersonaDefinition = {
  id: parsePersonaId("writer"),
  version: "1",
  name: "Writer",
  role: "specialist",
  description: "Writes artifacts into the per-project artifact dir",
  writer: true,
  workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
};

interface Built {
  client: Broker;
  artifacts: ArtifactStore;
  projects: ProjectRepository;
  projectId: ProjectId;
  orchId: AgentId;
  runtime: FakePiRuntimeAdapter;
  surfaces: FakeSurfaceManager;
  registry: InMemoryAgentRegistry;
  lease: OrchestratorLeaseService;
  audit: RecordingAuditLogger;
  artifactRoot: string;
  /** Path the "dirty" workspace writes to; survives forced release. */
  workspaceFile: string;
  workspaceRoot: string;
}

function build(): Built {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const { taskManager } = createTestTaskManager();
  const messages = new InMemoryMessageRepository();
  const broker = new InMemoryMessageBroker(messages, registry, clock, ids, audit);
  const runtime = new FakePiRuntimeAdapter(ids);
  const surfaces = new FakeSurfaceManager(ids);
  const git = new FakeGitBackend();
  const workspaces: WorkspaceManager = new InMemoryWorkspaceManager(ids, git);
  const personas = new InMemoryPersonaStore();
  personas.seed(writerPersona);
  const spawnRequests = new InMemorySpawnRequestRepository();

  const workspaceRoot = mkdtempSync(join(tmpdir(), "m5fr-ws-"));
  const artifactRoot = join(workspaceRoot, "artifacts");
  mkdirSync(artifactRoot, { recursive: true });

  const db = openSqlite(":memory:");
  const stores = createSqliteStores(db, {
    clock,
    ids,
    git,
    projectSeed: [{ projectId: parseProjectId("p"), repoRoot: REPO_ROOT, baseBranch: BASE_BRANCH }],
  });
  const projects: ProjectRepository = {
    register: (c) => stores.projects.register(c),
    get: (id) => stores.projects.get(id),
    artifactRoot: async () => artifactRoot,
  };

  const lease = new OrchestratorLeaseService(new InMemoryLeaseRepository(), clock, ids, audit);
  const artifacts = stores.artifacts;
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
    artifacts,
    audit,
    clock,
    ids,
    lease,
    allowWriterAgents: true,
    brokerSocketPath: "",
  });
  return {
    client,
    artifacts,
    projects,
    projectId: parseProjectId("p"),
    orchId: orchestratorAgentId(parseProjectId("p")),
    runtime,
    surfaces,
    registry,
    lease,
    audit,
    artifactRoot,
    workspaceFile: join(workspaceRoot, "dirty.md"),
    workspaceRoot,
  };
}

async function auth(b: Built, instanceId: string) {
  const held = await b.lease.acquireOrchestrator(
    b.projectId,
    b.orchId,
    parseInstanceId(instanceId),
  );
  return {
    projectId: b.projectId,
    holderAgentId: b.orchId,
    holderInstanceId: parseInstanceId(instanceId),
    fencingToken: held.fencingToken,
  };
}

async function setupWorkingAgent(
  b: Built,
  opts: { runId: RunId; sessionId: SessionId; surfaceId: SurfaceId; taskId: string },
): Promise<AgentId> {
  const agentId = parseAgentId(`${b.projectId}:writer:w1`);
  await b.client.register({
    projectId: b.projectId,
    agentId,
    persona: parsePersonaId("writer"),
    role: "specialist",
    status: "working",
    sessionId: opts.sessionId,
    surfaceId: opts.surfaceId,
    activeTaskId: parseTaskId(opts.taskId),
    activeRunId: opts.runId,
  });
  return agentId;
}

/** Record a partial deliverable on disk so M4-3 verification passes on release. */
async function recordPartialDeliverable(
  b: Built,
  opts: { taskId: string; runId: RunId; agentId: AgentId },
): Promise<string> {
  const partialPath = join(b.artifactRoot, `partial-${opts.taskId}.md`);
  writeFileSync(partialPath, "in progress partial work");
  await b.artifacts.create({
    artifactId: parseArtifactId(`art-${opts.taskId}`),
    projectId: b.projectId,
    taskId: parseTaskId(opts.taskId),
    producerAgentId: opts.agentId,
    type: "report",
  });
  await b.artifacts.recordArtifact({
    artifactId: parseArtifactId(`art-${opts.taskId}`),
    path: partialPath,
    size: 21,
    hash: sha256("in progress partial work"),
    runId: opts.runId,
  });
  return partialPath;
}

describe("M5-2 — forced release flow", () => {
  const built: Built[] = [];

  function make(): Built {
    const b = build();
    built.push(b);
    return b;
  }

  afterEach(() => {
    for (const b of built) {
      rmSync(b.workspaceRoot, { recursive: true, force: true });
    }
    built.length = 0;
  });

  it("aborts the runtime and closes the cmux pane on forced release (kill signal, no graceful shutdown)", async () => {
    const b = make();
    const sessionId = parseSessionId("sess-force");
    const surfaceId = parseSurfaceId("pane-force");
    const agentId = await setupWorkingAgent(b, {
      runId: parseRunId("run-force"),
      sessionId,
      surfaceId,
      taskId: "t-force",
    });
    // A working agent has partial output on disk (satisfies M4-3 verification).
    await recordPartialDeliverable(b, {
      taskId: "t-force",
      runId: parseRunId("run-force"),
      agentId,
    });

    const receipt = await b.client.requestRelease(await auth(b, "inst-force"), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });

    expect(receipt.mode).toBe("forced");
    // Forced release aborts (kill-signal) the runtime, it does NOT graceful-shutdown it.
    expect(b.runtime.wasAborted(sessionId)).toBe(true);
    expect(b.runtime.wasShutDown(sessionId)).toBe(false);
    // The cmux pane is closed.
    expect(await b.surfaces.exists(surfaceId)).toBe(false);
  });

  it("preserves partial artifacts and the dirty workspace; marks the run aborted (AC-1)", async () => {
    const b = make();
    const runId = parseRunId("run-keep");
    const sessionId = parseSessionId("sess-keep");
    const surfaceId = parseSurfaceId("pane-keep");
    const taskId = parseTaskId("t-keep");
    const agentId = await setupWorkingAgent(b, { runId, sessionId, surfaceId, taskId });

    // Partial output left on disk: an artifact file + a dirty workspace file.
    const partialPath = join(b.artifactRoot, "draft.md");
    writeFileSync(partialPath, "in progress partial work");
    writeFileSync(b.workspaceFile, "dirty unsaved edit");
    await b.artifacts.create({
      artifactId: parseArtifactId("art-keep"),
      projectId: b.projectId,
      taskId,
      producerAgentId: agentId,
      type: "report",
    });
    await b.artifacts.recordArtifact({
      artifactId: parseArtifactId("art-keep"),
      path: partialPath,
      size: 21,
      hash: sha256("in progress partial work"),
      runId,
    });
    await b.client.requestRelease(await auth(b, "inst-keep"), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });

    // Partial artifacts remain discoverable (never auto-deleted per M4-4).
    expect(existsSync(partialPath)).toBe(true);
    const manifest = await b.artifacts.getManifest({ taskId });
    expect(manifest).toHaveLength(1);
    expect(manifest[0]?.status).toBe("partial");

    // The dirty workspace is preserved (M4-4 retention; only explicit cleanArtifacts removes).
    expect(existsSync(b.workspaceFile)).toBe(true);

    // The run is marked `aborted` (terminal, non-success) and the agent terminated.
    const rec = await b.registry.get(agentId);
    expect(rec?.status).toBe("terminated");
    expect(rec?.runStatus).toBe("aborted");
  });

  it("marks the run `lost` (not `aborted`) when the runtime session is already gone", async () => {
    const b = make();
    const runId = parseRunId("run-lost");
    const lostAgent = parseAgentId(`${b.projectId}:writer:w-lost`);
    await b.client.register({
      projectId: b.projectId,
      agentId: lostAgent,
      persona: parsePersonaId("writer"),
      role: "specialist",
      status: "working",
      activeTaskId: parseTaskId("t-lost2"),
      activeRunId: runId,
      // sessionId + surfaceId intentionally omitted → runtime already gone.
    });
    // Partial deliverable so M4-3 verification passes on forced release.
    await recordPartialDeliverable(b, {
      taskId: "t-lost2",
      runId,
      agentId: lostAgent,
    });

    await b.client.requestRelease(await auth(b, "inst-lost"), {
      projectId: b.projectId,
      agentId: lostAgent,
      mode: "forced",
    });

    // With no live session, forced release marks the run `lost` (never aborted).
    const rec = await b.registry.get(lostAgent);
    expect(rec?.status).toBe("terminated");
    expect(rec?.runStatus).toBe("lost");
    // No abort was dispatched because there was no session to kill.
    expect(b.runtime.wasAborted(parseSessionId("sess-gone"))).toBe(false);
  });

  it("emits a dedicated `agent.force-released` lifecycle event with diagnostics (§28 instruction 8)", async () => {
    const b = make();
    const runId = parseRunId("run-evt");
    const sessionId = parseSessionId("sess-evt");
    const surfaceId = parseSurfaceId("pane-evt");
    const agentId = await setupWorkingAgent(b, { runId, sessionId, surfaceId, taskId: "t-evt" });
    // Partial deliverable so M4-3 verification passes on forced release.
    await recordPartialDeliverable(b, { taskId: "t-evt", runId, agentId });

    await b.client.requestRelease(await auth(b, "inst-evt"), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
      reason: "operator-abort",
    });

    const events = b.audit.recorded();
    const forceReleased = events.find((e) => e.type === "agent.force-released");
    expect(forceReleased).toBeDefined();
    expect(forceReleased?.agentId).toBe(agentId);
    const payload = forceReleased?.payload as Record<string, unknown> | undefined;
    expect(payload?.reason).toBe("operator-abort");
    expect(payload?.runOutcome).toBe("aborted");
    expect(payload?.diagnostics).toBeDefined();
    // The generic `agent.released` event must NOT be emitted for forced release.
    expect(events.some((e) => e.type === "agent.released")).toBe(false);
  });
});
