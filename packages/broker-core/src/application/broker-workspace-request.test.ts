import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import type { AgentId, ProjectId, WorkspaceId } from "@contracts/ids";
import {
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseArtifactId,
  parseRunId,
  parseTaskId,
  parseWorkspaceId,
  orchestratorAgentId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type {
  AttachRequest,
  WorkspaceHandle,
  WorkspaceManager,
  WorkspacePatch,
  WorkspaceRequest,
} from "@contracts/ports/workspace-manager";
import type { ProjectConfig, ProjectRepository } from "@contracts/ports/project-repository";
import { WorkspacePolicyViolationError } from "@contracts/errors";

import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { createTestTaskManager } from "../test-support/test-task-manager";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository";
import { InMemoryLeaseRepository } from "../infrastructure/in-memory/in-memory-lease-repository";
import { InMemoryPersonaStore } from "../infrastructure/in-memory/in-memory-persona-store";
import { FakeSurfaceManager } from "../infrastructure/in-memory/fake-surface-manager";
import { FakePiRuntimeAdapter } from "../infrastructure/in-memory/fake-pi-runtime-adapter";
import { InMemoryMessageBroker } from "../infrastructure/in-memory/in-memory-message-broker";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { InMemoryProjectRepository } from "../infrastructure/in-memory/in-memory-project-repository";
import { InMemoryWorkspaceManager } from "../infrastructure/in-memory/in-memory-workspace-manager";
import { FakeGitBackend } from "../test-support/fake-git-backend";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { InMemorySpawnRequestRepository } from "../infrastructure/in-memory/in-memory-spawn-request-repository";
import { Broker } from "./broker";
import type { BrokerClient } from "@contracts/ports/broker-client";

class SpyWorkspaceManager implements WorkspaceManager {
  lastRequest?: WorkspaceRequest;
  lastHandle?: WorkspaceHandle;
  lastAttachId?: WorkspaceId;
  allocateCalls = 0;
  attachCalls = 0;
  constructor(private readonly inner: WorkspaceManager) {}
  async allocate(input: WorkspaceRequest): Promise<WorkspaceHandle> {
    this.allocateCalls += 1;
    this.lastRequest = input;
    const handle = await this.inner.allocate(input);
    this.lastHandle = handle;
    return handle;
  }
  async update(id: WorkspaceId, patch: WorkspacePatch): Promise<WorkspaceHandle> {
    return this.inner.update(id, patch);
  }
  async release(id: WorkspaceId): Promise<void> {
    return this.inner.release(id);
  }
  async collectChangeSet(id: WorkspaceId): Promise<WorkspaceHandle> {
    return this.inner.collectChangeSet(id);
  }
  async preserveWorkspace(id: WorkspaceId): Promise<WorkspaceHandle> {
    return this.inner.preserveWorkspace(id);
  }
  async releaseWorkspace(id: WorkspaceId): Promise<void> {
    return this.inner.releaseWorkspace(id);
  }
  async attach(input: AttachRequest): Promise<WorkspaceHandle> {
    this.attachCalls += 1;
    this.lastAttachId = input.workspaceId;
    return this.inner.attach(input);
  }
  list(projectId: ProjectId): Promise<WorkspaceHandle[]> {
    return this.inner.list(projectId);
  }
  reconcileMissingPaths(projectId: ProjectId): Promise<WorkspaceId[]> {
    return this.inner.reconcileMissingPaths(projectId);
  }
}

interface Built {
  client: BrokerClient;
  spy: SpyWorkspaceManager;
  git: FakeGitBackend;
  projectId: ReturnType<typeof parseProjectId>;
  orchId: AgentId;
  instanceId: ReturnType<typeof parseInstanceId>;
  lease: OrchestratorLeaseService;
  artifacts: InMemoryArtifactStore;
}

interface BuildOptions {
  project?: ProjectConfig;
  allowWriterAgents?: boolean;
  personas?: PersonaDefinition[];
}

function build(options: BuildOptions = {}): Built {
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
  const inner = new InMemoryWorkspaceManager(ids, git, mkdtempSync(join(tmpdir(), "wt-broker-")));
  const spy = new SpyWorkspaceManager(inner);
  const personas = new InMemoryPersonaStore();
  const seedPersonas =
    options.personas ??
    [
      {
        id: parsePersonaId("reviewer"),
        version: "1",
        name: "Reviewer",
        role: "specialist" as const,
        description: "Reviews changes",
        communication: {
          canSpawn: false,
          canMessageAgents: true,
          canMessageOrchestrator: false,
          canMessageHuman: false,
        },
      },
    ];
  for (const definition of seedPersonas) personas.seed(definition);
  const spawnRequests = new InMemorySpawnRequestRepository();
  const lease = new OrchestratorLeaseService(new InMemoryLeaseRepository(), clock, ids, audit);
  const artifacts = new InMemoryArtifactStore(clock);
  const projects: ProjectRepository = new InMemoryProjectRepository(
    options.project ? [options.project] : [],
  );
  const client = new Broker({
    registry,
    broker,
    messages,
    taskManager,
    runtime,
    surfaces,
    workspaces: spy,
    personas,
    spawnRequests,
    projects,
    audit,
    clock,
    ids,
    lease,
    artifacts,
    brokerSocketPath: "",
    ...(options.allowWriterAgents !== undefined
      ? { allowWriterAgents: options.allowWriterAgents }
      : {}),
  });
  const projectId = parseProjectId("p");
  return {
    client,
    spy,
    git,
    projectId,
    orchId: orchestratorAgentId(projectId),
    instanceId: parseInstanceId("inst-1"),
    lease,
    artifacts,
  };
}

describe("Broker requestSpawn workspace request (M3-3)", () => {
  it("supplies repoRoot + baseRef from the project repo config", async () => {
    const project: ProjectConfig = {
      projectId: parseProjectId("p"),
      repoRoot: "/repo/wb0004",
      baseBranch: "develop",
    };
    const { client, spy, projectId, orchId, instanceId, lease } = build({ project });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    const receipt = await client.requestSpawn(
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: instanceId,
        fencingToken: held.fencingToken,
      },
      { projectId, persona: parsePersonaId("reviewer"), idempotencyKey: "sp-a" },
    );
    expect(receipt.workspaceId).toBeDefined();
    expect(spy.lastRequest?.repoRoot).toBe("/repo/wb0004");
    expect(spy.lastRequest?.baseRef).toBe("develop");
  });

  it("passes undefined repoRoot/baseRef when no project is configured", async () => {
    const writerPersona: PersonaDefinition = {
      id: parsePersonaId("writer-p"),
      version: "1",
      name: "writer",
      role: "specialist",
      description: "writer",
      writer: true,
      workspacePolicy: { defaultMode: "shared-writer", requiresIsolatedWorktree: true },
    };
    const { client, spy, projectId, orchId, instanceId, lease } = build({
      personas: [writerPersona],
      allowWriterAgents: true,
    });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    await client.requestSpawn(
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: instanceId,
        fencingToken: held.fencingToken,
      },
      {
        projectId,
        persona: parsePersonaId("writer-p"),
        workspaceMode: "shared-writer",
        idempotencyKey: "sp-b",
      },
    );
    expect(spy.lastRequest?.repoRoot).toBeUndefined();
    expect(spy.lastRequest?.baseRef).toBeUndefined();
  });
});

