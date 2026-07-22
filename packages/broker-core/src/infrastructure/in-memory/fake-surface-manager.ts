import type { ProjectId, SurfaceId } from "@contracts/ids";
import { parseSurfaceId } from "@contracts/ids";
import type { SurfaceKey } from "@contracts/ports/surface-backend";
import type {
  CreateSurfaceRequest,
  SurfaceHandle,
  SurfaceManager,
  SurfaceReconciliation,
} from "@contracts/ports/surface-manager";
import type { IdGenerator } from "@contracts/ports/id-generator";

export class FakeSurfaceManager implements SurfaceManager {
  private readonly surfaces = new Map<string, SurfaceHandle>();

  constructor(private readonly ids: IdGenerator) {}

  async create(input: CreateSurfaceRequest): Promise<SurfaceHandle> {
    const handle: SurfaceHandle = {
      surfaceId: parseSurfaceId(this.ids.generate("surf")),
      title: input.title,
    };
    this.surfaces.set(handle.surfaceId, handle);
    return { ...handle };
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
    return [...this.surfaces.values()].map((surface) => ({ ...surface }));
  }

  /**
   * M5-4 (§20.3 step 6): reconcile expected surfaces against the fake's
   * current set. Surfaces present in the map are `present`; any expected
   * surface that was never created (or was closed) is `missing`.
   */
  async reconcile(_projectId: ProjectId, expected: SurfaceId[]): Promise<SurfaceReconciliation> {
    const present: SurfaceId[] = [];
    const missing: SurfaceId[] = [];
    for (const surfaceId of expected) {
      if (this.surfaces.has(surfaceId)) present.push(surfaceId);
      else missing.push(surfaceId);
    }
    return { present, missing };
  }

  async sendInput(_surfaceId: SurfaceId, _text: string): Promise<void> {}

  async sendKey(_surfaceId: SurfaceId, _key: SurfaceKey): Promise<void> {}

  async runCommand(_surfaceId: SurfaceId, _command: string): Promise<void> {}

  createdCount(): number {
    return this.surfaces.size;
  }
}
