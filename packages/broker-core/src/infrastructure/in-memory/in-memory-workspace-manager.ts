import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { AgentId, ProjectId, WorkspaceId } from "@contracts/ids";
import { parseWorkspaceId } from "@contracts/ids";
import type {
  AttachRequest,
  WorkspaceHandle,
  WorkspaceManager,
  WorkspacePatch,
  WorkspaceRequest,
} from "@contracts/ports/workspace-manager";
import type { GitBackend } from "@contracts/ports/git-backend";
import type { IdGenerator } from "@contracts/ports/id-generator";
import {
  assertWriterAllocationAllowed,
  isActiveWriterWorkspaceStatus,
  isWritableWorkspaceMode,
} from "@contracts/workspace-exclusivity";
import { resolveGitWorktreePath } from "../../application/workspace-paths";

/**
 * In-memory workspace manager. Routes allocation by mode via GitBackend or a
 * unique path; enforces M3-4 writer exclusivity + per-(project, baseRef) cap via the
 * shared `assertWriterAllocationAllowed` guard before creating a worktree.
 */
export class InMemoryWorkspaceManager implements WorkspaceManager {
  private readonly handles = new Map<string, WorkspaceHandle>();

  constructor(
    private readonly ids: IdGenerator,
    private readonly git: GitBackend,
    private readonly baseDir: string = tmpdir(),
    private readonly maxWriterWorktrees = 4,
  ) {}

  async allocate(input: WorkspaceRequest): Promise<WorkspaceHandle> {
    await this.reconcileMissingPaths(input.projectId as ProjectId);
    const baseRef = input.baseRef ?? "";
    assertWriterAllocationAllowed({
      maxWriterWorktrees: this.maxWriterWorktrees,
      projectId: input.projectId,
      baseRef,
      agentId: input.agentId,
      writable: isWritableWorkspaceMode(input.mode),
      activeCountForBase: this.writerState(input.projectId, baseRef, input.agentId).activeCount,
      agentOwnsActiveForBase: this.writerState(input.projectId, baseRef, input.agentId).agentOwns,
    });
    const workspaceId = parseWorkspaceId(this.ids.generate("ws"));
    const handle = await this.build(workspaceId, input);
    this.handles.set(handle.workspaceId, handle);
    return { ...handle };
  }

  async update(workspaceId: WorkspaceId, patch: WorkspacePatch): Promise<WorkspaceHandle> {
    const existing = this.handles.get(workspaceId);
    if (!existing) throw new Error(`unknown workspace: ${workspaceId}`);
    const next: WorkspaceHandle = { ...existing, ...patch };
    this.handles.set(workspaceId, next);
    return { ...next };
  }

  async attach(input: AttachRequest): Promise<WorkspaceHandle> {
    const existing = this.handles.get(input.workspaceId);
    if (!existing) {
      throw new Error(`attach target workspace not found: ${input.workspaceId}`);
    }
    await this.reconcileMissingPaths(existing.projectId as ProjectId);
    const stillThere = this.handles.get(input.workspaceId);
    if (!stillThere) {
      throw new Error(`attach target workspace not found: ${input.workspaceId}`);
    }
    if (stillThere.status !== "preserved") {
      throw new Error(
        `cannot attach to workspace ${input.workspaceId}: status is '${stillThere.status}', expected 'preserved'`,
      );
    }
    const baseRef = stillThere.baseRef ?? "";
    assertWriterAllocationAllowed({
      maxWriterWorktrees: this.maxWriterWorktrees,
      projectId: stillThere.projectId,
      baseRef,
      agentId: input.agentId,
      writable: isWritableWorkspaceMode(stillThere.mode),
      activeCountForBase: this.writerState(stillThere.projectId, baseRef, input.agentId, input.workspaceId).activeCount,
      agentOwnsActiveForBase: this.writerState(stillThere.projectId, baseRef, input.agentId, input.workspaceId).agentOwns,
    });
    // Re-bind ownership to the attaching agent and mark reused workspace active again.
    const reused: WorkspaceHandle = { ...stillThere, status: "ready", agentId: input.agentId };
    this.handles.set(input.workspaceId, reused);
    return { ...reused };
  }

  async release(workspaceId: WorkspaceId): Promise<void> {
    const existing = this.handles.get(workspaceId);
    if (existing?.mode === "git-worktree") {
      await this.git.removeWorktree(existing.path).catch(() => undefined);
    }
    this.handles.delete(workspaceId);
  }

