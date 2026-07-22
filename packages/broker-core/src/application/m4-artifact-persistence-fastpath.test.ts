import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentId, ProjectId, RunId } from "@contracts/ids";
import {
  parseAgentId,
  parseArtifactId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseTaskId,
  orchestratorAgentId,
} from "@contracts/ids";
import { sha256 } from "@contracts/hash";
import type { PersonaDefinition } from "@contracts/persona";
import type { WorkspaceManager } from "@contracts/ports/workspace-manager";
import type { ProjectRepository } from "@contracts/ports/project-repository";
import type { ArtifactStore } from "@contracts/ports/artifact-store";
import { ArtifactReuseDecider } from "@broker-core/application/artifact-reuse-decider";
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
 * M4-6 fast-path (blueprint §28/§29): the M4 partial-retention + re-run reuse
 * acceptance criteria mirrored with the fake git backend and a real artifact
 * directory, but NO real child process. Deterministic and fast. The real-fs +
 * real-child-process variant lives in m4-artifact-persistence-e2e.test.ts.
 */

const REPO_ROOT = "/repo/m4fp";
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
  lease: OrchestratorLeaseService;
  reuse: ArtifactReuseDecider;
  artifactRoot: string;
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

  // Real artifact directory on disk (M4-0 layout) so persistence is real-fs.
  const artifactRoot = join(mkdtempSync(join(tmpdir(), "m4fp-")), "artifacts");
  mkdirSync(artifactRoot, { recursive: true });

  const db = openSqlite(":memory:");
  const stores = createSqliteStores(db, {
    clock,
    ids,
    git,
    projectSeed: [{ projectId: parseProjectId("p"), repoRoot: REPO_ROOT, baseBranch: BASE_BRANCH }],
  });
  // Override artifactRoot to point at the real temp dir rather than REPO_ROOT.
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
    lease,
    reuse: new ArtifactReuseDecider(artifacts),
    artifactRoot,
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

describe("M4 — artifact persistence fast-path (fake git, real artifact dir)", () => {
  it("partial artifacts are retained (discoverable) and not deleted on forced release (AC-4)", async () => {
    const b = build();
    const taskId = parseTaskId("m4fp-partial");
    const runId: RunId = parseRunId("run-partial");
    const agentId = parseAgentId(`${b.projectId}:writer:partial`);
    await b.client.register({
      projectId: b.projectId,
      agentId,
      persona: parsePersonaId("writer"),
      role: "specialist",
      status: "working",
      activeTaskId: taskId,
      activeRunId: runId,
    });

    // A deliverable left on disk but the run did not complete.
    const path = join(b.artifactRoot, "draft.md");
    writeFileSync(path, "in progress");
    await b.artifacts.create({
      artifactId: parseArtifactId("m4fp-a1"),
      projectId: b.projectId,
      taskId,
      producerAgentId: agentId,
      type: "report",
    });
    await b.artifacts.recordArtifact({
      artifactId: parseArtifactId("m4fp-a1"),
      path,
      size: 11,
      hash: sha256("in progress"),
      runId,
    });

    // Forced release marks the run's artifacts partial but must NOT delete them.
    const receipt = await b.client.requestRelease(await auth(b, "i-partial"), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });
    expect(receipt.mode).toBe("forced");
    expect(existsSync(path)).toBe(true);

    // The partial artifact is still discoverable through the manifest.
    const manifest = await b.artifacts.getManifest({ taskId });
    expect(manifest).toHaveLength(1);
    expect(manifest[0]?.status).toBe("partial");

    rmSync(b.artifactRoot, { recursive: true, force: true });
  });

  it("a re-run reuses existing valid artifacts (AC-5)", async () => {
    const b = build();
    const taskId = parseTaskId("m4fp-reuse");
    const path = join(b.artifactRoot, "report.md");
    writeFileSync(path, "stable deliverable");
    await b.artifacts.create({
      artifactId: parseArtifactId("m4fp-a2"),
      projectId: b.projectId,
      taskId,
      producerAgentId: parseAgentId(`${b.projectId}:writer:reuse`),
      type: "report",
    });
    await b.artifacts.recordArtifact({
      artifactId: parseArtifactId("m4fp-a2"),
      path,
      size: readFileSync(path).length,
      hash: sha256("stable deliverable"),
    });

    // The decider treats the hash-bearing, on-disk artifact as reusable.
    expect(
      await b.reuse.canReuse(taskId, [{ artifactId: parseArtifactId("m4fp-a2"), type: "report" }]),
    ).toBe(true);
    const { reusable, missing } = await b.reuse.planReuse(taskId, [
      { artifactId: parseArtifactId("m4fp-a2"), type: "report" },
    ]);
    expect(missing).toHaveLength(0);
    expect(reusable).toHaveLength(1);
    expect(reusable[0]?.record.path).toBe(path);

    // A re-run that finds everything reusable skips regeneration.
    expect(await b.artifacts.hasArtifacts(taskId, ["report"])).toBe(true);

    rmSync(b.artifactRoot, { recursive: true, force: true });
  });
});
