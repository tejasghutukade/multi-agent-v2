import type { DatabaseSync } from "node:sqlite";

import type { OrchestratorLease } from "@contracts/leases";
import { parseAgentId, parseInstanceId, parseLeaseId, parseProjectId } from "@contracts/ids";
import type { LeaseRepository } from "@contracts/ports/lease-repository";

interface LeaseRow {
  lease_id: string;
  project_id: string;
  agent_id: string;
  instance_id: string;
  fencing_token: number;
  expires_at: string;
}

function rowToLease(row: LeaseRow): OrchestratorLease {
  return {
    leaseId: parseLeaseId(row.lease_id),
    projectId: parseProjectId(row.project_id),
    agentId: parseAgentId(row.agent_id),
    instanceId: parseInstanceId(row.instance_id),
    fencingToken: row.fencing_token,
    expiresAt: row.expires_at,
  };
}

export class SqliteLeaseRepository implements LeaseRepository {
  constructor(private readonly db: DatabaseSync) {}

  async save(lease: OrchestratorLease): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO leases (lease_id, project_id, agent_id, instance_id, fencing_token, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(lease_id) DO UPDATE SET
          project_id = excluded.project_id,
          agent_id = excluded.agent_id,
          instance_id = excluded.instance_id,
          fencing_token = excluded.fencing_token,
          expires_at = excluded.expires_at`,
      )
      .run(
        lease.leaseId,
        lease.projectId,
        lease.agentId,
        lease.instanceId,
        lease.fencingToken,
        lease.expiresAt,
      );
  }

  async findActiveByProject(
    projectId: OrchestratorLease["projectId"],
  ): Promise<OrchestratorLease | null> {
    const row = this.db
      .prepare(`SELECT * FROM leases WHERE project_id = ? ORDER BY fencing_token DESC LIMIT 1`)
      .get(projectId) as unknown as LeaseRow | undefined;
    return row ? rowToLease(row) : null;
  }

  async findById(leaseId: OrchestratorLease["leaseId"]): Promise<OrchestratorLease | null> {
    const row = this.db
      .prepare(`SELECT * FROM leases WHERE lease_id = ?`)
      .get(leaseId) as unknown as LeaseRow | undefined;
    return row ? rowToLease(row) : null;
  }

  async remove(leaseId: OrchestratorLease["leaseId"]): Promise<void> {
    this.db.prepare(`DELETE FROM leases WHERE lease_id = ?`).run(leaseId);
  }

  /**
   * Runs `fn` atomically. BEGIN IMMEDIATE acquires the write lock at the start
   * so concurrent acquire/renew/takeover calls from other connections are
   * serialized (they queue behind busy_timeout). The lease FSM in the service
   * performs its read-modify-write entirely inside this transaction, which is
   * the CAS that prevents two orchestrator instances from both winning a lease.
   */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = await fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      // A blocked BEGIN IMMEDIATE (busy_timeout exceeded) leaves no transaction
      // open, so ROLLBACK may throw — swallow it and surface the original error.
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // No transaction was active; nothing to roll back.
      }
      throw error;
    }
  }
}
