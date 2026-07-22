import { describe, it, expect } from "vitest";

import type { WorkspaceManager } from "@contracts/ports/workspace-manager";
import type { GitAllocationProject } from "./infrastructure-contracts";
import { parseAgentId, parseTaskId } from "@contracts/ids";

export function describeWriterExclusivity(
  create: (maxWriterWorktrees: number) => WorkspaceManager,
  project: GitAllocationProject,
): void {
  describe("WorkspaceManager writer exclusivity + concurrency (M3-4)", () => {
    it("gives two writers off the same base distinct, exclusively-owned worktrees (AC-1)", async () => {
      const manager = create(4);
      const a = await manager.allocate({
        projectId: "p",
        agentId: parseAgentId("p:a"),
        taskId: parseTaskId("t1"),
        mode: "git-worktree",
        repoRoot: project.repoRoot,
        baseRef: project.baseRef,
      });
      const b = await manager.allocate({
        projectId: "p",
        agentId: parseAgentId("p:b"),
        taskId: parseTaskId("t2"),
        mode: "git-worktree",
        repoRoot: project.repoRoot,
        baseRef: project.baseRef,
      });
      expect(a.path).not.toBe(b.path);
      expect(a.workspaceId).not.toBe(b.workspaceId);
      await manager.release(a.workspaceId);
      await manager.release(b.workspaceId);
    });

    it("rejects allocation beyond the concurrency cap (AC-2)", async () => {
      const manager = create(2);
      const alloc = (agent: string) =>
        manager.allocate({
          projectId: "p",
          agentId: parseAgentId(`p:${agent}`),
          taskId: parseTaskId(agent),
          mode: "shared-writer",
        });
      const held = [await alloc("a"), await alloc("b")];
      await expect(alloc("c")).rejects.toThrow(/cap|exceeded/i);
      for (const h of held) await manager.release(h.workspaceId);
    });

    it("frees a slot for reuse after release (AC-3)", async () => {
      const manager = create(2);
      const alloc = (agent: string) =>
        manager.allocate({
          projectId: "p",
          agentId: parseAgentId(`p:${agent}`),
          taskId: parseTaskId(agent),
          mode: "shared-writer",
        });
      const a = await alloc("a");
      const b = await alloc("b");
      await expect(alloc("c")).rejects.toThrow(/cap|exceeded/i);
      await manager.release(a.workspaceId);
      const c = await alloc("c");
      expect(c.workspaceId).toBeDefined();
      await manager.release(b.workspaceId);
      await manager.release(c.workspaceId);
    });

    it("rejects a second writable workspace for an agent that already owns one", async () => {
      const manager = create(4);
      const first = await manager.allocate({
        projectId: "p",
        agentId: parseAgentId("p:a"),
        taskId: parseTaskId("t1"),
        mode: "shared-writer",
      });
      await expect(
        manager.allocate({
          projectId: "p",
          agentId: parseAgentId("p:a"),
          taskId: parseTaskId("t2"),
          mode: "shared-writer",
        }),
      ).rejects.toThrow(/already owns/i);
      await manager.release(first.workspaceId);
    });

    it("does not count preserved workspaces against the writer cap", async () => {
      const manager = create(2);
      const alloc = (agent: string) =>
        manager.allocate({
          projectId: "p",
          agentId: parseAgentId(`p:${agent}`),
          taskId: parseTaskId(agent),
          mode: "shared-writer",
        });
      const a = await alloc("a");
      const b = await alloc("b");
      await manager.preserveWorkspace(a.workspaceId);
      await manager.preserveWorkspace(b.workspaceId);
      const c = await alloc("c");
      expect(c.workspaceId).toBeDefined();
      await manager.release(a.workspaceId);
      await manager.release(b.workspaceId);
      await manager.release(c.workspaceId);
    });

    it("drops git-worktree rows whose path is missing before counting the cap", async () => {
      const manager = create(1);
      const a = await manager.allocate({
        projectId: "p",
        agentId: parseAgentId("p:a"),
        taskId: parseTaskId("t1"),
        mode: "git-worktree",
        repoRoot: project.repoRoot,
        baseRef: project.baseRef,
      });
      // Still active (ready) — would block cap=1 until path GC drops the row.
      const { rmSync } = await import("node:fs");
      rmSync(a.path, { recursive: true, force: true });
      const dropped = await manager.reconcileMissingPaths("p" as never);
      expect(dropped.map(String)).toContain(String(a.workspaceId));
      const b = await manager.allocate({
        projectId: "p",
        agentId: parseAgentId("p:b"),
        taskId: parseTaskId("t2"),
        mode: "git-worktree",
        repoRoot: project.repoRoot,
        baseRef: project.baseRef,
      });
      expect(b.workspaceId).toBeDefined();
      await manager.release(b.workspaceId);
    });

    it("does not count read-only allocations against the writer cap", async () => {
      const manager = create(1);
      const ro = await manager.allocate({
        projectId: "p",
        agentId: parseAgentId("p:ro"),
        taskId: parseTaskId("t1"),
        mode: "shared-readonly",
        repoRoot: project.repoRoot,
      });
      const writable = await manager.allocate({
        projectId: "p",
        agentId: parseAgentId("p:w"),
        taskId: parseTaskId("t2"),
        mode: "shared-writer",
      });
      expect(writable.workspaceId).toBeDefined();
      await manager.release(ro.workspaceId);
      await manager.release(writable.workspaceId);
    });
  });
}
