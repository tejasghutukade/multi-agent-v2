import { parseSurfaceId, type ProjectId, type SurfaceId } from "@contracts/ids";
import type { SurfaceBackend, SurfaceKey } from "@contracts/ports/surface-backend";
import type {
  CreateSurfaceRequest,
  SurfaceHandle,
  SurfaceReconciliation,
} from "@contracts/ports/surface-manager";

/**
 * In-memory surface backend for tests and SAFE-mode broker runs.
 * Never talks to a real terminal multiplexer.
 */
export class SafeSurfaceBackend implements SurfaceBackend {
  private readonly surfaces = new Map<string, SurfaceHandle>();
  readonly transcript: Array<{
    surfaceId: SurfaceId;
    action: "input" | "key";
    value: string;
  }> = [];

  async create(input: CreateSurfaceRequest): Promise<SurfaceHandle> {
    const surfaceId = parseSurfaceId(`safe-${input.projectId}-${input.title}`);
    const handle: SurfaceHandle = { surfaceId, title: input.title };
    this.surfaces.set(surfaceId, handle);
    return handle;
  }

  async close(surfaceId: SurfaceId): Promise<void> {
    this.surfaces.delete(surfaceId);
  }

  async rename(surfaceId: SurfaceId, title: string): Promise<void> {
    const existing = this.surfaces.get(surfaceId);
    if (existing) this.surfaces.set(surfaceId, { ...existing, title });
  }

  async exists(surfaceId: SurfaceId): Promise<boolean> {
    return this.surfaces.has(surfaceId);
  }

  async list(_projectId: ProjectId): Promise<SurfaceHandle[]> {
    return [...this.surfaces.values()];
  }

  async reconcile(_projectId: ProjectId, expected: SurfaceId[]): Promise<SurfaceReconciliation> {
    const present: SurfaceId[] = [];
    const missing: SurfaceId[] = [];
    for (const surfaceId of expected) {
      if (this.surfaces.has(surfaceId)) present.push(surfaceId);
      else missing.push(surfaceId);
    }
    return { present, missing };
  }

  async sendInput(surfaceId: SurfaceId, text: string): Promise<void> {
    this.transcript.push({ surfaceId, action: "input", value: text });
  }

  async sendKey(surfaceId: SurfaceId, key: SurfaceKey): Promise<void> {
    this.transcript.push({ surfaceId, action: "key", value: key });
  }

  async runCommand(surfaceId: SurfaceId, command: string): Promise<void> {
    await this.sendInput(surfaceId, command);
    await this.sendKey(surfaceId, "enter");
  }
}
