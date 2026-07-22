import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import type { WorkspaceId } from "@contracts/ids";

export const PROJECT_WORKTREE_DIR = ".worktrees";

const SAFE_NAME = /^[a-zA-Z0-9._-]+$/;

/**
 * Sanitize an optional orch-provided worktree folder name.
 * Returns the default (`String(workspaceId)`) when name is omitted/blank.
 * Throws on unsafe names (path separators, `.`, `..`, empty after trim).
 */
export function resolveWorktreeFolderName(
  workspaceId: WorkspaceId,
  worktreeName?: string,
): string {
  if (worktreeName === undefined || worktreeName === null) {
    return String(workspaceId);
  }
  const trimmed = worktreeName.trim();
  if (trimmed.length === 0) {
    throw new Error("worktreeName must be a non-empty path segment when provided");
  }
  if (trimmed === "." || trimmed === "..") {
    throw new Error(`invalid worktreeName: ${JSON.stringify(worktreeName)}`);
  }
  if (!SAFE_NAME.test(trimmed)) {
    throw new Error(
      `invalid worktreeName ${JSON.stringify(worktreeName)}: use only letters, digits, '.', '_' , '-'`,
    );
  }
  return trimmed;
}

/**
 * Resolve `repo/.worktrees/<name|workspaceId>` for git-worktree allocation.
 * Rejects when the target directory already exists (no silent overwrite).
 */
export function resolveGitWorktreePath(
  repoRoot: string,
  workspaceId: WorkspaceId,
  worktreeName?: string,
): string {
  const folder = resolveWorktreeFolderName(workspaceId, worktreeName);
  const root = join(repoRoot, PROJECT_WORKTREE_DIR);
  // Only mkdir when the repo root exists on disk (real git). Fake/in-memory
  // backends use synthetic repoRoot paths that must not touch the filesystem.
  if (existsSync(repoRoot)) {
    mkdirSync(root, { recursive: true });
  }
  const path = join(root, folder);
  if (existsSync(path)) {
    throw new Error(`worktree path already exists: ${path}`);
  }
  return path;
}

export function projectWorktreeRoot(repoRoot: string): string {
  return join(repoRoot, PROJECT_WORKTREE_DIR);
}
