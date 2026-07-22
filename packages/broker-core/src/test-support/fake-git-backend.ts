import { existsSync, mkdirSync, rmSync } from "node:fs";

import type { ChangeSet, CreateWorktreeResult, GitBackend } from "@contracts/ports/git-backend";

type Snapshot = Map<string, string>;

interface SimRepo {
  commits: Map<string, Snapshot>;
  refs: Map<string, string>;
}

interface SimWorktree {
  repoRoot: string;
  baseCommit: string;
  head: string;
  files: Snapshot;
}

/**
 * In-memory git backend for deterministic broker/workspace unit tests.
 *
 * File contents stay in memory. When `repoRoot` exists on disk (real temp
 * fixtures), create/remove also mkdir/rmdir so path-based GC matches production.
 * Synthetic roots like `/repo/...` never touch the filesystem.
 */
export class FakeGitBackend implements GitBackend {
  private readonly repos = new Map<string, SimRepo>();
  private readonly worktrees = new Map<string, SimWorktree>();
  private counter = 0;

  seedRepo(repoRoot: string, files: Record<string, string>): string {
    const snapshot = snapshotOf(files);
    const commit = this.makeCommit(snapshot);
    const repo: SimRepo = { commits: new Map([[commit, snapshot]]), refs: new Map([["main", commit]]) };
    this.repos.set(repoRoot, repo);
    return commit;
  }

  stageFile(worktreePath: string, relPath: string, content: string): void {
    const worktree = this.requireWorktree(worktreePath);
    worktree.files.set(relPath, content);
  }

  removeFile(worktreePath: string, relPath: string): void {
    const worktree = this.requireWorktree(worktreePath);
    worktree.files.delete(relPath);
  }

  commitWorktree(worktreePath: string): string {
    const worktree = this.requireWorktree(worktreePath);
    const commit = this.makeCommit(worktree.files);
    worktree.head = commit;
    this.repo(worktree.repoRoot).commits.set(commit, new Map(worktree.files));
    return commit;
  }

  async createWorktree(
    repoRoot: string,
    baseRef: string,
    worktreePath: string,
  ): Promise<CreateWorktreeResult> {
    const repo = this.repo(repoRoot);
    const baseCommit = this.resolveRef(repo, baseRef);
    const baseSnapshot = repo.commits.get(baseCommit);
    if (!baseSnapshot) throw new Error(`unknown base commit: ${baseCommit}`);
    const worktree: SimWorktree = {
      repoRoot,
      baseCommit,
      head: baseCommit,
      files: new Map(baseSnapshot),
    };
    this.worktrees.set(worktreePath, worktree);
    if (existsSync(repoRoot)) {
      rmSync(worktreePath, { recursive: true, force: true });
      mkdirSync(worktreePath, { recursive: true });
    }
    return { baseCommit };
  }

  async removeWorktree(worktreePath: string): Promise<void> {
    this.worktrees.delete(worktreePath);
    if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true });
    }
  }

  isWorktree(worktreePath: string): boolean {
    return this.worktrees.has(worktreePath);
  }

  async head(worktreePath: string): Promise<string> {
    return this.requireWorktree(worktreePath).head;
  }

  async collectChangeSet(worktreePath: string, baseCommit: string): Promise<ChangeSet> {
    const worktree = this.requireWorktree(worktreePath);
    const baseSnapshot = this.repo(worktree.repoRoot).commits.get(baseCommit);
    if (!baseSnapshot) throw new Error(`unknown base commit: ${baseCommit}`);
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    for (const [rel, content] of worktree.files) {
      if (!baseSnapshot.has(rel)) added.push(rel);
      else if (baseSnapshot.get(rel) !== content) modified.push(rel);
    }
    for (const rel of baseSnapshot.keys()) {
      if (!worktree.files.has(rel)) deleted.push(rel);
    }
    return { baseCommit, headCommit: worktree.head, added, modified, deleted };
  }

  private repo(repoRoot: string): SimRepo {
    const repo = this.repos.get(repoRoot);
    if (!repo) throw new Error(`unknown repo: ${repoRoot}`);
    return repo;
  }

  private requireWorktree(worktreePath: string): SimWorktree {
    const worktree = this.worktrees.get(worktreePath);
    if (!worktree) throw new Error(`unknown worktree: ${worktreePath}`);
    return worktree;
  }

  private resolveRef(repo: SimRepo, ref: string): string {
    if (repo.commits.has(ref)) return ref;
    const resolved = repo.refs.get(ref);
    if (resolved) return resolved;
    throw new Error(`unknown ref: ${ref}`);
  }

  private makeCommit(snapshot: Snapshot): string {
    this.counter += 1;
    return `c${this.counter}-${hashSnapshot(snapshot)}`;
  }
}

function snapshotOf(files: Record<string, string>): Snapshot {
  const snapshot = new Map<string, string>();
  for (const [rel, content] of Object.entries(files)) snapshot.set(rel, content);
  return snapshot;
}

function hashSnapshot(snapshot: Snapshot): string {
  let hash = 0;
  for (const [rel, content] of [...snapshot.entries()].sort()) {
    for (const char of `${rel}=${content};`) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  }
  return (hash >>> 0).toString(16);
}
