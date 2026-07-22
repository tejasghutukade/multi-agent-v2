import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentId, ProjectId, WorkspaceId } from "@contracts/ids";
import {
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  orchestratorAgentId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type {
  AttachRequest,
  WorkspaceHandle,
  WorkspaceManager,
  WorkspaceRequest,
} from "@contracts/ports/workspace-manager";
import type { ProjectConfig } from "@contracts/ports/project-repository";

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
import { InMemorySpawnRequestRepository } from "../infrastructure/in-memory/in-memory-spawn-request-repository";
import { FakeGitBackend } from "../test-support/fake-git-backend";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { Broker } from "./broker";

/**
 * M3-7 fast-path: the M3 workspace-isolation acceptance criteria mirrored with
 * the fake git backend and no real child process. Deterministic and fast; the
 * real-git + real-child-process variant lives in m3-workspace-isolation-e2e.test.ts.
 */

const writerPersona: PersonaDefinition = {
  id: parsePersonaId("writer"),
  version: "1",
  name: "Writer",
  role: "specialist",
  description: "Writes code in an isolated worktree",
  writer: true,
  workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
};

const REPO_ROOT = "/repo/m3fp";
const BASE_BRANCH = "main";

/** Records every allocated handle so multi-writer assertions can inspect each tree. */
class RecordingWorkspaceManager implements WorkspaceManager {
  readonly allocated: WorkspaceHandle[] = [];
  lastRequest?: WorkspaceRequest;
  constructor(private readonly inner: WorkspaceManager) {}
  async allocate(input: WorkspaceRequest): Promise<WorkspaceHandle> {
    this.lastRequest = input;
    const handle = await this.inner.allocate(input);
    this.allocated.push(handle);
    return handle;
  }
  async update(id: WorkspaceId, patch: Parameters<WorkspaceManager["update"]>[1]) {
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
  client: Broker;
  spy: RecordingWorkspaceManager;
  inner: InMemoryWorkspaceManager;
  git: FakeGitBackend;
  baseCommit: string;
  projectId: ReturnType<typeof parseProjectId>;
  orchId: AgentId;
  instanceId: ReturnType<typeof parseInstanceId>;
  lease: OrchestratorLeaseService;
}

interface BuildOptions {
  maxWriterWorktrees?: number;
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
  const project: ProjectConfig = {
    projectId: parseProjectId("p"),
    repoRoot: REPO_ROOT,
    baseBranch: BASE_BRANCH,
  };
  const baseCommit = git.seedRepo(REPO_ROOT, { "seed.txt": "seed" });
  const inner = new InMemoryWorkspaceManager(
    ids,
    git,
    mkdtempSync(join(tmpdir(), "m3fp-")),
    options.maxWriterWorktrees ?? 4,
  );
  const spy = new RecordingWorkspaceManager(inner);
  const personas = new InMemoryPersonaStore();
  personas.seed(writerPersona);
  const spawnRequests = new InMemorySpawnRequestRepository();
  const lease = new OrchestratorLeaseService(new InMemoryLeaseRepository(), clock, ids, audit);
  const artifacts = new InMemoryArtifactStore(clock);
  const projects = new InMemoryProjectRepository([project]);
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
    allowWriterAgents: true,
    brokerSocketPath: "",
  });
  return {
    client,
    spy,
    inner,
    git,
    baseCommit,
    projectId: project.projectId,
    orchId: orchestratorAgentId(project.projectId),
    instanceId: parseInstanceId("inst-1"),
    lease,
  };
}

async function auth(b: Built) {
  const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
  return {
    projectId: b.projectId,
    holderAgentId: b.orchId,
    holderInstanceId: b.instanceId,
    fencingToken: held.fencingToken,
  };
}

describe("M3 — workspace isolation fast-path (fake git, no child process)", () => {
  it("gives two writers off the same base distinct, non-shared writable worktrees with recorded base commits (AC-1)", async () => {
    const b = build();
    const a = await b.client.requestSpawn(await auth(b), {
      projectId: b.projectId,
      persona: parsePersonaId("writer"),
      idempotencyKey: "sp-a",
    });
    const c = await b.client.requestSpawn(await auth(b), {
      projectId: b.projectId,
      persona: parsePersonaId("writer"),
      idempotencyKey: "sp-b",
    });
    const ha = await b.inner.collectChangeSet(a.workspaceId);
    const hc = await b.inner.collectChangeSet(c.workspaceId);
    expect(ha.workspaceId).not.toBe(hc.workspaceId);
    expect(ha.path).not.toBe(hc.path);
    expect(ha.agentId).not.toBe(hc.agentId);
    expect(b.git.isWorktree(ha.path)).toBe(true);
    expect(b.git.isWorktree(hc.path)).toBe(true);
    expect(ha.baseCommit).toBe(b.baseCommit);
    expect(hc.baseCommit).toBe(b.baseCommit);
  });

  it("collects the change-set between base commit and head after an agent edit (AC-2)", async () => {
    const b = build();
    const a = await b.client.requestSpawn(await auth(b), {
      projectId: b.projectId,
      persona: parsePersonaId("writer"),
      idempotencyKey: "sp-cs",
    });
    const h = await b.inner.collectChangeSet(a.workspaceId);
    b.git.stageFile(h.path, "edited.txt", "hello");
    const collected = await b.inner.collectChangeSet(a.workspaceId);
    expect(collected.baseCommit).toBe(b.baseCommit);
    expect(collected.changeSet?.added).toContain("edited.txt");
  });

  it("preserves the worktree by default on release and removes it when preserveWorkspace is false (AC-3)", async () => {
    const b = build();
    const a = await b.client.requestSpawn(await auth(b), {
      projectId: b.projectId,
      persona: parsePersonaId("writer"),
      idempotencyKey: "sp-preserve",
    });
    const ha = await b.inner.collectChangeSet(a.workspaceId);
    await b.client.requestRelease(await auth(b), { projectId: b.projectId, agentId: a.agentId });
    expect(b.git.isWorktree(ha.path)).toBe(true);

    const c = await b.client.requestSpawn(await auth(b), {
      projectId: b.projectId,
      persona: parsePersonaId("writer"),
      idempotencyKey: "sp-release",
    });
    const hc = await b.inner.collectChangeSet(c.workspaceId);
    await b.client.requestRelease(await auth(b), {
      projectId: b.projectId,
      agentId: c.agentId,
      preserveWorkspace: false,
    });
    expect(b.git.isWorktree(hc.path)).toBe(false);
  });

  it("rejects allocation beyond the writer concurrency cap (AC-4)", async () => {
    const b = build({ maxWriterWorktrees: 2 });
    await b.client.requestSpawn(await auth(b), {
      projectId: b.projectId,
      persona: parsePersonaId("writer"),
      idempotencyKey: "cap-a",
    });
    await b.client.requestSpawn(await auth(b), {
      projectId: b.projectId,
      persona: parsePersonaId("writer"),
      idempotencyKey: "cap-b",
    });
    await expect(
      b.client.requestSpawn(await auth(b), {
        projectId: b.projectId,
        persona: parsePersonaId("writer"),
        idempotencyKey: "cap-c",
      }),
    ).rejects.toThrow(/exceeded/i);
  });
});
