import type { Clock } from "@contracts/ports/clock";

export class SystemClock implements Clock {
  now(): string {
    return new Date().toISOString();
  }
}
