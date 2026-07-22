import type { ProjectId, SurfaceId } from "@contracts/ids";
import type { SurfaceBackend, SurfaceKey } from "@contracts/ports/surface-backend";
import type {
  CreateSurfaceRequest,
  SurfaceHandle,
  SurfaceManager,
  SurfaceReconciliation,
} from "@contracts/ports/surface-manager";

export class DelegatingSurfaceManager implements SurfaceManager {
  constructor(private readonly backend: SurfaceBackend) {}

  create(input: CreateSurfaceRequest): Promise<SurfaceHandle> {
    return this.backend.create(input);
  }

  close(surfaceId: SurfaceId): Promise<void> {
    return this.backend.close(surfaceId);
  }

  rename(surfaceId: SurfaceId, title: string): Promise<void> {
    return this.backend.rename(surfaceId, title);
  }

  exists(surfaceId: SurfaceId): Promise<boolean> {
    return this.backend.exists(surfaceId);
  }

  list(projectId: ProjectId): Promise<SurfaceHandle[]> {
    return this.backend.list(projectId);
  }

  reconcile(projectId: ProjectId, expected: SurfaceId[]): Promise<SurfaceReconciliation> {
    return this.backend.reconcile(projectId, expected);
  }

  sendInput(surfaceId: SurfaceId, text: string): Promise<void> {
    return this.backend.sendInput(surfaceId, text);
  }

  sendKey(surfaceId: SurfaceId, key: SurfaceKey): Promise<void> {
    return this.backend.sendKey(surfaceId, key);
  }

  runCommand(surfaceId: SurfaceId, command: string): Promise<void> {
    return this.backend.runCommand(surfaceId, command);
  }
}
