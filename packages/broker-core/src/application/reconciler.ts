import type { AgentId, LeaseId, ProjectId, SessionId, SurfaceId, TaskId, WorkspaceId } from "@contracts/ids";
import type {
  ReconciliationReport,
  Reconciler,
} from "@contracts/reconciler";
import { emptyReconciliationReport } from "@contracts/reconciler";
import type { AgentRecord, AgentStatus } from "@contracts/agents";
import type { TaskStatus } from "@contracts/tasks";
import type { AgentRegistry } from "@contracts/ports/agent-registry";
import type { TaskManager } from "@contracts/ports/task-manager";
import type { WorkspaceManager } from "@contracts/ports/workspace-manager";
import type { SurfaceManager } from "@contracts/ports/surface-manager";
import type { PiRuntimeAdapter } from "@contracts/ports/pi-runtime-adapter";
import type { LeaseService } from "@contracts/ports/lease";
import type { Clock } from "@contracts/ports/clock";
import type { IdGenerator } from "@contracts/ports/id-generator";
import type { AuditLogger } from "@contracts/ports/audit-logger";
import type { SystemEvent } from "@contracts/events";

/**
 * M5-5 (blueprint §8.6) Reconciler.
 *
 * Compares broker state with external reality and detects all seven §8.6
 * drift conditions. Reconcile actions are deliberately safe and idempotent:
 * they FLAG and gently reconcile (mark an agent `disconnected`, mark a task
 * `orphaned`, preserve an orphaned worktree) but NEVER silently delete a
 * retained workspace or artifact (honoring the M4-4 retention contract). A
 * second pass over the same drifted state converges to the same report.
 */
export interface ReconcilerDependencies {
  projectId: ProjectId;
  registry: AgentRegistry;
  tasks: TaskManager;
  workspaces: WorkspaceManager;
  surfaces: SurfaceManager;
  runtime: PiRuntimeAdapter;
  lease: LeaseService;
  clock: Clock;
  ids: IdGenerator;
  audit: AuditLogger;
  /**
   * How long an agent's identity/heartbeat may go without renewal before its
   * still-"live" connection is considered expired (condition 2). Defaults to
   * the heartbeat timeout (should match the HeartbeatMonitor window).
   */
  identityExpiryMs?: number;
}

/** Statuses that imply the broker expects a live connection to exist. */
const EXPECTED_CONNECTED_STATUSES: ReadonlySet<AgentStatus> = new Set<AgentStatus>([
  "connecting",
  "ready",
  "idle",
  "working",
  "settling",
  "settled",
  "release-pending",
  "draining",
]);

/** Statuses in which an agent is considered fully alive (not yet terminal/disconnected). */
const LIVE_STATUSES: ReadonlySet<AgentStatus> = new Set<AgentStatus>([
  "allocated",
  "starting",
  "connecting",
  "ready",
  "idle",
  "working",
  "settling",
  "settled",
  "release-pending",
  "draining",
]);

/** Terminal states whose drift we never re-interpret. */
const TERMINAL_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set<AgentStatus>([
  "terminated",
  "failed",
]);

/** Task statuses that mean the task is in flight and expects a live agent. */
const ACTIVE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "assigned",
  "running",
  "blocked",
  "completing",
]);

export class ReconcilerImpl implements Reconciler {
  private readonly identityExpiryMs: number;

  constructor(private readonly deps: ReconcilerDependencies) {
    this.identityExpiryMs = deps.identityExpiryMs ?? 5000;
  }

