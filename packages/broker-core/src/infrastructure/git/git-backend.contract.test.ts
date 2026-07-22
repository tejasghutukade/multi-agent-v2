import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GitBackendFixture } from "../../test-support/git-backend-contracts";
import { describeGitBackendContract } from "../../test-support/git-backend-contracts";
import { FakeGitBackend } from "../../test-support/fake-git-backend";
import { GitCliBackend } from "./git-cli-backend";

function cliFixture(): GitBackendFixture {
  const repoRoot = mkdtempSync(join(tmpdir(), "gitcli-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoRoot });
  writeFileSync(join(repoRoot, "modified.txt"), "base");
  writeFileSync(join(repoRoot, "deleted.txt"), "base");
  execFileSync("git", ["add", "-A"], { cwd: repoRoot });
  execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: repoRoot });
  const worktreePath = join(repoRoot, "wt");
  const backend = new GitCliBackend();
  return {
    backend,
    repoRoot,
    baseRef: "main",
    worktreePath,
    writeFile: (rel, content) => writeFileSync(join(worktreePath, rel), content),
    deleteFile: (rel) => rmSync(join(worktreePath, rel), { force: true }),
    commit: (message) => {
      execFileSync("git", ["add", "-A"], { cwd: worktreePath });
      execFileSync("git", ["commit", "-q", "-m", message], { cwd: worktreePath });
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktreePath })
        .toString()
        .trim();
    },
    dispose: () => rmSync(repoRoot, { recursive: true, force: true }),
  };
}

function fakeFixture(): GitBackendFixture {
  const backend = new FakeGitBackend();
  const repoRoot = "fake-repo";
  const seedCommit = backend.seedRepo(repoRoot, {
    "modified.txt": "base",
    "deleted.txt": "base",
  });
  const worktreePath = "fake-repo/wt";
  return {
    backend,
    repoRoot,
    baseRef: seedCommit,
    worktreePath,
    writeFile: (rel, content) => backend.stageFile(worktreePath, rel, content),
    deleteFile: (rel) => backend.removeFile(worktreePath, rel),
    commit: () => backend.commitWorktree(worktreePath),
  };
}

describeGitBackendContract(cliFixture);
describeGitBackendContract(fakeFixture);