describe("Broker requestSpawn attach to preserved workspace (WB-0045 / M6R-8)", () => {
  const attachWriterPersona: PersonaDefinition = {
    id: parsePersonaId("writer-p"),
    version: "1",
    name: "writer",
    role: "specialist",
    description: "writer",
    writer: true,
    workspacePolicy: { defaultMode: "shared-writer", requiresIsolatedWorktree: true },
  };

  async function preserveWriterWorkspace(opts: BuildOptions) {
    const { client, spy, git, projectId, orchId, instanceId, lease } = build({
      ...opts,
      allowWriterAgents: true,
      personas: opts.personas ?? [attachWriterPersona],
    });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    const spawn = await client.requestSpawn(
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: instanceId,
        fencingToken: held.fencingToken,
      },
      { projectId, persona: parsePersonaId("writer-p"), workspaceMode: "shared-writer", idempotencyKey: "seed" },
    );
    await client.requestRelease(
      { projectId, holderAgentId: orchId, holderInstanceId: instanceId, fencingToken: held.fencingToken },
      { projectId, agentId: spawn.agentId },
    );
    return { client, spy, git, projectId, orchId, instanceId, lease, workspaceId: spawn.workspaceId };
  }

  it("attaches to a preserved workspace instead of allocating (AC-1)", async () => {
    const { client, spy, projectId, orchId, instanceId, lease, workspaceId } = await preserveWriterWorkspace({
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0004", baseBranch: "develop" },
    });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    const spawn = await client.requestSpawn(
      { projectId, holderAgentId: orchId, holderInstanceId: instanceId, fencingToken: held.fencingToken },
      { projectId, persona: parsePersonaId("writer-p"), attachWorkspaceId: parseWorkspaceId(workspaceId), idempotencyKey: "sp-attach" },
    );
    expect(spy.allocateCalls).toBe(1); // only the seed spawn allocated
    expect(spy.attachCalls).toBe(1);
    expect(spawn.workspaceId).toBe(workspaceId);
    expect(spy.lastAttachId).toBe(workspaceId);
  });

  it("rejects attach + workspaceMode together (AC-3)", async () => {
    const { client, spy, projectId, orchId, instanceId, lease, workspaceId } = await preserveWriterWorkspace({
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0004", baseBranch: "develop" },
    });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    await expect(
      client.requestSpawn(
        { projectId, holderAgentId: orchId, holderInstanceId: instanceId, fencingToken: held.fencingToken },
        {
          projectId,
          persona: parsePersonaId("writer-p"),
          attachWorkspaceId: parseWorkspaceId(workspaceId),
          workspaceMode: "shared-writer",
          idempotencyKey: "sp-both",
        },
      ),
    ).rejects.toThrow(/mutually exclusive/);
    expect(spy.attachCalls).toBe(0);
  });

  it("rejects attach to an unknown workspace (AC-3)", async () => {
    const { client, projectId, orchId, instanceId, lease } = await preserveWriterWorkspace({
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0004", baseBranch: "develop" },
    });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    await expect(
      client.requestSpawn(
        { projectId, holderAgentId: orchId, holderInstanceId: instanceId, fencingToken: held.fencingToken },
        { projectId, persona: parsePersonaId("writer-p"), attachWorkspaceId: parseWorkspaceId("ws-ghost"), idempotencyKey: "sp-ghost" },
      ),
    ).rejects.toThrow();
  });
});

