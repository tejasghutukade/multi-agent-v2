import type { AgentId } from "./ids";
import type { WorkspaceMode } from "./ports/workspace-manager";

/**
 * Writer worktree exclusivity + per-base-branch concurrency (M3-4).
 *
 * Single authority for the rule so both the in-memory and SQLite workspace
 * managers enforce identical behavior. Each manager gathers its own store state
 * and delegates the decision here before creating a worktree.
 *
 * Cap counts only *active* writable workspaces (`allocating` / `ready`).
 * Preserved handoff trees do not consume a slot.
 */

export const WRITABLE_WORKSPACE_MODES = [
  "git-worktree",
  "shared-writer",
  "temporary-copy",
] as const satisfies readonly WorkspaceMode[];

/** Statuses that count toward the concurrent writer worktree cap. */
export const ACTIVE_WRITER_WORKSPACE_STATUSES = ["allocating", "ready"] as const;

export function isWritableWorkspaceMode(mode: WorkspaceMode): boolean {
  return mode !== "shared-readonly";
}

export function isActiveWriterWorkspaceStatus(status: string): boolean {
  return (ACTIVE_WRITER_WORKSPACE_STATUSES as readonly string[]).includes(status);
}

/** Thrown (fail-fast) when an allocation violates writer exclusivity or the cap. */
export class WriterAllocationRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriterAllocationRejected";
  }
}

export interface WriterAllocationDecision {
  maxWriterWorktrees: number;
  projectId: string;
  baseRef: string;
  agentId: AgentId;
  writable: boolean;
  /** Active (allocating/ready) writable worktrees for (projectId, baseRef). */
  activeCountForBase: number;
  /** Whether `agentId` already owns an active writable worktree for the base. */
  agentOwnsActiveForBase: boolean;
}

/**
 * Enforces M3-4 before a writable worktree is created.
 *
 * - Read-only modes are exempt from the cap.
 * - An agent may own at most one active writable worktree per (project, baseRef).
 * - Concurrent *active* writable worktrees per (project, baseRef) are capped at
 *   `maxWriterWorktrees`; preserved workspaces do not count.
 */
export function assertWriterAllocationAllowed(rule: WriterAllocationDecision): void {
  if (!rule.writable) return;
  if (rule.agentOwnsActiveForBase) {
    throw new WriterAllocationRejected(
      `agent ${rule.agentId} already owns a writable workspace for ${rule.projectId}@${rule.baseRef}`,
    );
  }
  if (rule.activeCountForBase >= rule.maxWriterWorktrees) {
    throw new WriterAllocationRejected(
      `writer worktree cap (${rule.maxWriterWorktrees}) exceeded for ${rule.projectId}@${rule.baseRef}`,
    );
  }
}
