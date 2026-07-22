import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { rmSync, writeFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

import {
  parseAgentId,
  parseArtifactId,
  parsePersonaId,
  parseProjectId,
  parseTaskId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type { ProjectConfig } from "@contracts/ports/project-repository";
import {
  describeAgentRegistryContract,
  describeLeaseRepositoryContract,
  describeMessageRepositoryContract,
  describeProjectRepositoryContract,
  describeTaskRepositoryContract,
} from "@broker-core/test-support/repository-contracts";
import { describeWorkspaceManagerContract } from "@broker-core/test-support/infrastructure-contracts";
import { describeWorkspaceGitAllocation } from "@broker-core/test-support/infrastructure-contracts";
import { describeWriterExclusivity } from "@broker-core/test-support/workspace-exclusivity-contracts";
import { describeWorkspaceChangeSet } from "@broker-core/test-support/infrastructure-contracts";
import { FakeGitBackend } from "@broker-core/test-support/fake-git-backend";
import { GitCliBackend } from "@broker-core/infrastructure/git/git-cli-backend";
import { openSqlite } from "./sqlite-database";
import { SystemClock } from "./system-clock";
import { RandomIdGenerator } from "./random-id-generator";
import { SqliteAgentRegistry } from "./sqlite-agent-registry";
import { SqliteTaskRepository } from "./sqlite-task-repository";
import { SqliteMessageRepository } from "./sqlite-message-repository";
import { SqliteLeaseRepository } from "./sqlite-lease-repository";
import { SqlitePersonaStore } from "./sqlite-persona-store";
import { SqliteArtifactStore } from "./sqlite-artifact-store";
import { SqliteWorkspaceManager } from "./sqlite-workspace-manager";
import { SqliteProjectRepository } from "./sqlite-project-repository";

describeAgentRegistryContract(
  () => new SqliteAgentRegistry(openSqlite(":memory:"), new SystemClock()),
);
describeTaskRepositoryContract(() => new SqliteTaskRepository(openSqlite(":memory:")));
describeMessageRepositoryContract(() => new SqliteMessageRepository(openSqlite(":memory:")));
describeLeaseRepositoryContract(() => new SqliteLeaseRepository(openSqlite(":memory:")));
describeWorkspaceManagerContract(
  () =>
    new SqliteWorkspaceManager(
      openSqlite(":memory:"),
      new RandomIdGenerator(),
      new SystemClock(),
      new FakeGitBackend(),
      tmpdir(),
    ),
);

const sqliteBaseDir = mkdtempSync(join(tmpdir(), "wt-sql-"));
const sqliteFakeRepo = mkdtempSync(join(tmpdir(), "repo-fake-sql-"));
const sqliteGit = new FakeGitBackend();
sqliteGit.seedRepo(sqliteFakeRepo, { "README.md": "x" });
describeWorkspaceGitAllocation(
  () =>
    new SqliteWorkspaceManager(
      openSqlite(":memory:"),
      new RandomIdGenerator(),
      new SystemClock(),
      sqliteGit,
      sqliteBaseDir,
    ),
  sqliteGit,
  { repoRoot: sqliteFakeRepo, baseRef: "main" },
);
describeWriterExclusivity(
  (max) =>
    new SqliteWorkspaceManager(
      openSqlite(":memory:"),
      new RandomIdGenerator(),
      new SystemClock(),
      sqliteGit,
      sqliteBaseDir,
      max,
    ),
  { repoRoot: sqliteFakeRepo, baseRef: "main" },
);

describeWorkspaceChangeSet(
  () =>
    new SqliteWorkspaceManager(
      openSqlite(":memory:"),
      new RandomIdGenerator(),
      new SystemClock(),
      sqliteGit,
      sqliteBaseDir,
    ),
  { repoRoot: sqliteFakeRepo, baseRef: "main" },
  (p) => {
    sqliteGit.stageFile(p, "added.txt", "a");
    sqliteGit.commitWorktree(p);
  },
  (p) => sqliteGit.isWorktree(p),
);

const sqlCsBaseDir = mkdtempSync(join(tmpdir(), "wt-cs-sql-"));
const sqlCsRepo = mkdtempSync(join(tmpdir(), "repo-cs-sql-"));
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: sqlCsRepo });
execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: sqlCsRepo });
execFileSync("git", ["config", "user.name", "T"], { cwd: sqlCsRepo });
writeFileSync(join(sqlCsRepo, "seed.txt"), "seed");
execFileSync("git", ["add", "-A"], { cwd: sqlCsRepo });
execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: sqlCsRepo });
describeWorkspaceChangeSet(
  () =>
    new SqliteWorkspaceManager(
      openSqlite(":memory:"),
      new RandomIdGenerator(),
      new SystemClock(),
      new GitCliBackend(),
      sqlCsBaseDir,
    ),
  { repoRoot: sqlCsRepo, baseRef: "main" },
  (p) => {
    writeFileSync(join(p, "added.txt"), "a");
    execFileSync("git", ["add", "added.txt"], { cwd: p });
    execFileSync("git", ["commit", "-q", "-m", "add"], { cwd: p });
  },
  (p) => existsSync(p),
);

