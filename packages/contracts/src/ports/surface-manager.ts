import type { ProjectId, SurfaceId } from "../ids";
import type { SurfaceKey } from "./surface-backend";

export interface CreateSurfaceRequest {
  projectId: ProjectId;
  title: string;
  direction?: "left" | "right" | "up" | "down";
  /** Split relative to this surface (e.g. orchestrator pane). */
  relativeTo?: SurfaceId;
  /** Working directory to open the pane in (e.g. an isolated worktree path). */
  cwd?: string;
}

export interface SurfaceHandle {
  surfaceId: SurfaceId;
  title: string;
}

/**
 * Result of reconciling the cmux surfaces the broker expects to be alive
 * against what the cmux process actually reports after a broker restart
 * (blueprint §20.3 step 6). Surfaces tracked for live agents but absent from
 * the running cmux process are `missing` (the pane/process died with the old
 * broker) and must be re-created when the agent reconnects; `present` are
 * still live and need no action.
 */
export interface SurfaceReconciliation {
  /** Surfaces tracked for live agents that are still present in cmux. */
  present: SurfaceId[];
  /** Surfaces tracked for live agents but missing from the cmux process. */
  missing: SurfaceId[];
}

export interface SurfaceManager {
  create(input: CreateSurfaceRequest): Promise<SurfaceHandle>;
  close(surfaceId: SurfaceId): Promise<void>;
  /** Set the visible tab/pane title (e.g. agent identity). */
  rename(surfaceId: SurfaceId, title: string): Promise<void>;
  exists(surfaceId: SurfaceId): Promise<boolean>;
  list(projectId: ProjectId): Promise<SurfaceHandle[]>;
  /**
   * M5-4 (§20.3 step 6): reconcile the surfaces the broker expects to be alive
   * (the `expected` surface ids, typically the live agents' surface ids) against
   * the surfaces the cmux process actually reports after a restart. Returns
   * which expected surfaces are still present and which are missing.
   */
  reconcile(projectId: ProjectId, expected: SurfaceId[]): Promise<SurfaceReconciliation>;
  sendInput(surfaceId: SurfaceId, text: string): Promise<void>;
  sendKey(surfaceId: SurfaceId, key: SurfaceKey): Promise<void>;
  runCommand(surfaceId: SurfaceId, command: string): Promise<void>;
}
