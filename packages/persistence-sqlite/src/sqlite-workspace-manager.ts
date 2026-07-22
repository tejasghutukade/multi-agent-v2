import type { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ChangeSet } from "@contracts/ports/git-backend";
import type { GitBackend } from "@contracts/ports/git-backend";
import type {
  AttachRequest,
  WorkspaceHandle,
  WorkspaceMode,
  WorkspaceStatus,
  WorkspacePatch,
  WorkspaceRequest,
} from "@contracts/ports/workspace-manager";
import type { IdGenerator } from "@contracts/ports/id-generator";
import type { WorkspaceId } from "@contracts/ids";
import type { ProjectId } from "@contracts/ids";
import type { Clock } from "@contracts/ports/clock";
import { parseAgentId, parseWorkspaceId } from "@contracts/ids";
import {
  ACTIVE_WRITER_WORKSPACE_STATUSES,
  assertWriterAllocationAllowed,
  isWritableWorkspaceMode,
  WRITABLE_WORKSPACE_MODES,
} from "@contracts/workspace-exclusivity";
import { resolveGitWorktreePath } from "@broker-core/application/workspace-paths";

interface WorkspaceRow {
  workspace_id: string;
  project_id: string;
  agent_id: string;
  task_id: string;
  mode: string;
  path: string;
  base_commit: string | null;
  head_commit: string | null;
  status: string;
  change_set: string | null;
  base_ref: string | null;
  artifact_dir: string | null;
  created_at: string;
}

const WRITABLE_MODES_SQL = WRITABLE_WORKSPACE_MODES.map((m) => `'${m}'`).join(", ");
const ACTIVE_STATUSES_SQL = ACTIVE_WRITER_WORKSPACE_STATUSES.map((s) => `'${s}'`).join(", ");

