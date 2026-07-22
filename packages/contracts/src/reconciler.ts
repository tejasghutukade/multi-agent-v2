import type { AgentId, LeaseId, ProjectId, SessionId, SurfaceId, TaskId, WorkspaceId } from "./ids";

/**
 * Blueprint §8.6 Reconciler.
 *
 * A periodic reconciler compares broker state with external reality. The
 * control plane can drift from the world it governs — cmux panes get closed by
 * hand, Pi processes are orphaned, worktrees are left behind after a specialist
 * terminates, agents vanish, and leases go stale. The Reconciler detects all of
 * these conditions and emits structured {@link ReconciliationReport}s.
 *
 * Reconcile actions are intentionally safe and idempotent: the reconciler
 * FLAGS and reconciles (marks `disconnected`/`lost`/`orphaned`, preserves
 * workspaces) but NEVER silently deletes a retained workspace or artifact
 * (honoring the M4-4 retention contract). A second invocation over the same
 * drifted state converges to the same report.
 */
export interface Reconciler {
  reconcileAgents(): Promise<ReconciliationReport>;
  reconcileSurfaces(): Promise<ReconciliationReport>;
  reconcileWorkspaces(): Promise<ReconciliationReport>;
  reconcileTasks(): Promise<ReconciliationReport>;
}

/**
 * Structured report for one reconciliation pass. Each top-level field maps to
 * one of the seven §8.6 conditions; conditions with no findings come back empty.
 *
 * The report is intentionally generic across the four reconcile methods — callers
 * read only the field(s) relevant to the pass they invoked. `reconciledAt` and
 * `projectId` always populate.
 */
export interface ReconciliationReport {
  /** ISO timestamp of when the pass ran. */
  reconciledAt: string;
  /** Project the pass scoped to (the orchestrator's single project). */
  projectId: ProjectId;

  // --- Agents (reconcileAgents) ---------------------------------------
  /** (1) Registered agents with no live connection. */
  agentsWithNoConnection: AgentId[];
  /** (2) Agents whose connection is still "live" by status but whose identity/heartbeat has expired. */
  connectionsWithExpiredIdentity: AgentId[];

  // --- Surfaces (reconcileSurfaces) -----------------------------------
  /** (3) cmux surfaces the broker expected to be alive but are missing (pane manually closed). */
  closedSurfaces: SurfaceId[];
  /** (4) Live Pi runtime sessions (processes) with no corresponding registered agent. */
  orphanProcesses: SessionId[];
  /** (3b) cmux surfaces still present but orphaned (no live agent references them — e.g. the runtime failed leaving a pane behind). */
  orphanSurfaces: SurfaceId[];

  // --- Tasks (reconcileTasks) -----------------------------------------
  /** (5) Active tasks whose assigned agent disappeared. */
  tasksWithoutAgent: TaskId[];
  /** (7) Orchestrator leases that have passed their TTL and are stale. */
  staleLeases: LeaseId[];

  // --- Workspaces (reconcileWorkspaces) -------------------------------
  /** (6) Worktrees still allocated but unused after their agent terminated. */
  unusedWorktrees: WorkspaceId[];
}

/** Build an empty report for the given project + time (every condition empty). */
export function emptyReconciliationReport(
  projectId: ProjectId,
  reconciledAt: string,
): ReconciliationReport {
  return {
    reconciledAt,
    projectId,
    agentsWithNoConnection: [],
    connectionsWithExpiredIdentity: [],
    closedSurfaces: [],
    orphanProcesses: [],
    orphanSurfaces: [],
    tasksWithoutAgent: [],
    staleLeases: [],
    unusedWorktrees: [],
  };
}
