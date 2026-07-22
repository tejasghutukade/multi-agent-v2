import type { AgentRegistry } from "@contracts/ports/agent-registry";
import type { Clock } from "@contracts/ports/clock";
import type { AgentStatus } from "@contracts/agents";

/** Terminal states are never reinterpreted by the heartbeat monitor. */
const TERMINAL: ReadonlySet<AgentStatus> = new Set<AgentStatus>(["terminated", "failed"]);

/**
 * Heartbeat-driven liveness monitor (M2.6).
 *
 * Agents are expected to heartbeat periodically while connected. Any live
 * agent whose last heartbeat is older than `timeoutMs` is presumed to have
 * dropped its connection and is marked `disconnected`. A later heartbeat
 * revives the agent (see Broker.heartbeat).
 */
export class HeartbeatMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly registry: AgentRegistry,
    private readonly clock: Clock,
    private readonly timeoutMs: number,
  ) {}

  /** Scan all agents and mark stale live connections as `disconnected`. */
  async tick(): Promise<void> {
    const nowMs = Date.parse(this.clock.now());
    const agents = await this.registry.list();
    for (const agent of agents) {
      if (TERMINAL.has(agent.status) || agent.status === "disconnected") continue;
      // Use the heartbeat if present, else fall back to creation time.
      const last = agent.lastHeartbeatAt ?? agent.createdAt;
      const lastMs = Date.parse(last);
      if (Number.isNaN(lastMs)) continue;
      if (nowMs - lastMs > this.timeoutMs) {
        await this.registry.updateStatus(agent.agentId, "disconnected");
      }
    }
  }

  /** Begin periodic scanning. The timer is unref'd so it never blocks exit. */
  start(intervalMs: number = Math.max(500, Math.floor(this.timeoutMs / 2))): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