describe("Broker requestSpawn artifact directory (M4-0)", () => {
  const writerPersona: PersonaDefinition = {
    id: parsePersonaId("writer-p"),
    version: "1",
    name: "writer",
    role: "specialist",
    description: "writer",
    writer: true,
    workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
  };
  const readerPersona: PersonaDefinition = {
    id: parsePersonaId("reader-p"),
    version: "1",
    name: "reader",
    role: "specialist",
    description: "reader",
    workspacePolicy: { defaultMode: "shared-readonly" },
  };
  const artifactRootFor = (repoRoot: string, projectId: string) =>
    join(repoRoot, ".multi-agent", `project-${projectId}`, "artifacts");

  it("sets artifactDir on the writer workspace handle (AC-2)", async () => {
    const { client, spy, git, projectId, orchId, instanceId, lease } = build({
      allowWriterAgents: true,
      personas: [writerPersona],
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0009", baseBranch: "main" },
    });
    git.seedRepo("/repo/wb0009", { "README.md": "# repo" });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    await client.requestSpawn(
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: instanceId,
        fencingToken: held.fencingToken,
      },
      { projectId, persona: parsePersonaId("writer-p"), idempotencyKey: "sp-art-w" },
    );
    expect(spy.lastHandle?.artifactDir).toBe(artifactRootFor("/repo/wb0009", "p"));
    expect(spy.lastHandle?.path).toContain(".worktrees");
  });

  it("gives read-only agents a non-writable location (no artifact dir) (AC-3)", async () => {
    const { client, spy, projectId, orchId, instanceId, lease } = build({
      personas: [readerPersona],
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0009", baseBranch: "main" },
    });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    await client.requestSpawn(
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: instanceId,
        fencingToken: held.fencingToken,
      },
      { projectId, persona: parsePersonaId("reader-p"), idempotencyKey: "sp-art-r" },
    );
    expect(spy.lastHandle?.artifactDir).toBeUndefined();
    expect(spy.lastHandle?.path).toBe("/repo/wb0009");
  });
});

