import type {
  RuntimeDelivery,
  RuntimeEvent,
  RuntimeEventHandler,
  RuntimeHandle,
  ResolvedLaunchConfig,
  Unsubscribe,
  PiRuntimeAdapter as PiRuntimeAdapterPort,
} from "@contracts/ports/pi-runtime-adapter";
import { type SessionId } from "@contracts/ids";
import type { PiCli } from "./pi-cli";
import { SafePiCli } from "./pi-cli";

export class PiRuntimeAdapter implements PiRuntimeAdapterPort {
  private readonly handlers = new Set<RuntimeEventHandler>();
  private readonly liveSessions = new Set<SessionId>();

  constructor(private readonly cli: PiCli = new SafePiCli()) {}

  async launch(input: ResolvedLaunchConfig): Promise<RuntimeHandle> {
    const { sessionId } = await this.cli.launch(input);
    this.liveSessions.add(sessionId);
    this.emit({ sessionId, type: "sessionStarted", payload: { agentId: input.agentId } });
    return { sessionId };
  }

  async deliver(input: RuntimeDelivery): Promise<void> {
    await this.cli.deliver(input);
    this.emit({
      sessionId: input.sessionId,
      type: "messageDelivered",
      payload: { messageId: input.messageId },
    });
  }

  async shutdown(sessionId: SessionId): Promise<void> {
    await this.cli.shutdown(sessionId);
    this.liveSessions.delete(sessionId);
    this.emit({ sessionId, type: "sessionStopped", payload: {} });
  }

  async abort(sessionId: SessionId): Promise<void> {
    await this.cli.abort(sessionId);
    this.liveSessions.delete(sessionId);
    this.emit({ sessionId, type: "sessionAborted", payload: {} });
  }

  /** M5-5 (§8.6): report the Pi sessions this runtime adapter currently tracks as live. */
  async listSessions(): Promise<SessionId[]> {
    return [...this.liveSessions];
  }

  subscribe(handler: RuntimeEventHandler): Unsubscribe {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  private emit(event: RuntimeEvent): void {
    for (const handler of this.handlers) handler(event);
  }
}
