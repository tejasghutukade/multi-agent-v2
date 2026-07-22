import { randomUUID } from "node:crypto";

import type { IdGenerator } from "@contracts/ports/id-generator";

export class RandomIdGenerator implements IdGenerator {
  generate(prefix: string): string {
    const clean = prefix.replace(/[^a-zA-Z0-9_-]/g, "");
    return `${clean}-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  }
}