describe("Broker requestSpawn persona policy enforcement (M3-5)", () => {
  const writerPersona: PersonaDefinition = {
    id: parsePersonaId("writer-p"),
    version: "1",
    name: "writer",
    role: "specialist",
    description: "writer",
    writer: true,
    workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
  };
  const readerPersona: PersonaDefinition = {
    id: parsePersonaId("reader-p"),
    version: "1",
    name: "reader",
    role: "specialist",
    description: "reader",
    workspacePolicy: { defaultMode: "shared-readonly" },
  };

  it("allocates a writable git-worktree for a writer persona (AC-1)", async () => {
    const { client, spy, git, projectId, orchId, instanceId, lease } = build({
      allowWriterAgents: true,
      personas: [writerPersona],
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0006", baseBranch: "main" },
    });
    git.seedRepo("/repo/wb0006", { "README.md": "# repo" });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    await client.requestSpawn(
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: instanceId,
        fencingToken: held.fencingToken,
      },
      { projectId, persona: parsePersonaId("writer-p"), idempotencyKey: "sp-w" },
    );
    expect(spy.lastRequest?.mode).toBe("git-worktree");
  });

  it("allocates a non-writable shared-readonly for a read-only persona (AC-2)", async () => {
    const { client, spy, projectId, orchId, instanceId, lease } = build({
      personas: [readerPersona],
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0006", baseBranch: "main" },
    });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    await client.requestSpawn(
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: instanceId,
        fencingToken: held.fencingToken,
      },
      { projectId, persona: parsePersonaId("reader-p"), idempotencyKey: "sp-r" },
    );
    expect(spy.lastRequest?.mode).toBe("shared-readonly");
  });

  it("rejects shared-writer explicitly requested for a read-only persona", async () => {
    const { client, spy, projectId, orchId, instanceId, lease } = build({
      personas: [readerPersona],
    });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    await expect(
      client.requestSpawn(
        {
          projectId,
          holderAgentId: orchId,
          holderInstanceId: instanceId,
          fencingToken: held.fencingToken,
        },
        {
          projectId,
          persona: parsePersonaId("reader-p"),
          workspaceMode: "shared-writer",
          idempotencyKey: "sp-rw",
        },
      ),
    ).rejects.toThrowError(WorkspacePolicyViolationError);
    expect(spy.lastRequest).toBeUndefined();
  });

  it("allows explicit git-worktree for a read-only persona (orch isolation)", async () => {
    const { client, spy, git, projectId, orchId, instanceId, lease } = build({
      personas: [readerPersona],
      project: { projectId: parseProjectId("p"), repoRoot: "/repo/wb0006", baseBranch: "main" },
    });
    git.seedRepo("/repo/wb0006", { "README.md": "# repo" });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    await client.requestSpawn(
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: instanceId,
        fencingToken: held.fencingToken,
      },
      {
        projectId,
        persona: parsePersonaId("reader-p"),
        workspaceMode: "git-worktree",
        idempotencyKey: "sp-iso",
      },
    );
    expect(spy.lastRequest?.mode).toBe("git-worktree");
  });
});

