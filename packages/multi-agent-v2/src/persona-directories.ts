/**
 * Resolve persona YAML directories for broker boot: package defaults plus
 * preconfigured paths from .pi/settings.json (or MA2_PERSONAS_DIRS env).
 */

import { existsSync, readFileSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";

export const PI_SETTINGS_RELATIVE = ".pi/settings.json";
export const MA2_SETTINGS_KEY = "multi-agent-v2";

/**
 * Read `multi-agent-v2.personaDirectories` from `<cwd>/.pi/settings.json`.
 * Missing file, missing key, or wrong type → []. Relative paths resolve against cwd.
 */
export function readPersonaDirectoriesFromSettings(cwd: string): string[] {
  const settingsPath = join(cwd, PI_SETTINGS_RELATIVE);
  if (!existsSync(settingsPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const block = (raw as Record<string, unknown>)[MA2_SETTINGS_KEY];
    if (!block || typeof block !== "object" || Array.isArray(block)) return [];
    const dirs = (block as Record<string, unknown>).personaDirectories;
    if (!Array.isArray(dirs)) return [];
    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const entry of dirs) {
      if (typeof entry !== "string" || entry.trim().length === 0) continue;
      const absolute = isAbsolute(entry) ? resolve(entry) : resolve(cwd, entry);
      if (seen.has(absolute)) continue;
      seen.add(absolute);
      resolved.push(absolute);
    }
    return resolved;
  } catch {
    return [];
  }
}

/**
 * Build the ordered persona directory list for broker env.
 * Package dir first, then configured dirs (env MA2_PERSONAS_DIRS overrides settings).
 * Missing paths are omitted; duplicates dropped (first occurrence kept for order,
 * later configured dirs still append if not already present — package stays first).
 */
export function resolvePersonaDirectories(options: {
  cwd: string;
  packagePersonasDir?: string;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const env = options.env ?? process.env;
  const configured = env.MA2_PERSONAS_DIRS
    ? splitPersonaDirsEnv(env.MA2_PERSONAS_DIRS)
    : readPersonaDirectoriesFromSettings(options.cwd);

  const ordered: string[] = [];
  const seen = new Set<string>();
  const push = (dir: string | undefined) => {
    if (!dir) return;
    const absolute = resolve(dir);
    if (seen.has(absolute)) return;
    if (!existsSync(absolute)) return;
    seen.add(absolute);
    ordered.push(absolute);
  };

  push(options.packagePersonasDir);
  for (const dir of configured) push(dir);
  return ordered;
}

export function formatPersonaDirsEnv(dirs: string[]): string {
  return dirs.join(delimiter);
}

function splitPersonaDirsEnv(value: string): string[] {
  return value
    .split(delimiter)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => resolve(part));
}
