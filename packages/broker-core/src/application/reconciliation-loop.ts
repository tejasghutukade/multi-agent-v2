import type { AgentId, InstanceId, ProjectId } from "@contracts/ids";
import type { OrchestratorAuth } from "@contracts/leases";
import type { ReconciliationReport } from "@contracts/reconciler";
import type { BrokerClient } from "@contracts/ports/broker-client";
import type { LeaseService } from "@contracts/ports/lease";
import type { AuditLogger } from "@contracts/ports/audit-logger";

/**
 * M5-5 (blueprint §8.6) periodic reconciliation loop.
 *
 * Runs the §8.6 Reconciler on a configurable interval (default 30s). Each tick
 * acquires the current orchestrator lease credentials and invokes the
 * privileged {@link BrokerClient.reconcile}, so the pass is fenced by the
 * active orchestrator lease (M5-7). The timer is unref'd so it never blocks
 * process exit.
 *
 * Reconciliation also runs once on broker restart via {@link Broker.recover}
 * (M5-4 §20.3), but the loop keeps state honest between restarts.
 */
export interface ReconciliationLoopOptions {
  broker: BrokerClient;
  lease: LeaseService;
  audit: AuditLogger;
  projectId: ProjectId;
  orchestratorId: AgentId;
  instanceId: InstanceId;
  /** Interval between reconciliation passes (ms). Default 30_000. */
  intervalMs?: number;
}

export class ReconciliationLoop {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: ReconciliationLoopOptions) {}

  private get intervalMs(): number {
    return this.options.intervalMs ?? 30_000;
  }

  /** Run a single reconciliation pass using the current lease credentials. */
  async tick(): Promise<ReconciliationReport | null> {
    const lease = await this.options.lease.getCurrentLease(this.options.projectId);
    if (!lease) return null;
    const auth: OrchestratorAuth = {
      projectId: this.options.projectId,
      holderAgentId: this.options.orchestratorId,
      holderInstanceId: this.options.instanceId,
      fencingToken: lease.fencingToken,
    };
    return this.options.broker.reconcile(auth);
  }

  /** Begin periodic reconciliation. No-op if already running. */
  start(): void {
    if (this.timer) return;
    // Fire an initial pass shortly after start so drift is caught promptly,
    // then continue on the interval.
    const initial = setTimeout(() => {
      void this.tick().catch(() => undefined);
    }, Math.min(1000, this.intervalMs));
    initial.unref?.();
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