describe("Broker requestRelease workspace preserve/release (M3-6)", () => {
  function releaseAuth(
    projectId: ReturnType<typeof parseProjectId>,
    orchId: AgentId,
    instanceId: ReturnType<typeof parseInstanceId>,
    fencingToken: number,
  ) {
    return {
      projectId,
      holderAgentId: orchId,
      holderInstanceId: instanceId,
      fencingToken,
    };
  }

  it("preserves the worktree by default on agent release", async () => {
    const project = {
      projectId: parseProjectId("p"),
      repoRoot: "/repo/wb0007",
      baseBranch: "main",
    };
    const { client, spy, git, projectId, orchId, instanceId, lease } = build({ project });
    git.seedRepo("/repo/wb0007", { "README.md": "x" });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    const auth = releaseAuth(projectId, orchId, instanceId, held.fencingToken);
    const spawn = await client.requestSpawn(auth, {
      projectId,
      persona: parsePersonaId("reviewer"),
      workspaceMode: "git-worktree",
      idempotencyKey: "sp-rel-preserve",
    });
    const path = spy.lastHandle!.path;
    expect(git.isWorktree(path)).toBe(true);
    await client.requestRelease(auth, { projectId, agentId: spawn.agentId });
    expect(git.isWorktree(path)).toBe(true);
  });

  it("removes the worktree when preserveWorkspace is false", async () => {
    const project = {
      projectId: parseProjectId("p"),
      repoRoot: "/repo/wb0007",
      baseBranch: "main",
    };
    const { client, spy, git, projectId, orchId, instanceId, lease } = build({ project });
    git.seedRepo("/repo/wb0007", { "README.md": "x" });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    const auth = releaseAuth(projectId, orchId, instanceId, held.fencingToken);
    const spawn = await client.requestSpawn(auth, {
      projectId,
      persona: parsePersonaId("reviewer"),
      workspaceMode: "git-worktree",
      idempotencyKey: "sp-rel-release",
    });
    const path = spy.lastHandle!.path;
    expect(git.isWorktree(path)).toBe(true);
    await client.requestRelease(auth, {
      projectId,
      agentId: spawn.agentId,
      preserveWorkspace: false,
    });
    expect(git.isWorktree(path)).toBe(false);
  });

  it("marks a released run's artifacts 'partial' so they stay discoverable (M4-4)", async () => {
    const project = {
      projectId: parseProjectId("p"),
      repoRoot: "/repo/wb0014",
      baseBranch: "main",
    };
    const { client, git, projectId, orchId, instanceId, lease, artifacts } = build({ project });
    git.seedRepo("/repo/wb0014", { "README.md": "x" });
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    const auth = releaseAuth(projectId, orchId, instanceId, held.fencingToken);
    const runId = parseRunId("run-1");
    const reportPath = join(tmpdir(), `wb0014-report-${process.pid}-${Date.now()}`);
    writeFileSync(reportPath, "data");
    const spawn = await client.requestSpawn(auth, {
      projectId,
      persona: parsePersonaId("reviewer"),
      taskId: parseTaskId("t1"),
      activeRunId: runId,
      workspaceMode: "git-worktree",
      idempotencyKey: "sp-rel-partial",
    });
    await artifacts.create({
      artifactId: parseArtifactId("a1"),
      projectId,
      taskId: parseTaskId("t1"),
      producerAgentId: spawn.agentId,
      type: "report",
    });
    await artifacts.recordArtifact({
      artifactId: parseArtifactId("a1"),
      path: reportPath,
      size: 4,
      hash: "x",
      runId,
    });
    await client.requestRelease(auth, { projectId, agentId: spawn.agentId });
    const manifest = await artifacts.getManifest({ runId });
    expect(manifest).toHaveLength(1);
    expect(manifest[0]?.status).toBe("partial");
    rmSync(reportPath, { force: true });
  });
});
