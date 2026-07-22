import type { IdGenerator } from "@contracts/ports/id-generator";

export class DeterministicIdGenerator implements IdGenerator {
  private counter = 0;

  constructor(private readonly seed = "id") {}

  generate(prefix?: string): string {
    this.counter += 1;
    const base = prefix ?? this.seed;
    return `${base}-${this.counter.toString().padStart(4, "0")}`;
  }
}
