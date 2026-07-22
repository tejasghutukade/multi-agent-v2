import type { OrchestratorLease } from "@contracts/leases";
import { ORCHESTRATOR_LEASE_RENEWAL_DEFAULT_MS } from "@contracts/leases";
import type { LeaseService } from "@contracts/ports/lease";
import {
  InstanceMismatchError,
  InvalidFencingTokenError,
  OrchestratorLeaseExpiredError,
} from "@contracts/errors";

export interface LeaseRenewalLoopOptions {
  intervalMs?: number;
  onStale?: (lastLease: OrchestratorLease) => void;
}

/**
 * Keeps an orchestrator's lease alive by renewing it on an interval. Renewal
 * extends `expiresAt` WITHOUT advancing the fencing token (the token is an
 * ownership epoch that changes only on acquire/takeover), so a healthy holder
 * keeps a stable token. If the lease expired or was superseded (another
 * orchestrator took over after a crash), the loop stops and reports the lease
 * as stale so the orchestrator can stand down.
 */
export class LeaseRenewalLoop {
  private timer: ReturnType<typeof setInterval> | null = null;
  private current: OrchestratorLease | null = null;
  private stale = false;

  constructor(
    private readonly leases: LeaseService,
    private readonly options: LeaseRenewalLoopOptions = {},
  ) {}

  get isActive(): boolean {
    return this.timer !== null;
  }

  get isStale(): boolean {
    return this.stale;
  }

  get currentLease(): OrchestratorLease | null {
    return this.current;
  }

  start(lease: OrchestratorLease, intervalMs: number = this.options.intervalMs ?? ORCHESTRATOR_LEASE_RENEWAL_DEFAULT_MS): void {
    this.current = lease;
    this.stale = false;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    // Do not keep the process alive solely to renew the lease.
    if (this.timer && typeof (this.timer as { unref?: () => void }).unref === "function") {
      (this.timer as { unref: () => void }).unref();
    }
  }

  /** Performs a single renewal. Safe to call directly (e.g. in tests). */
  async tick(): Promise<void> {
    if (!this.current || this.stale) return;
    try {
      // Renewal extends the TTL but keeps the fencing token (epoch) stable.
      this.current = await this.leases.renew(
        this.current.leaseId,
        this.current.fencingToken,
        this.current.instanceId,
      );
    } catch (error) {
      if (
        error instanceof OrchestratorLeaseExpiredError ||
        error instanceof InvalidFencingTokenError ||
        error instanceof InstanceMismatchError
      ) {
        this.stale = true;
        this.stop();
        this.options.onStale?.(this.current);
      } else {
        throw error;
      }
    }
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