export class SqliteWorkspaceManager {
  constructor(
    private readonly db: DatabaseSync,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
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
      activeCountForBase: this.activeWritableCount(input.projectId, baseRef),
      agentOwnsActiveForBase: this.agentOwnsWritable(input.projectId, baseRef, input.agentId),
    });
    const workspaceId = parseWorkspaceId(this.ids.generate("ws"));
    const { path, baseCommit, artifactDir } = await this.resolvePath(workspaceId, input);
    this.db
      .prepare(
        `INSERT INTO workspaces (workspace_id, project_id, agent_id, task_id, mode, path, base_commit, head_commit, status, change_set, base_ref, artifact_dir, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        workspaceId,
        input.projectId,
        input.agentId,
        input.taskId,
        input.mode,
        path,
        baseCommit ?? null,
        null,
        "ready",
        null,
        baseRef,
        artifactDir ?? null,
        this.clock.now(),
      );
    const handle: WorkspaceHandle = {
      workspaceId,
      mode: input.mode as WorkspaceMode,
      path,
      status: "ready",
      projectId: input.projectId,
      agentId: input.agentId,
    };
    if (baseCommit) handle.baseCommit = baseCommit;
    if (input.baseRef !== undefined) handle.baseRef = input.baseRef;
    if (artifactDir !== undefined) handle.artifactDir = artifactDir;
    return handle;
  }

  async update(
    workspaceId: WorkspaceHandle["workspaceId"],
    patch: WorkspacePatch,
  ): Promise<WorkspaceHandle> {
    const assignments: string[] = [];
    const params: (string | null)[] = [];
    if (patch.baseCommit !== undefined) {
      assignments.push("base_commit = ?");
      params.push(patch.baseCommit);
    }
    if (patch.headCommit !== undefined) {
      assignments.push("head_commit = ?");
      params.push(patch.headCommit);
    }
    if (patch.status !== undefined) {
      assignments.push("status = ?");
      params.push(patch.status);
    }
    if (patch.changeSet !== undefined) {
      assignments.push("change_set = ?");
      params.push(JSON.stringify(patch.changeSet));
    }
    if (assignments.length > 0) {
      params.push(workspaceId);
      this.db
        .prepare(`UPDATE workspaces SET ${assignments.join(", ")} WHERE workspace_id = ?`)
        .run(...params);
    }
    const row = await this.find(workspaceId);
    if (!row) throw new Error(`unknown workspace: ${workspaceId}`);
    return this.toHandle(row);
  }

  async release(workspaceId: WorkspaceId): Promise<void> {
    const row = await this.find(workspaceId);
    if (row?.mode === "git-worktree") {
      await this.git.removeWorktree(row.path).catch(() => undefined);
    }
    this.db.prepare(`DELETE FROM workspaces WHERE workspace_id = ?`).run(workspaceId);
  }

  async attach(input: AttachRequest): Promise<WorkspaceHandle> {
    const row = await this.find(input.workspaceId);
    if (!row) {
      throw new Error(`attach target workspace not found: ${input.workspaceId}`);
    }
    await this.reconcileMissingPaths(row.project_id as ProjectId);
    const afterGc = await this.find(input.workspaceId);
    if (!afterGc) {
      throw new Error(`attach target workspace not found: ${input.workspaceId}`);
    }
    if (afterGc.status !== "preserved") {
      throw new Error(
        `cannot attach to workspace ${input.workspaceId}: status is '${afterGc.status}', expected 'preserved'`,
      );
    }
    const baseRef = afterGc.base_ref ?? "";
    // Enforce M3-4 writer exclusivity, excluding the target itself so re-attaching
    // the same preserved workspace does not conflict with its own active record.
    assertWriterAllocationAllowed({
      maxWriterWorktrees: this.maxWriterWorktrees,
      projectId: afterGc.project_id,
      baseRef,
      agentId: input.agentId,
      writable: isWritableWorkspaceMode(afterGc.mode as WorkspaceMode),
      activeCountForBase: this.activeWritableCount(afterGc.project_id, baseRef, input.workspaceId),
      agentOwnsActiveForBase: this.agentOwnsWritable(
        afterGc.project_id,
        baseRef,
        input.agentId,
        input.workspaceId,
      ),
    });
    // Re-bind ownership to the attaching agent and mark the reused workspace
    // active again. Mode + path come from the preserved workspace.
    this.db
      .prepare(
        `UPDATE workspaces SET status = 'ready', agent_id = ? WHERE workspace_id = ?`,
      )
      .run(input.agentId, input.workspaceId);
    const updated = await this.find(input.workspaceId);
    if (!updated) throw new Error(`unknown workspace after attach: ${input.workspaceId}`);
    return this.toHandle(updated);
  }

  private activeWritableCount(
    projectId: string,
    baseRef: string,
    excludeWorkspaceId?: string,
  ): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM workspaces WHERE project_id = ? AND base_ref = ? AND mode IN (${WRITABLE_MODES_SQL}) AND status IN (${ACTIVE_STATUSES_SQL}) AND workspace_id != ?`,
      )
      .get(projectId, baseRef, excludeWorkspaceId ?? "") as { n: number };
    return row.n;
  }

  private agentOwnsWritable(
    projectId: string,
    baseRef: string,
    agentId: string,
    excludeWorkspaceId?: string,
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM workspaces WHERE project_id = ? AND base_ref = ? AND agent_id = ? AND mode IN (${WRITABLE_MODES_SQL}) AND status IN (${ACTIVE_STATUSES_SQL}) AND workspace_id != ? LIMIT 1`,
      )
      .get(projectId, baseRef, agentId, excludeWorkspaceId ?? "");
    return row !== undefined;
  }

  async collectChangeSet(workspaceId: WorkspaceId): Promise<WorkspaceHandle> {
    const row = await this.find(workspaceId);
    if (!row) throw new Error(`unknown workspace: ${workspaceId}`);
    if (!row.base_commit) throw new Error(`workspace ${workspaceId} has no base commit to diff`);
    const changeSet = await this.git.collectChangeSet(row.path, row.base_commit);
    return this.update(workspaceId, { changeSet, headCommit: changeSet.headCommit });
  }

  async preserveWorkspace(workspaceId: WorkspaceId): Promise<WorkspaceHandle> {
    return this.update(workspaceId, { status: "preserved" });
  }

  async releaseWorkspace(workspaceId: WorkspaceId): Promise<void> {
    const row = await this.find(workspaceId);
    if (!row) throw new Error(`unknown workspace: ${workspaceId}`);
    if (row.mode === "git-worktree") await this.git.removeWorktree(row.path);
    this.release(workspaceId);
  }

  /** M5-5 (§8.6): list the workspaces tracked for a project (for reconciliation). */
  async list(projectId: ProjectId): Promise<WorkspaceHandle[]> {
    const rows = this.db
      .prepare(`SELECT * FROM workspaces WHERE project_id = ?`)
      .all(projectId) as unknown as WorkspaceRow[];
    return rows.map((row) => this.toHandle(row));
  }

  async reconcileMissingPaths(projectId: ProjectId): Promise<WorkspaceId[]> {
    const rows = this.db
      .prepare(`SELECT workspace_id, path, mode FROM workspaces WHERE project_id = ? AND mode = 'git-worktree'`)
      .all(projectId) as Array<{ workspace_id: string; path: string; mode: string }>;
    const dropped: WorkspaceId[] = [];
    for (const row of rows) {
      const parent = dirname(row.path);
      // Parent missing ⇒ synthetic / never-materialized path; leave the row.
      if (!existsSync(parent)) continue;
      if (existsSync(row.path)) continue;
      const id = parseWorkspaceId(row.workspace_id);
      await this.release(id);
      dropped.push(id);
    }
    return dropped;
  }

  private async resolvePath(
    workspaceId: WorkspaceHandle["workspaceId"],
    input: WorkspaceRequest,
  ): Promise<{ path: string; baseCommit?: string; artifactDir?: string }> {
    switch (input.mode) {
      case "git-worktree": {
        if (!input.repoRoot || !input.baseRef) {
          throw new Error("git-worktree mode requires repoRoot + baseRef");
        }
        const path = resolveGitWorktreePath(input.repoRoot, workspaceId, input.worktreeName);
        const { baseCommit } = await this.git.createWorktree(input.repoRoot, input.baseRef, path);
        return input.artifactDir !== undefined
          ? { path, baseCommit, artifactDir: input.artifactDir }
          : { path, baseCommit };
      }
      case "shared-readonly": {
        // Fall back to a non-writable scratch location when no project repo is
        // configured (M1/M2 spawning), while git-worktree below stays strict.
        // Read-only agents receive the repo checkout (non-writable); no artifact dir.
        return { path: input.repoRoot ?? join(this.baseDir, workspaceId) };
      }
      default: {
        // shared-writer | temporary-copy: minimal M3 behavior (no git worktree yet).
        return input.artifactDir !== undefined
          ? { path: join(this.baseDir, workspaceId), artifactDir: input.artifactDir }
          : { path: join(this.baseDir, workspaceId) };
      }
    }
  }

  async find(workspaceId: WorkspaceHandle["workspaceId"]): Promise<WorkspaceRow | null> {
    const row = this.db
      .prepare(`SELECT * FROM workspaces WHERE workspace_id = ?`)
      .get(workspaceId) as unknown as WorkspaceRow | undefined;
    return row ?? null;
  }

  private toHandle(row: WorkspaceRow): WorkspaceHandle {
    const handle: WorkspaceHandle = {
      workspaceId: parseWorkspaceId(row.workspace_id),
      mode: row.mode as WorkspaceMode,
      path: row.path,
      status: row.status as WorkspaceStatus,
      projectId: row.project_id,
      agentId: parseAgentId(row.agent_id),
    };
    if (row.base_ref !== null) handle.baseRef = row.base_ref;
    if (row.base_commit !== null) handle.baseCommit = row.base_commit;
    if (row.head_commit !== null) handle.headCommit = row.head_commit;
    if (row.change_set !== null) handle.changeSet = JSON.parse(row.change_set) as ChangeSet;
    if (row.artifact_dir !== null) handle.artifactDir = row.artifact_dir;
    return handle;
  }
}
