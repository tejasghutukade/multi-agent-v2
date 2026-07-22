/**
 * Git backend port.
 *
 * Isolates all git-specific behavior (worktree creation, head resolution,
 * change-set collection) behind an interface so broker/workspace unit tests
 * stay deterministic (fake) while integration tests exercise real git (CLI).
 */

export interface ChangeSet {
  baseCommit: string;
  headCommit: string;
  added: string[];
  modified: string[];
  deleted: string[];
}

export interface CreateWorktreeResult {
  baseCommit: string;
}

export interface GitBackend {
  createWorktree(
    repoRoot: string,
    baseRef: string,
    worktreePath: string,
  ): Promise<CreateWorktreeResult>;
  removeWorktree(worktreePath: string): Promise<void>;
  head(worktreePath: string): Promise<string>;
  collectChangeSet(worktreePath: string, baseCommit: string): Promise<ChangeSet>;
}
