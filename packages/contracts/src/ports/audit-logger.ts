import type { SystemEvent } from "../events";
import type { Unsubscribe } from "./pi-runtime-adapter";

/** Handle invoked for every recorded event; returned by {@link AuditLogger.subscribe}. */
export type EventHandler = (event: SystemEvent) => void;

export type { Unsubscribe };

export interface AuditLogger {
  record(event: SystemEvent): Promise<void>;
  recordMany(events: SystemEvent[]): Promise<void>;
  recorded(): readonly SystemEvent[];
  /**
   * M6R-5: register a live subscriber for every recorded event. The handler is
   * invoked synchronously as each event is recorded (after it is stored). Returns
   * an unsubscribe function. Backward-compatible: existing call sites that only
   * record/inspect need not subscribe.
   */
  subscribe(handler: EventHandler): Unsubscribe;
}