  async reconcileAgents(): Promise<ReconciliationReport> {
    const now = this.deps.clock.now();
    const nowMs = Date.parse(now);
    const agents = await this.deps.registry.list({ projectId: this.deps.projectId });

    const agentsWithNoConnection: AgentId[] = [];
    const connectionsWithExpiredIdentity: AgentId[] = [];

    for (const agent of agents) {
      if (TERMINAL_AGENT_STATUSES.has(agent.status)) continue;

      // Condition 1: registered agent with no live connection.
      // Either the connection already dropped (disconnected) or the agent is in
      // a status that expects a connection yet has none.
      const noConnection =
        agent.status === "disconnected" ||
        (agent.connectionId === null && EXPECTED_CONNECTED_STATUSES.has(agent.status));
      if (noConnection) {
        agentsWithNoConnection.push(agent.agentId);
        // Idempotent reconcile: agents that are not already disconnected are
        // marked so, so a later pass converges to the same report.
        if (agent.status !== "disconnected") {
          await this.deps.registry.updateStatus(agent.agentId, "disconnected");
        }
        continue;
      }

      // Condition 2: connection still "live" by status but its identity/heartbeat expired.
      if (LIVE_STATUSES.has(agent.status) && agent.connectionId !== null) {
        const last = agent.lastHeartbeatAt ?? agent.createdAt;
        const lastMs = Date.parse(last);
        if (!Number.isNaN(lastMs) && nowMs - lastMs > this.identityExpiryMs) {
          connectionsWithExpiredIdentity.push(agent.agentId);
          // Idempotent: stale identity -> disconnected (same as the heartbeat monitor).
          await this.deps.registry.updateStatus(agent.agentId, "disconnected");
        }
      }
    }

    const report = emptyReconciliationReport(this.deps.projectId, now);
    report.agentsWithNoConnection = agentsWithNoConnection;
    report.connectionsWithExpiredIdentity = connectionsWithExpiredIdentity;
    await this.auditReport("reconcile.agents", {
      agentsWithNoConnection: agentsWithNoConnection.length,
      connectionsWithExpiredIdentity: connectionsWithExpiredIdentity.length,
    });
    return report;
  }

  async reconcileSurfaces(): Promise<ReconciliationReport> {
    const now = this.deps.clock.now();
    const agents = await this.deps.registry.list({ projectId: this.deps.projectId });

    // Condition 3: cmux surfaces the broker expected to be alive but are missing
    // (e.g. the pane was manually closed in the terminal).
    const expectedSurfaces: SurfaceId[] = [];
    const liveSessionIds = new Set<SessionId>();
    const referencedSurfaces = new Set<SurfaceId>();
    for (const agent of agents) {
      if (TERMINAL_AGENT_STATUSES.has(agent.status)) continue;
      if (agent.surfaceId) {
        expectedSurfaces.push(agent.surfaceId);
        referencedSurfaces.add(agent.surfaceId);
      }
      if (agent.sessionId) liveSessionIds.add(agent.sessionId);
    }
    const reconciliation = await this.deps.surfaces.reconcile(this.deps.projectId, expectedSurfaces);

    // Condition 3b: orphan cmux surfaces — surfaces still present in cmux but
    // that no live agent references (e.g. the runtime failed leaving a pane
    // behind, or a pane was spawned and its agent never registered). These are
    // the reverse of condition 3: the pane is alive, the process/agent is gone.
    const allLive = await this.deps.surfaces.list(this.deps.projectId);
    const orphanSurfaces: SurfaceId[] = [];
    for (const handle of allLive) {
      if (!referencedSurfaces.has(handle.surfaceId)) {
        orphanSurfaces.push(handle.surfaceId);
      }
    }

    // Condition 4: orphan Pi processes — runtime sessions still alive whose
    // agent has vanished (terminated/removed) or whose sessionId no longer
    // maps to a live agent.
    const liveSessions = await this.deps.runtime.listSessions();
    const orphanProcesses: SessionId[] = [];
    for (const sessionId of liveSessions) {
      if (!liveSessionIds.has(sessionId)) {
        orphanProcesses.push(sessionId);
      }
    }

    // M4-4 / §8.6: preserve a diagnostics snapshot BEFORE any compensated
    // cleanup so partial/dirty state stays discoverable. The reconcile actions
    // themselves are safe + idempotent (flag only; never delete retained
    // workspaces/artifacts), but we still record what we observed first.
    await this.auditReport("reconcile.surfaces", {
      closedSurfaces: reconciliation.missing.length,
      orphanSurfaces: orphanSurfaces.length,
      orphanProcesses: orphanProcesses.length,
      diagnostics: {
        expected: expectedSurfaces,
        present: reconciliation.present,
        missing: reconciliation.missing,
        orphanSurfaces,
        orphanProcesses,
      },
    });

    const report = emptyReconciliationReport(this.deps.projectId, now);
    report.closedSurfaces = reconciliation.missing;
    report.orphanSurfaces = orphanSurfaces;
    report.orphanProcesses = orphanProcesses;
    return report;
  }

