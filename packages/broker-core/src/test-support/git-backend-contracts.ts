import { afterEach, describe, expect, it } from "vitest";

import type { GitBackend } from "@contracts/ports/git-backend";

/**
 * Shared contract covering both GitCliBackend (real git) and FakeGitBackend
 * (in-memory). The factory supplies a backend plus a working repo and helpers
 * that simulate a writer agent editing and committing files in a worktree.
 */
export interface GitBackendFixture {
  backend: GitBackend;
  repoRoot: string;
  baseRef: string;
  worktreePath: string;
  writeFile(relPath: string, content: string): void;
  deleteFile(relPath: string): void;
  commit(message: string): string;
  dispose?(): void;
}

export function describeGitBackendContract(create: () => GitBackendFixture): void {
  describe("GitBackend contract", () => {
    let current: GitBackendFixture | undefined;

    afterEach(() => {
      current?.dispose?.();
      current = undefined;
    });

    it("creates a worktree off baseRef and reports the base commit", async () => {
      current = create();
      const { baseCommit } = await current.backend.createWorktree(
        current.repoRoot,
        current.baseRef,
        current.worktreePath,
      );
      expect(baseCommit).toBeTruthy();
      await expect(current.backend.head(current.worktreePath)).resolves.toBe(baseCommit);
    });

    it("returns the current head commit after a commit", async () => {
      current = create();
      const { baseCommit } = await current.backend.createWorktree(
        current.repoRoot,
        current.baseRef,
        current.worktreePath,
      );
      current.writeFile("a.txt", "hello");
      const head = current.commit("add a.txt");
      expect(head).not.toBe(baseCommit);
      await expect(current.backend.head(current.worktreePath)).resolves.toBe(head);
    });

    it("collects added, modified, and deleted files between base and head", async () => {
      current = create();
      const { baseCommit } = await current.backend.createWorktree(
        current.repoRoot,
        current.baseRef,
        current.worktreePath,
      );
      current.writeFile("added.txt", "new");
      current.writeFile("modified.txt", "changed");
      current.deleteFile("deleted.txt");
      const head = current.commit("edit files");
      const changeSet = await current.backend.collectChangeSet(current.worktreePath, baseCommit);
      expect(changeSet.baseCommit).toBe(baseCommit);
      expect(changeSet.headCommit).toBe(head);
      expect(changeSet.added).toContain("added.txt");
      expect(changeSet.modified).toContain("modified.txt");
      expect(changeSet.deleted).toContain("deleted.txt");
    });

    it("removes the worktree and its metadata", async () => {
      current = create();
      await current.backend.createWorktree(
        current.repoRoot,
        current.baseRef,
        current.worktreePath,
      );
      await current.backend.removeWorktree(current.worktreePath);
      await expect(current.backend.head(current.worktreePath)).rejects.toThrow();
    });
  });
}
