import { createHash, type Hash } from "node:crypto";

/** Compute the deterministic sha256 hex digest of a UTF-8 string or buffer. */
export function sha256(content: string | Buffer): string {
  const hasher: Hash = createHash("sha256");
  hasher.update(content);
  return hasher.digest("hex");
}
