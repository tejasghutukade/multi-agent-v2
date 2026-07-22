import type { SessionId } from "@contracts/ids";
import { parseSessionId } from "@contracts/ids";
import type {
  PiRuntimeAdapter,
  ResolvedLaunchConfig,
  RuntimeDelivery,
  RuntimeEvent,
  RuntimeEventHandler,
  RuntimeHandle,
  Unsubscribe,
} from "@contracts/ports/pi-runtime-adapter";
import type { IdGenerator } from "@contracts/ports/id-generator";

export class FakePiRuntimeAdapter implements PiRuntimeAdapter {
  private readonly handlers = new Set<RuntimeEventHandler>();
  private readonly sessions = new Map<SessionId, RuntimeHandle>();
  private readonly launches: ResolvedLaunchConfig[] = [];
  /** Sessions aborted (kill-signal) vs gracefully shut down, for assertions. */
  private readonly abortedSessions = new Set<string>();
  private readonly shutDownSessions = new Set<string>();

  constructor(private readonly ids: IdGenerator) {}

  async launch(input: ResolvedLaunchConfig): Promise<RuntimeHandle> {
    this.launches.push(input);
    const handle: RuntimeHandle = {
      sessionId: parseSessionId(this.ids.generate("sess")),
    };
    this.sessions.set(handle.sessionId, handle);
    return { ...handle };
  }

  async deliver(input: RuntimeDelivery): Promise<void> {
    if (!this.sessions.has(input.sessionId)) {
      throw new Error(`delivery to unknown session ${input.sessionId}`);
    }
  }

  async shutdown(sessionId: SessionId): Promise<void> {
    this.sessions.delete(sessionId);
    this.shutDownSessions.add(sessionId);
  }

  async abort(sessionId: SessionId): Promise<void> {
    this.sessions.delete(sessionId);
    this.abortedSessions.add(sessionId);
  }

  subscribe(handler: RuntimeEventHandler): Unsubscribe {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** M5-5 (§8.6): report the sessions the fake runtime still considers alive. */
  async listSessions(): Promise<SessionId[]> {
    return [...this.sessions.keys()];
  }

  isLaunched(sessionId: SessionId): boolean {
    return this.sessions.has(sessionId);
  }

  wasAborted(sessionId: SessionId): boolean {
    return this.abortedSessions.has(sessionId);
  }

  wasShutDown(sessionId: SessionId): boolean {
    return this.shutDownSessions.has(sessionId);
  }

  launchedConfigs(): readonly ResolvedLaunchConfig[] {
    return this.launches;
  }

  emit(event: RuntimeEvent): void {
    for (const handler of this.handlers) {
      handler(event);
    }
  }
}
