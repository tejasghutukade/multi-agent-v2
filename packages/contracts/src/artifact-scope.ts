import { relative, isAbsolute, resolve } from "node:path";

import { ArtifactScopeViolationError } from "./errors";
import type { ArtifactRecord } from "./artifacts";
import type { ArtifactStore, CleanArtifactsInput, MarkPartialInput, RecordArtifactInput } from "./ports/artifact-store";
import type { AuditLogger } from "./ports/audit-logger";
import type { Clock } from "./ports/clock";
import type { IdGenerator } from "./ports/id-generator";
import type { SystemEvent } from "./events";
import { EventType } from "./events";

/**
 * M4-5 (blueprint §27): an agent may write artifacts ONLY to its own per-project
 * artifact directory. This module enforces that at the artifact-record layer:
 *
 * - `isWithinArtifactScope(root, path)` is a pure prefix check (best-effort at the
 *   store layer — it does NOT sandbox the filesystem, so it is a policy guard, not
 *   a hard OS boundary).
 * - `ScopedArtifactStore` wraps a delegate `ArtifactStore`. On `recordArtifact` it
 *   resolves the project's artifact root (via M4-0's `artifactRoot`) and rejects any
 *   `input.path` outside that root with a clear `ArtifactScopeViolationError`, while
 *   audit-logging the attempt as a violation. In-scope writes delegate unchanged.
 */

/**
 * True when `path` resolves to a location strictly inside `root`.
 * Uses a normalized relative path so `.`, `..`, symlink-adjacent, and absolute
 * variants are compared by resolved location, not string prefix alone.
 */
export function isWithinArtifactScope(root: string, path: string): boolean {
  const base = isAbsolute(root) ? root : resolve(root);
  const target = isAbsolute(path) ? path : resolve(base, path);
  const rel = relative(base, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export interface ArtifactScopeResolver {
  /** Resolve the per-project artifact directory (M4-0). Null/undefined => unknown project. */
  artifactRoot(projectId: string): Promise<string | null>;
}

export interface ScopedArtifactStoreOptions {
  /** Resolves the project's artifact root at record time (so renames are reflected). */
  resolver: ArtifactScopeResolver;
  /** Audit sink for every rejected out-of-scope write. */
  audit: AuditLogger;
  /** Clock + id generator for the audit violation event. */
  clock: Clock;
  ids: IdGenerator;
}

/**
 * Decorator that confines artifact writes to the producing project's artifact
 * directory. Rejects out-of-scope `recordArtifact` calls and audit-logs them; it
 * never crashes the agent merely for attempting an out-of-scope write, and it never
 * falsely rejects an in-scope path.
 */
export class ScopedArtifactStore implements ArtifactStore {
  constructor(
    private readonly delegate: ArtifactStore,
    private readonly opts: ScopedArtifactStoreOptions,
  ) {}

  create(input: Parameters<ArtifactStore["create"]>[0]): ReturnType<ArtifactStore["create"]> {
    return this.delegate.create(input);
  }

  get(artifactId: Parameters<ArtifactStore["get"]>[0]): ReturnType<ArtifactStore["get"]> {
    return this.delegate.get(artifactId);
  }

  listByTask(taskId: Parameters<ArtifactStore["listByTask"]>[0]): ReturnType<ArtifactStore["listByTask"]> {
    return this.delegate.listByTask(taskId);
  }

  findExisting(taskId: Parameters<ArtifactStore["findExisting"]>[0]): ReturnType<ArtifactStore["findExisting"]> {
    return this.delegate.findExisting(taskId);
  }

  hasArtifacts(
    taskId: Parameters<ArtifactStore["hasArtifacts"]>[0],
    expectedTypes?: Parameters<ArtifactStore["hasArtifacts"]>[1],
  ): ReturnType<ArtifactStore["hasArtifacts"]> {
    return this.delegate.hasArtifacts(taskId, expectedTypes);
  }

  getManifest(
    selector: Parameters<ArtifactStore["getManifest"]>[0],
  ): ReturnType<ArtifactStore["getManifest"]> {
    return this.delegate.getManifest(selector);
  }

  /** M4-4: label a run's artifacts `partial` (delegated; no scope restriction). */
  markPartial(input: MarkPartialInput): ReturnType<ArtifactStore["markPartial"]> {
    return this.delegate.markPartial(input);
  }

  /** M4-4: explicit, opt-in removal of artifacts (delegated; no scope restriction). */
  cleanArtifacts(input: CleanArtifactsInput): ReturnType<ArtifactStore["cleanArtifacts"]> {
    return this.delegate.cleanArtifacts(input);
  }

  /** Enforce the write scope, then delegate; audit-log and reject out-of-scope writes. */
  async recordArtifact(input: RecordArtifactInput): Promise<ArtifactRecord> {
    const record = await this.delegate.get(input.artifactId);
    if (!record) throw new Error(`unknown artifact: ${input.artifactId}`);

    const root = await this.opts.resolver.artifactRoot(record.projectId);
    if (root !== null && !isWithinArtifactScope(root, input.path)) {
      const violation = new ArtifactScopeViolationError(record.projectId, root, input.path);
      const event: SystemEvent = {
        eventId: this.opts.ids.generate("evt"),
        sequence: 0,
        projectId: record.projectId as SystemEvent["projectId"],
        agentId: record.producerAgentId,
        taskId: record.taskId,
        type: EventType.ArtifactScopeViolation,
        payload: {
          artifactId: record.artifactId,
          attemptedPath: input.path,
          artifactRoot: root,
          reason: violation.message,
        },
        occurredAt: this.opts.clock.now(),
      };
      await this.opts.audit.record(event);
      throw violation;
    }

    return this.delegate.recordArtifact(input);
  }
}
