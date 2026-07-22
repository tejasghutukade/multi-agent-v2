import { spawn } from "node:child_process";
import { basename, dirname } from "node:path";

import type { ChangeSet, CreateWorktreeResult, GitBackend } from "@contracts/ports/git-backend";

/**
 * Git backend backed by the real `git` CLI via child_process.
 *
 * All git-specific behavior lives here; callers (workspace manager, etc.)
 * depend only on the GitBackend port.
 */
export class GitCliBackend implements GitBackend {
  async createWorktree(
    repoRoot: string,
    baseRef: string,
    worktreePath: string,
  ): Promise<CreateWorktreeResult> {
    const branch = branchName(worktreePath);
    await runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseRef]);
    const baseCommit = await runGit(repoRoot, ["rev-parse", baseRef]);
    return { baseCommit };
  }

  async removeWorktree(worktreePath: string): Promise<void> {
    const gitDir = await runGit(worktreePath, ["rev-parse", "--absolute-git-dir"]);
    const main = dirname(dirname(dirname(gitDir)));
    const branch = branchName(worktreePath);
    await runGit(main, ["worktree", "remove", "--force", worktreePath]);
    await runGit(main, ["worktree", "prune"]);
    await runGit(main, ["branch", "-D", branch]).catch(() => undefined);
  }

  async head(worktreePath: string): Promise<string> {
    return runGit(worktreePath, ["rev-parse", "HEAD"]);
  }

  async collectChangeSet(worktreePath: string, baseCommit: string): Promise<ChangeSet> {
    const headCommit = await this.head(worktreePath);
    const raw = await runGit(worktreePath, ["diff", "--name-status", baseCommit, "HEAD"]);
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      const parts = line.split("\t");
      const status = parts[0] ?? "";
      const file = parts[parts.length - 1] ?? "";
      if (status === "A") added.push(file);
      else if (status === "D") deleted.push(file);
      else modified.push(file);
    }
    return { baseCommit, headCommit, added, modified, deleted };
  }
}

function branchName(worktreePath: string): string {
  return `wt-${basename(worktreePath)}`;
}

function runGit(cwd: string, args: string[]): Promise<string> {
  // Bound the subprocess so a starved or hung `git` call (e.g. under full-suite
  // concurrency, when many test files spawn real worktrees at once) fails fast
  // with a clear error instead of blocking the caller indefinitely.
  const timeoutMs = 30_000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`git ${args.join(" ")} timed out after ${timeoutMs}ms (cwd=${cwd})`));
    }, timeoutMs);
    const child = spawn("git", args, { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`git ${args.join(" ")} failed (${code}): ${stderr.trim()}`));
    });
  });
}