  async collectChangeSet(workspaceId: WorkspaceId): Promise<WorkspaceHandle> {
    const existing = this.handles.get(workspaceId);
    if (!existing) throw new Error(`unknown workspace: ${workspaceId}`);
    if (!existing.baseCommit) {
      throw new Error(`workspace ${workspaceId} has no base commit to diff`);
    }
    const changeSet = await this.git.collectChangeSet(existing.path, existing.baseCommit);
    return this.update(workspaceId, { changeSet, headCommit: changeSet.headCommit });
  }

  async preserveWorkspace(workspaceId: WorkspaceId): Promise<WorkspaceHandle> {
    return this.update(workspaceId, { status: "preserved" });
  }

  async releaseWorkspace(workspaceId: WorkspaceId): Promise<void> {
    const existing = this.handles.get(workspaceId);
    if (!existing) throw new Error(`unknown workspace: ${workspaceId}`);
    if (existing.mode === "git-worktree") await this.git.removeWorktree(existing.path);
    this.handles.delete(workspaceId);
  }

  /** M5-5 (§8.6): list the workspaces tracked for a project. */
  async list(projectId: ProjectId): Promise<WorkspaceHandle[]> {
    return [...this.handles.values()]
      .filter((handle) => handle.projectId === projectId)
      .map((handle) => ({ ...handle }));
  }

  async reconcileMissingPaths(projectId: ProjectId): Promise<WorkspaceId[]> {
    const dropped: WorkspaceId[] = [];
    for (const handle of [...this.handles.values()]) {
      if (handle.projectId !== projectId) continue;
      if (handle.mode !== "git-worktree") continue;
      // Synthetic fake roots never create the leaf; only GC when the parent
      // worktrees dir exists (real fixture) but the leaf was removed externally.
      const parent = dirname(handle.path);
      if (!existsSync(parent)) continue;
      if (existsSync(handle.path)) continue;
      await this.git.removeWorktree(handle.path).catch(() => undefined);
      this.handles.delete(handle.workspaceId);
      dropped.push(handle.workspaceId);
    }
    return dropped;
  }

  isAllocated(workspaceId: WorkspaceId): boolean {
    return this.handles.has(workspaceId);
  }

  // Count active (allocating/ready) writable worktrees for (project, baseRef).
  private writerState(
    projectId: string,
    baseRef: string,
    agentId: AgentId,
    excludeWorkspaceId?: WorkspaceId,
  ): { activeCount: number; agentOwns: boolean } {
    let activeCount = 0;
    let agentOwns = false;
    for (const handle of this.handles.values()) {
      if (handle.workspaceId === excludeWorkspaceId) continue;
      if (handle.projectId !== projectId || (handle.baseRef ?? "") !== baseRef) continue;
      if (!isWritableWorkspaceMode(handle.mode)) continue;
      if (!isActiveWriterWorkspaceStatus(handle.status)) continue;
      activeCount += 1;
      if (handle.agentId === agentId) agentOwns = true;
    }
    return { activeCount, agentOwns };
  }

  private async build(
    workspaceId: WorkspaceId,
    input: WorkspaceRequest,
  ): Promise<WorkspaceHandle> {
    const ownership = {
      workspaceId,
      mode: input.mode,
      status: "ready" as const,
      projectId: input.projectId,
      agentId: input.agentId,
    };
    switch (input.mode) {
      case "git-worktree": {
        if (!input.repoRoot || !input.baseRef) {
          throw new Error("git-worktree mode requires repoRoot + baseRef");
        }
        const path = resolveGitWorktreePath(input.repoRoot, workspaceId, input.worktreeName);
        const { baseCommit } = await this.git.createWorktree(
          input.repoRoot,
          input.baseRef,
          path,
        );
        const handle: WorkspaceHandle = { ...ownership, path };
        if (baseCommit) handle.baseCommit = baseCommit;
        if (input.baseRef !== undefined) handle.baseRef = input.baseRef;
        if (input.artifactDir !== undefined) handle.artifactDir = input.artifactDir;
        return handle;
      }
      case "shared-readonly": {
        const path = input.repoRoot ?? join(this.baseDir, workspaceId);
        const handle: WorkspaceHandle = { ...ownership, path };
        if (input.baseRef !== undefined) handle.baseRef = input.baseRef;
        return handle;
      }
      default: {
        const handle: WorkspaceHandle = { ...ownership, path: join(this.baseDir, workspaceId) };
        if (input.baseRef !== undefined) handle.baseRef = input.baseRef;
        if (input.artifactDir !== undefined) handle.artifactDir = input.artifactDir;
        return handle;
      }
    }
  }
}
