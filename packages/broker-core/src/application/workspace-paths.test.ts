import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseWorkspaceId } from "@contracts/ids";
import {
  PROJECT_WORKTREE_DIR,
  projectWorktreeRoot,
  resolveGitWorktreePath,
  resolveWorktreeFolderName,
} from "./workspace-paths";

describe("workspace-paths", () => {
  const ws = parseWorkspaceId("ws-abc");

  it("defaults folder name to workspaceId", () => {
    expect(resolveWorktreeFolderName(ws)).toBe("ws-abc");
    expect(resolveWorktreeFolderName(ws, undefined)).toBe("ws-abc");
  });

  it("accepts a sanitized worktreeName", () => {
    expect(resolveWorktreeFolderName(ws, "auth-poc")).toBe("auth-poc");
    expect(resolveWorktreeFolderName(ws, "  feat.v2  ")).toBe("feat.v2");
  });

  it("rejects unsafe worktreeName values", () => {
    expect(() => resolveWorktreeFolderName(ws, "")).toThrow(/non-empty/);
    expect(() => resolveWorktreeFolderName(ws, "   ")).toThrow(/non-empty/);
    expect(() => resolveWorktreeFolderName(ws, ".")).toThrow(/invalid/);
    expect(() => resolveWorktreeFolderName(ws, "..")).toThrow(/invalid/);
    expect(() => resolveWorktreeFolderName(ws, "a/b")).toThrow(/invalid/);
    expect(() => resolveWorktreeFolderName(ws, "a b")).toThrow(/invalid/);
  });

  it("resolves under .worktrees and rejects collisions", () => {
    const repo = mkdtempSync(join(tmpdir(), "wt-path-"));
    try {
      expect(projectWorktreeRoot(repo)).toBe(join(repo, PROJECT_WORKTREE_DIR));
      const path = resolveGitWorktreePath(repo, ws, "named");
      expect(path).toBe(join(repo, ".worktrees", "named"));
      mkdirSync(path);
      expect(() => resolveGitWorktreePath(repo, ws, "named")).toThrow(/already exists/);
      const defaultPath = resolveGitWorktreePath(repo, ws);
      expect(defaultPath).toBe(join(repo, ".worktrees", "ws-abc"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
