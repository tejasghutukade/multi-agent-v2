import type { SurfaceId } from "@contracts/ids";
import type { SurfaceManager } from "@contracts/ports/surface-manager";

function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Thin launcher: prepends MA2_* identity env onto a persona-built pi command
 * and types it into an existing surface. Does not assemble tools/skills/flags.
 */
export class ProcessPiLauncher {
  constructor(private readonly surfaces: SurfaceManager) {}

  async runOnSurface(
    surfaceId: SurfaceId,
    env: Record<string, string>,
    command: string,
    cwd?: string,
  ): Promise<void> {
    await sleep(300);
    if (!(await this.surfaces.exists(surfaceId))) {
      throw new Error(`surface ${String(surfaceId)} does not exist`);
    }
    const envPrefix = Object.entries(env)
      .map(([key, value]) => `${key}=${shq(value)}`)
      .join(" ");
    const body = `${envPrefix} ${command}`.trim();
    const line = cwd ? `cd ${shq(cwd)} && ${body}` : body;
    await this.surfaces.runCommand(surfaceId, line);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { shq };
