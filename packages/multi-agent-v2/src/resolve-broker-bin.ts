/**
 * Portable broker-bin discovery (WB-0077 / WB-0081).
 *
 * Order (bundled before project node_modules so a fresh extension rebuild
 * is not shadowed by a stale project install):
 *   1. MA2_BROKER_BIN
 *   2. <extensionPackage>/dist/bin/ma2-broker
 *   3. project node_modules/.bin/ma2-broker
 *   4. .pi/extensions/@broker/pi-extension/node_modules/.bin/ma2-broker
 *   5. npx @broker/cli (when package present)
 *   6. monorepo dev fallback: tsx apps/broker/src/main.ts
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { extensionPackageRoot } from "./resolve-connector-extension-path.js";

export interface ResolvedBrokerBin {
  command: string;
  args: string[];
  /** True only for the dev fallback (tsx + apps/broker) inside the monorepo. */
  devFallback: boolean;
  /** Resolved repo root (dev fallback only) for cwd. */
  cwd?: string;
}

export interface BrokerBinStamp {
  builtAt: string;
  sourcePath: string;
  sourceBytes: number;
  sourceMtimeMs: number;
}

export interface ResolveBrokerBinOptions {
  env?: NodeJS.ProcessEnv;
  /** Extension package root (parent of dist/). Defaults to this package. */
  packageRoot?: string;
  existsSync?: (path: string) => boolean;
}

function findUp(cwd: string, marker: (dir: string) => boolean): string {
  let dir = resolve(cwd);
  for (;;) {
    if (marker(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "";
}

function findRepoRoot(cwd: string, exists: (path: string) => boolean): string {
  const anchors = [cwd, process.cwd(), dirname(fileURLToPath(import.meta.url))];
  for (const anchor of anchors) {
    const found = findUp(anchor, (d) => exists(join(d, "apps", "broker", "src", "main.ts")));
    if (found) return found;
  }
  const viaTsx = findUp(cwd, (d) => exists(join(d, "node_modules", ".bin", "tsx")));
  return viaTsx || resolve(cwd);
}

function resolveTsx(repoRoot: string, exists: (path: string) => boolean): string {
  const local = join(repoRoot, "node_modules", ".bin", "tsx");
  return exists(local) ? local : "tsx";
}

/** Stamp written next to dist/bin/ma2-broker by copy-broker-bin.mjs. */
export function brokerBinStampPath(binPath: string): string {
  return `${binPath}.stamp.json`;
}

export function readBrokerBinStamp(binPath: string): BrokerBinStamp | null {
  const stampPath = brokerBinStampPath(binPath);
  if (!existsSync(stampPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(stampPath, "utf8")) as Partial<BrokerBinStamp>;
    if (typeof raw.builtAt !== "string") return null;
    return {
      builtAt: raw.builtAt,
      sourcePath: typeof raw.sourcePath === "string" ? raw.sourcePath : "",
      sourceBytes: typeof raw.sourceBytes === "number" ? raw.sourceBytes : 0,
      sourceMtimeMs: typeof raw.sourceMtimeMs === "number" ? raw.sourceMtimeMs : 0,
    };
  } catch {
    return null;
  }
}

export function formatBrokerSpawnLog(bin: ResolvedBrokerBin): string {
  const stamp =
    !bin.devFallback && bin.args.length === 0 ? readBrokerBinStamp(bin.command) : null;
  const stampPart = stamp ? ` builtAt=${stamp.builtAt}` : "";
  const cmd = bin.args.length > 0 ? `${bin.command} ${bin.args.join(" ")}` : bin.command;
  return `multi-agent-v2: starting broker from ${cmd}${stampPart}`;
}

export function resolveBrokerBin(
  cwd: string,
  options: ResolveBrokerBinOptions = {},
): ResolvedBrokerBin {
  const env = options.env ?? process.env;
  const exists = options.existsSync ?? existsSync;
  const packageRoot = options.packageRoot ?? extensionPackageRoot();

  const envBin = env.MA2_BROKER_BIN;
  if (envBin && envBin.trim()) {
    return { command: envBin, args: [], devFallback: false };
  }

  const bundledBin = join(packageRoot, "dist", "bin", "ma2-broker");
  if (exists(bundledBin)) {
    return { command: bundledBin, args: [], devFallback: false };
  }

  const projRoot = findUp(cwd, (d) => exists(join(d, "node_modules", ".bin", "ma2-broker")));
  if (projRoot) {
    return {
      command: join(projRoot, "node_modules", ".bin", "ma2-broker"),
      args: [],
      devFallback: false,
    };
  }

  const extRoots = [cwd, process.cwd(), dirname(fileURLToPath(import.meta.url))];
  for (const extAnchor of extRoots) {
    const extBin = join(
      extAnchor,
      ".pi",
      "extensions",
      "@broker",
      "pi-extension",
      "node_modules",
      ".bin",
      "ma2-broker",
    );
    if (exists(extBin)) {
      return { command: extBin, args: [], devFallback: false };
    }
  }

  const cliPkgRoot = findUp(cwd, (d) =>
    exists(join(d, "node_modules", "@broker", "cli", "package.json")),
  );
  if (cliPkgRoot) {
    return { command: "npx", args: ["--no-install", "@broker/cli"], devFallback: false };
  }

  const repoRoot = findRepoRoot(cwd, exists);
  const brokerMain = join(repoRoot, "apps", "broker", "src", "main.ts");
  if (exists(brokerMain)) {
    return {
      command: resolveTsx(repoRoot, exists),
      args: [brokerMain],
      devFallback: true,
      cwd: repoRoot,
    };
  }

  throw new Error(
    `multi-agent-v2: could not locate a broker bin. Install @broker/cli (npm i -D @broker/cli) in ${cwd}, ` +
      `set MA2_BROKER_BIN, or run inside the monorepo for the dev fallback.`,
  );
}