  async reconcileWorkspaces(): Promise<ReconciliationReport> {
    const now = this.deps.clock.now();
    const agents = await this.deps.registry.list({ projectId: this.deps.projectId });
    const terminatedAgents = new Set<AgentId>(
      agents
        .filter((a) => TERMINAL_AGENT_STATUSES.has(a.status) || a.status === "disconnected")
        .map((a) => a.agentId),
    );
    const unknownAgents = new Set<AgentId>(
      agents.filter((a) => !terminatedAgents.has(a.agentId)).map((a) => a.agentId),
    );

    // External deletes: drop DB rows whose git-worktree path is gone on disk.
    try {
      await this.deps.workspaces.reconcileMissingPaths(this.deps.projectId);
    } catch {
      // Best-effort: disk/DB sync must not block the rest of workspace reconcile.
    }

    // Condition 6: unused worktree after termination. A worktree still allocated
    // (not preserved/released) whose owning agent has terminated/disconnected is
    // no longer in use. We preserve it (keep on disk, mark 'preserved') so the
    // partial/dirty work stays discoverable (M4-4) — never deleted.
    const workspaces = await this.deps.workspaces.list(this.deps.projectId);
    const unusedWorktrees: WorkspaceId[] = [];
    for (const workspace of workspaces) {
      // The owning agent is still alive if it is registered and not yet
      // terminated/disconnected.
      const agentAlive = unknownAgents.has(workspace.agentId);
      const unused =
        (workspace.status === "ready" || workspace.status === "allocating") && !agentAlive;
      if (unused) {
        unusedWorktrees.push(workspace.workspaceId);
        // Idempotent + safe: preserve keeps the worktree on disk. Already-preserved
        // workspaces are excluded by the status check above, so this converges.
        try {
          await this.deps.workspaces.preserveWorkspace(workspace.workspaceId);
        } catch {
          // Best-effort: a workspace already reclaimed must not block reconciliation.
        }
      }
    }

    const report = emptyReconciliationReport(this.deps.projectId, now);
    report.unusedWorktrees = unusedWorktrees;
    await this.auditReport("reconcile.workspaces", { unusedWorktrees: unusedWorktrees.length });
    return report;
  }

  async reconcileTasks(): Promise<ReconciliationReport> {
    const now = this.deps.clock.now();
    const agents = await this.deps.registry.list({ projectId: this.deps.projectId });
    const agentById = new Map<AgentId, AgentRecord>(agents.map((a) => [a.agentId, a]));

    // Condition 5: active task whose assigned agent disappeared.
    const tasks = await this.deps.tasks.list(this.deps.projectId);
    const tasksWithoutAgent: TaskId[] = [];
    for (const task of tasks) {
      if (!ACTIVE_TASK_STATUSES.has(task.status)) continue;
      const assigned = task.assignedAgentId;
      const agent = assigned ? agentById.get(assigned) : null;
      const agentGone =
        !agent || TERMINAL_AGENT_STATUSES.has(agent.status) || agent.status === "disconnected";
      if (agentGone) {
        tasksWithoutAgent.push(task.taskId);
        // Idempotent + safe: mark orphaned (skip already-final tasks).
        if (task.status !== "orphaned" && task.status !== "completed" && task.status !== "failed") {
          await this.deps.tasks.save({ ...task, status: "orphaned", updatedAt: now });
          await this.deps.audit.record(
            this.makeEvent(task.projectId, "task.orphaned", {
              agentId: assigned ?? null,
              taskId: task.taskId,
              reason: "agent_disappeared",
            }),
          );
        }
      }
    }

    // Condition 7: stale orchestrator lease.
    const lease = await this.deps.lease.getCurrentLease(this.deps.projectId);
    const staleLeases: LeaseId[] = [];
    if (lease && Date.parse(lease.expiresAt) <= Date.parse(now)) {
      staleLeases.push(lease.leaseId);
    }

    const report = emptyReconciliationReport(this.deps.projectId, now);
    report.tasksWithoutAgent = tasksWithoutAgent;
    report.staleLeases = staleLeases;
    await this.auditReport("reconcile.tasks", {
      tasksWithoutAgent: tasksWithoutAgent.length,
      staleLeases: staleLeases.length,
    });
    return report;
  }

  private async auditReport(kind: string, payload: Record<string, unknown>): Promise<void> {
    await this.deps.audit.record(
      this.makeEvent(this.deps.projectId, kind, payload),
    );
  }

  private makeEvent(
    projectId: ProjectId,
    type: string,
    payload: Record<string, unknown>,
  ): SystemEvent {
    return {
      eventId: this.deps.ids.generate("evt"),
      sequence: 0,
      projectId,
      type,
      payload,
      occurredAt: this.deps.clock.now(),
    };
  }
}
