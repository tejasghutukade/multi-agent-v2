import { describe, it, expect } from "vitest";
import { InMemoryAgentRegistry } from "./in-memory-agent-registry";
import { InMemoryTaskRepository } from "./in-memory-task-repository";
import { InMemoryMessageRepository } from "./in-memory-message-repository";
import { InMemoryLeaseRepository } from "./in-memory-lease-repository";
import { InMemoryPersonaStore } from "./in-memory-persona-store";
import { InMemoryArtifactStore } from "./in-memory-artifact-store";
import { InMemoryWorkspaceManager } from "./in-memory-workspace-manager";
import { FakeSurfaceManager } from "./fake-surface-manager";
import { FakePiRuntimeAdapter } from "./fake-pi-runtime-adapter";
import { InMemoryMessageBroker } from "./in-memory-message-broker";
import { FakeClock } from "./fake-clock";
import { DeterministicIdGenerator } from "./deterministic-id-generator";
import { RecordingAuditLogger } from "./recording-audit-logger";

import {
  describeAgentRegistryContract,
  describeTaskRepositoryContract,
  describeMessageRepositoryContract,
  describeLeaseRepositoryContract,
} from "../../test-support/repository-contracts";
import {
  describeMessageBrokerContract,
  describePersonaStoreContract,
  describeArtifactStoreContract,
  describeWorkspaceManagerContract,
  describeWorkspaceGitAllocation,
  describeWorkspaceChangeSet,
  describeSurfaceManagerContract,
  describePiRuntimeAdapterContract,
} from "../../test-support/infrastructure-contracts";
import { describeWriterExclusivity } from "../../test-support/workspace-exclusivity-contracts";
import { parsePersonaId, parseAgentId, parseTaskId } from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { FakeGitBackend } from "../../test-support/fake-git-backend";
import { GitCliBackend } from "../git/git-cli-backend";

describeAgentRegistryContract(() => new InMemoryAgentRegistry(new FakeClock()));
describeTaskRepositoryContract(() => new InMemoryTaskRepository());
describeMessageRepositoryContract(() => new InMemoryMessageRepository());
describeLeaseRepositoryContract(() => new InMemoryLeaseRepository());

describeMessageBrokerContract(() => {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const messageRepo = new InMemoryMessageRepository();
  const broker = new InMemoryMessageBroker(messageRepo, registry, clock, ids, audit);
  return { broker, registry };
});

describePersonaStoreContract(() => {
  const store = new InMemoryPersonaStore();
  const reviewer: PersonaDefinition = {
    id: parsePersonaId("reviewer"),
    version: "1.0.0",
    name: "Reviewer",
    role: "specialist",
    description: "Reviews changes.",
    communication: {
      canSpawn: false,
      canMessageAgents: true,
      canMessageOrchestrator: false,
      canMessageHuman: false,
    },
  };
  store.seed(reviewer);
  return store;
});

describeArtifactStoreContract(() => new InMemoryArtifactStore(new FakeClock()));
const imBaseDir = mkdtempSync(join(tmpdir(), "wt-im-"));
const imFakeRepo = mkdtempSync(join(tmpdir(), "repo-fake-im-"));
const imGit = new FakeGitBackend();
imGit.seedRepo(imFakeRepo, { "README.md": "x" });
describeWorkspaceManagerContract(
  () => new InMemoryWorkspaceManager(new DeterministicIdGenerator(), new FakeGitBackend()),
);
describeWorkspaceGitAllocation(
  () => new InMemoryWorkspaceManager(new DeterministicIdGenerator(), imGit, imBaseDir),
  imGit,
  { repoRoot: imFakeRepo, baseRef: "main" },
);
describeWriterExclusivity(
  (max) => new InMemoryWorkspaceManager(new DeterministicIdGenerator(), imGit, imBaseDir, max),
  { repoRoot: imFakeRepo, baseRef: "main" },
);

describeWorkspaceChangeSet(
  () => new InMemoryWorkspaceManager(new DeterministicIdGenerator(), imGit, imBaseDir),
  { repoRoot: imFakeRepo, baseRef: "main" },
  (p) => {
    imGit.stageFile(p, "added.txt", "a");
    imGit.commitWorktree(p);
  },
  (p) => imGit.isWorktree(p),
);

const imCsBaseDir = mkdtempSync(join(tmpdir(), "wt-cs-im-"));
const imCsRepo = mkdtempSync(join(tmpdir(), "repo-cs-im-"));
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: imCsRepo });
execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: imCsRepo });
execFileSync("git", ["config", "user.name", "T"], { cwd: imCsRepo });
writeFileSync(join(imCsRepo, "seed.txt"), "seed");
execFileSync("git", ["add", "-A"], { cwd: imCsRepo });
execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: imCsRepo });
describeWorkspaceChangeSet(
  () =>
    new InMemoryWorkspaceManager(new DeterministicIdGenerator(), new GitCliBackend(), imCsBaseDir),
  { repoRoot: imCsRepo, baseRef: "main" },
  (p) => {
    writeFileSync(join(p, "added.txt"), "a");
    execFileSync("git", ["add", "added.txt"], { cwd: p });
    execFileSync("git", ["commit", "-q", "-m", "add"], { cwd: p });
  },
  (p) => existsSync(p),
);

describe("InMemoryWorkspaceManager real git worktree", () => {
  it("creates a real worktree on disk and records its base commit", async () => {
    const repo = mkdtempSync(join(tmpdir(), "repo-im-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repo });
    writeFileSync(join(repo, "seed.txt"), "seed");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: repo });
    const baseCommit = execFileSync("git", ["rev-parse", "main"], { cwd: repo }).toString().trim();
    const baseDir = mkdtempSync(join(tmpdir(), "wt-im-"));
    const manager = new InMemoryWorkspaceManager(
      new DeterministicIdGenerator(),
      new GitCliBackend(),
      baseDir,
    );
    const handle = await manager.allocate({
      projectId: "p",
      agentId: parseAgentId("p:s"),
      taskId: parseTaskId("t1"),
      mode: "git-worktree",
      repoRoot: repo,
      baseRef: "main",
    });
    expect(handle.baseCommit).toBe(baseCommit);
    expect(handle.path).toContain(join(repo, ".worktrees"));
    expect(existsSync(handle.path)).toBe(true);
    await new GitCliBackend().removeWorktree(handle.path);
    rmSync(repo, { recursive: true, force: true });
  });
});
describeSurfaceManagerContract(() => new FakeSurfaceManager(new DeterministicIdGenerator()));
describePiRuntimeAdapterContract(() => new FakePiRuntimeAdapter(new DeterministicIdGenerator()));