describe("SqliteWorkspaceManager real git worktree", () => {
  it("creates a real worktree on disk and records its base commit", async () => {
    const repo = mkdtempSync(join(tmpdir(), "repo-sql-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repo });
    writeFileSync(join(repo, "seed.txt"), "seed");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: repo });
    const baseCommit = execFileSync("git", ["rev-parse", "main"], { cwd: repo }).toString().trim();
    const baseDir = mkdtempSync(join(tmpdir(), "wt-sql-"));
    const git = new GitCliBackend();
    const manager = new SqliteWorkspaceManager(
      openSqlite(":memory:"),
      new RandomIdGenerator(),
      new SystemClock(),
      git,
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
    await git.removeWorktree(handle.path);
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("SqlitePersonaStore", () => {
  const seed: PersonaDefinition[] = [
    {
      id: parsePersonaId("reviewer"),
      version: "1",
      name: "Reviewer",
      role: "specialist",
      description: "Reviews changes",
      communication: {
        canSpawn: false,
        canMessageAgents: true,
        canMessageOrchestrator: false,
        canMessageHuman: false,
      },
    },
  ];

  it("seeds and returns personas", async () => {
    const store = new SqlitePersonaStore(openSqlite(":memory:"), seed);
    expect((await store.get(parsePersonaId("reviewer")))?.name).toBe("Reviewer");
    expect(await store.list()).toHaveLength(1);
  });

  it("upserts seed personas into a non-empty store", async () => {
    const db = openSqlite(":memory:");
    new SqlitePersonaStore(db, seed);
    const updated: PersonaDefinition = {
      ...seed[0]!,
      name: "Reviewer v2",
      writer: true,
      workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
    };
    const worker: PersonaDefinition = {
      id: parsePersonaId("worker"),
      version: "1",
      name: "Worker",
      role: "specialist",
      description: "Writes code",
      writer: true,
      workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
      communication: {
        canSpawn: false,
        canMessageAgents: true,
        canMessageOrchestrator: true,
        canMessageHuman: false,
      },
    };
    const store = new SqlitePersonaStore(db, [updated, worker]);
    expect((await store.get(parsePersonaId("reviewer")))?.name).toBe("Reviewer v2");
    expect((await store.get(parsePersonaId("reviewer")))?.writer).toBe(true);
    expect((await store.get(parsePersonaId("worker")))?.id).toBe(parsePersonaId("worker"));
    expect(await store.list()).toHaveLength(2);
  });

  it("returns null for an unknown persona", async () => {
    const store = new SqlitePersonaStore(openSqlite(":memory:"), []);
    expect(await store.get(parsePersonaId("missing"))).toBeNull();
  });
});
describe("SqliteArtifactStore", () => {
  it("creates and lists artifacts by task", async () => {
    const store = new SqliteArtifactStore(openSqlite(":memory:"), new SystemClock());
    const created = await store.create({
      artifactId: parseArtifactId("a1"),
      projectId: parseProjectId("p"),
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s:1",
      type: "review",
    });
    expect(created.status).toBe("open");
    expect((await store.get(parseArtifactId("a1")))?.artifactId).toBe(parseArtifactId("a1"));
    expect(await store.listByTask(parseTaskId("t1"))).toHaveLength(1);
  });

  it("migrates the artifacts table to add manifest columns on a pre-existing DB (M4-1)", async () => {
    const tmp = join(tmpdir(), `wb0010-artifacts-${process.pid}-${Date.now()}.db`);
    // Simulate a pre-M4-1 artifacts table (no path/size/hash/run_id) without openSqlite's schema.
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const DatabaseSync = require("node:sqlite").DatabaseSync as new (path: string) => {
      exec(sql: string): void;
      close(): void;
    };
    const legacy = new DatabaseSync(tmp);
    legacy.exec(`
      CREATE TABLE artifacts (
        artifact_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        producer_agent_id TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
    legacy.close();
    // Reopen via openSqlite: the migration must add the manifest columns.
    const db = openSqlite(tmp);
    const columns = (db.prepare(`PRAGMA table_info(artifacts)`).all() as { name: string }[]).map(
      (c) => c.name,
    );
    for (const col of ["run_id", "path", "size", "hash"]) {
      expect(columns).toContain(col);
    }
    const store = new SqliteArtifactStore(db, new SystemClock());
    await store.create({
      artifactId: parseArtifactId("a1"),
      projectId: parseProjectId("p"),
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s:1",
      type: "review",
    });
    const recorded = await store.recordArtifact({
      artifactId: parseArtifactId("a1"),
      path: tmp,
      size: 1,
      hash: "abc",
    });
    expect(recorded.path).toBe(tmp);
    expect(recorded.size).toBe(1);
    rmSync(tmp);
  });
});

describeProjectRepositoryContract(() => new SqliteProjectRepository(openSqlite(":memory:")));

describe("SqliteProjectRepository", () => {
  it("persists and reloads a project config across reopen (round-trip)", async () => {
    const tmp = join(tmpdir(), `wb0002-projects-${process.pid}-${Date.now()}.db`);
    const config: ProjectConfig = {
      projectId: parseProjectId("proj"),
      repoRoot: "/repo/root",
      baseBranch: "develop",
    };
    const writer = new SqliteProjectRepository(openSqlite(tmp), [config]);
    expect((await writer.get(parseProjectId("proj")))?.baseBranch).toBe("develop");

    const reader = new SqliteProjectRepository(openSqlite(tmp));
    const reloaded = await reader.get(parseProjectId("proj"));
    expect(reloaded?.repoRoot).toBe("/repo/root");
    expect(reloaded?.baseBranch).toBe("develop");
    rmSync(tmp);
  });

  it("falls back to the default base branch when seeded without one", async () => {
    const store = new SqliteProjectRepository(openSqlite(":memory:"), [
      { projectId: parseProjectId("proj"), repoRoot: "/repo/root" },
    ]);
    expect((await store.get(parseProjectId("proj")))?.baseBranch).toBe("main");
  });

  it("resolves the per-project artifact root under the repo root (M4-0)", async () => {
    const store = new SqliteProjectRepository(openSqlite(":memory:"), [
      { projectId: parseProjectId("proj"), repoRoot: "/repo/root", baseBranch: "main" },
    ]);
    expect(await store.artifactRoot(parseProjectId("proj"))).toBe(
      "/repo/root/.multi-agent/project-proj/artifacts",
    );
    expect(await store.artifactRoot(parseProjectId("missing"))).toBeNull();
  });
});

describe("SqliteWorkspaceManager", () => {
  it("creates the workspaces table with the lifecycle columns", () => {
    const db = openSqlite(":memory:");
    const columns = (db.prepare(`PRAGMA table_info(workspaces)`).all() as { name: string }[]).map(
      (c) => c.name,
    );
    for (const expected of ["base_commit", "head_commit", "status", "change_set", "artifact_dir"]) {
      expect(columns).toContain(expected);
    }
  });

  it("persists and exposes artifactDir on the handle (M4-0)", async () => {
    const manager = new SqliteWorkspaceManager(
      openSqlite(":memory:"),
      new RandomIdGenerator(),
      new SystemClock(),
      new FakeGitBackend(),
      tmpdir(),
    );
    const handle = await manager.allocate({
      projectId: "p",
      agentId: parseAgentId("p:s:1"),
      taskId: parseTaskId("t1"),
      mode: "shared-writer",
      artifactDir: "/repo/p/.multi-agent/project-p/artifacts",
    });
    expect(handle.artifactDir).toBe("/repo/p/.multi-agent/project-p/artifacts");
    expect((await manager.find(handle.workspaceId))?.artifact_dir).toBe(
      "/repo/p/.multi-agent/project-p/artifacts",
    );
  });

  it("allocates and releases a workspace", async () => {
    const manager = new SqliteWorkspaceManager(
      openSqlite(":memory:"),
      new RandomIdGenerator(),
      new SystemClock(),
      new FakeGitBackend(),
      tmpdir(),
    );
    const handle = await manager.allocate({
      projectId: "p",
      agentId: parseAgentId("p:s:1"),
      taskId: parseTaskId("t1"),
      mode: "shared-writer",
    });
    expect(handle.workspaceId).toBeDefined();
    await manager.release(handle.workspaceId);
    expect(await manager.find(handle.workspaceId)).toBeNull();
  });
});
