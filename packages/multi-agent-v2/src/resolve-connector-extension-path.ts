/**
 * Resolve the absolute path to the specialist connector for specialist spawn.
 *
 * Used by the daemon when starting the broker so ProcessPiCli can pass
 * `--extension <path>` without requiring a copy under
 * `<project>/.pi/extensions/multi-agent-v2` (works with `pi install -l`).
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Package root: parent of `src/` in dev, parent of `dist/` when bundled. */
export function extensionPackageRoot(fromUrl: string = import.meta.url): string {
  return resolve(dirname(fileURLToPath(fromUrl)), "..");
}

/**
 * Resolve the personas YAML directory for broker seed.
 * Prefer package-root `personas/` (link install / monorepo), then
 * `dist/personas/` (copied on build for `pi install` dist-only copies).
 */
export function resolvePersonasDir(
  packageRoot: string = extensionPackageRoot(),
): string | undefined {
  const candidates = [join(packageRoot, "personas"), join(packageRoot, "dist", "personas")];
  return candidates.find((path) => existsSync(path));
}

/**
 * Resolution order:
 * 1. MA2_CONNECTOR_EXT if set and exists on disk
 * 2. `<packageRoot>/dist/connector/index.js` (built package)
 * 3. undefined — caller skips env; ProcessPiCli keeps copy-install fallback
 */
export function resolveConnectorExtensionPath(
  packageRoot: string = extensionPackageRoot(),
): string | undefined {
  const fromEnv = process.env.MA2_CONNECTOR_EXT;
  if (fromEnv && existsSync(fromEnv)) {
    return fromEnv;
  }
  const built = join(packageRoot, "dist", "connector", "index.js");
  if (existsSync(built)) {
    return built;
  }
  return undefined;
}
