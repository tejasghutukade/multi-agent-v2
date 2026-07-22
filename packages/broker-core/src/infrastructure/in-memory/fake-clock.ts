import type { Clock } from "@contracts/ports/clock";

export class FakeClock implements Clock {
  private currentTime: string;

  constructor(initial: string = "2024-01-01T00:00:00.000Z") {
    this.currentTime = initial;
  }

  now(): string {
    return this.currentTime;
  }

  setCurrent(value: string): void {
    this.currentTime = value;
  }

  advance(ms: number): void {
    const next = new Date(new Date(this.currentTime).getTime() + ms).toISOString();
    this.currentTime = next;
  }
}
