import type { AuditLogger, EventHandler, Unsubscribe } from "@contracts/ports/audit-logger";
import type { SystemEvent } from "@contracts/events";

export class RecordingAuditLogger implements AuditLogger {
  private readonly events: SystemEvent[] = [];
  private readonly handlers = new Set<EventHandler>();

  async record(event: SystemEvent): Promise<void> {
    this.events.push(event);
    // Notify live subscribers after the event is durably stored (M6R-5).
    for (const handler of this.handlers) {
      try {
        handler(event);
      } catch {
        // A faulty subscriber must not break event recording for others.
      }
    }
  }

  async recordMany(events: SystemEvent[]): Promise<void> {
    for (const event of events) await this.record(event);
  }

  recorded(): readonly SystemEvent[] {
    return this.events;
  }

  count(): number {
    return this.events.length;
  }

  clear(): void {
    this.events.length = 0;
  }

  /** M6R-5: register a live subscriber for every recorded event. */
  subscribe(handler: EventHandler): Unsubscribe {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}
