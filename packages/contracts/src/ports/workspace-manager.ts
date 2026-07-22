import type { AgentId, ProjectId, TaskId, WorkspaceId } from "../ids";
import type { ChangeSet } from "./git-backend";

// writable modes create a writer-scoped workspace; read-only modes share state.
// 'temporary-copy' is reserved for a later milestone.
export type WorkspaceMode = "shared-readonly" | "shared-writer" | "git-worktree" | "temporary-copy";

export type WorkspaceStatus = "allocating" | "ready" | "preserved" | "released";

export interface WorkspaceRequest {
  projectId: string;
  agentId: AgentId;
  taskId: TaskId;
  mode: WorkspaceMode;
  // git-worktree mode: source repo root + ref the worktree branches from (M3-3).
  repoRoot?: string;
  baseRef?: string;
  // Writer modes: per-project artifact directory the agent's working location
  // is pointed at before start (M4-0). Omitted for read-only modes.
  artifactDir?: string;
  /**
   * Optional human-readable folder under `repo/.worktrees/`. When omitted,
   * the workspace id is used. Ignored for non-git-worktree modes.
   */
  worktreeName?: string;
}

export interface WorkspaceHandle {
  workspaceId: WorkspaceId;
  mode: WorkspaceMode;
  path: string;
  baseCommit?: string;
  headCommit?: string;
  status: WorkspaceStatus;
  changeSet?: ChangeSet;
  // M4-0: per-project artifact directory (resolved from ProjectRepository) the
  // broker points the writer agent's working location at. Absent for read-only.
  artifactDir?: string;
  // M3-4: ownership tracking so the manager can enforce writer exclusivity + cap.
  projectId: string;
  agentId: AgentId;
  baseRef?: string;
}

// Partial update of mutable workspace fields (base commit, head commit, lifecycle status, change-set).
export interface WorkspacePatch {
  baseCommit?: string;
  headCommit?: string;
  status?: WorkspaceStatus;
  changeSet?: ChangeSet;
}

export interface AttachRequest {
  /** The preserved workspace to attach to. Must already be 'preserved'. */
  workspaceId: WorkspaceId;
  /** The agent that will own the attached (reused) workspace for this spawn. */
  agentId: AgentId;
  /** The task this attachment fulfils (for ownership/audit). */
  taskId: TaskId;
}

export interface WorkspaceManager {
  allocate(input: WorkspaceRequest): Promise<WorkspaceHandle>;
  /**
   * Reuse an existing preserved workspace for a new spawn (WB-0045 / M6R-8).
   *
   * The mode (RO/RW) and location come from the preserved workspace, not the
   * request. The target must be 'preserved'; attaching to a non-preserved or
   * unknown workspace rejects. Writer modes (shared-writer/git-worktree) enforce
   * M3-4 exclusivity: the attaching agent must not already own an active writable
   * workspace for the same (project, baseRef), and the per-base cap still applies.
   * Returns the reused handle (its mode drives readOnly on the launch config).
   */
  attach(input: AttachRequest): Promise<WorkspaceHandle>;
  update(workspaceId: WorkspaceId, patch: WorkspacePatch): Promise<WorkspaceHandle>;
  release(workspaceId: WorkspaceId): Promise<void>;
  // Collect the change-set between the workspace's base commit and its head,
  // storing it (and the resolved head commit) on the record (M3-6).
  collectChangeSet(workspaceId: WorkspaceId): Promise<WorkspaceHandle>;
  // Keep the worktree on disk and mark the workspace 'preserved' so partial /
  // dirty work remains discoverable after the agent is released (M3-6).
  preserveWorkspace(workspaceId: WorkspaceId): Promise<WorkspaceHandle>;
  // Explicitly release the workspace: remove the git worktree (writer modes)
  // and delete the record (M3-6).
  releaseWorkspace(workspaceId: WorkspaceId): Promise<void>;
  /** M5-5 (§8.6): list the workspaces tracked for a project (for reconciliation). */
  list(projectId: ProjectId): Promise<WorkspaceHandle[]>;
  /**
   * Drop registry rows for git-worktree paths that no longer exist on disk
   * (external `rm` / abandoned folders). Returns dropped workspace ids.
   */
  reconcileMissingPaths(projectId: ProjectId): Promise<WorkspaceId[]>;
}
