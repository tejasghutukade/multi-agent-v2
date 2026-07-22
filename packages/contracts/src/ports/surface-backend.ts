import type { ProjectId, SurfaceId } from "../ids";
import type {
  CreateSurfaceRequest,
  SurfaceHandle,
  SurfaceReconciliation,
} from "./surface-manager";

/** Keys a surface backend can inject into a live terminal pane. */
export type SurfaceKey = "enter" | "ctrl+c";

/**
 * Low-level terminal-surface driver (cmux, Warp, tmux, headless recorder, etc.).
 *
 * SurfaceManager sits above this port; broker-core depends only on
 * SurfaceManager + optional SurfaceBackend injection at the composition root.
 *
 * Control methods (`sendInput`, `sendKey`, `runCommand`) let the runtime
 * launch a process inside a pane without knowing which multiplexer is used.
 */
export interface SurfaceBackend {
  create(input: CreateSurfaceRequest): Promise<SurfaceHandle>;
  close(surfaceId: SurfaceId): Promise<void>;
  /** Set the visible tab/pane title (e.g. agent identity). */
  rename(surfaceId: SurfaceId, title: string): Promise<void>;
  exists(surfaceId: SurfaceId): Promise<boolean>;
  list(projectId: ProjectId): Promise<SurfaceHandle[]>;
  reconcile(projectId: ProjectId, expected: SurfaceId[]): Promise<SurfaceReconciliation>;
  /** Type literal text into the surface (does not press enter). */
  sendInput(surfaceId: SurfaceId, text: string): Promise<void>;
  /** Inject a key chord into the surface. */
  sendKey(surfaceId: SurfaceId, key: SurfaceKey): Promise<void>;
  /** Type a shell command and submit it (typically sendInput + enter). */
  runCommand(surfaceId: SurfaceId, command: string): Promise<void>;
}
