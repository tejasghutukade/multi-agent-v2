/**
 * Surface manager demo — direct exercise of SurfaceManager (no broker, no socket).
 *
 * Default walkthrough (safe / in-memory):
 *   npm run surface:demo
 *
 * Manual subcommands (state under .pi/multi-agent-v2/surface-demo/):
 *   npm run surface:demo -- init
 *   npm run surface:demo -- create [title]
 *   npm run surface:demo -- close <surfaceId>
 *   npm run surface:demo -- exists <surfaceId>
 *   npm run surface:demo -- list
 *   npm run surface:demo -- reconcile [surfaceId...]
 *
 * Add --live to talk to a real cmux daemon (init --live sets default mode):
 *   npm run surface:demo -- init --live
 *   npm run surface:demo -- create reviewer --live
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { DelegatingSurfaceManager } from "../../packages/broker-core/src/infrastructure/surface/delegating-surface-manager.js";
import { SafeSurfaceBackend } from "../../packages/broker-core/src/infrastructure/surface/safe-surface-backend.js";
import { createCmuxSurfaceBackend } from "../../packages/cmux/src/index.js";
import { parseProjectId, parseSurfaceId, type ProjectId, type SurfaceId } from "../../packages/contracts/src/ids.js";
import type {
  CreateSurfaceRequest,
  SurfaceHandle,
  SurfaceManager,
  SurfaceReconciliation,
} from "../../packages/contracts/src/ports/surface-manager.js";
import type { SurfaceKey } from "../../packages/contracts/src/ports/surface-backend.js";

const DEMO_ROOT = join(process.cwd(), ".pi", "multi-agent-v2", "surface-demo");
const CONFIG_PATH = join(DEMO_ROOT, "config.json");
const STATE_PATH = join(DEMO_ROOT, "surfaces.json");
const DEMO_PROJECT = parseProjectId("demo");
const DEMO_CWD = join(DEMO_ROOT, "cwd");

type DemoMode = "safe" | "live";

interface DemoConfig {
  mode: DemoMode;
}

interface DemoState {
  surfaces: SurfaceHandle[];
}

function usage(): never {
  console.log(`
Surface manager demo (direct — no broker)

  npm run surface:demo
  npm run surface:demo -- walkthrough
  npm run surface:demo -- init [--live]
  npm run surface:demo -- create [title] [--live]
  npm run surface:demo -- close <surfaceId> [--live]
  npm run surface:demo -- exists <surfaceId> [--live]
  npm run surface:demo -- list [--live]
  npm run surface:demo -- reconcile [surfaceId...] [--live]

Safe mode (default): file-backed fake panes — works without cmux.
Live mode (--live): real cmux terminal panes via createCmuxSurfaceBackend().

State directory: ${DEMO_ROOT}
`);
  process.exit(1);
}

function log(step: string, detail?: string): void {
  if (detail) console.log(`${step.padEnd(18)} → ${detail}`);
  else console.log(step);
}

function formatHandle(handle: SurfaceHandle): string {
  return `id=${handle.surfaceId}  title=${handle.title}`;
}

function parseArgs(argv: string[]): { live: boolean; args: string[] } {
  const live = argv.includes("--live");
  const args = argv.filter((arg) => arg !== "--live");
  return { live, args };
}

function ensureDemoRoot(): void {
  mkdirSync(DEMO_ROOT, { recursive: true });
  mkdirSync(DEMO_CWD, { recursive: true });
}

function loadConfig(): DemoConfig {
  if (!existsSync(CONFIG_PATH)) return { mode: "safe" };
  return JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as DemoConfig;
}

function saveConfig(config: DemoConfig): void {
  ensureDemoRoot();
  writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`);
}

function loadState(): DemoState {
  if (!existsSync(STATE_PATH)) return { surfaces: [] };
  return JSON.parse(readFileSync(STATE_PATH, "utf8")) as DemoState;
}

function saveState(state: DemoState): void {
  ensureDemoRoot();
  writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

class PersistedSafeSurfaceManager implements SurfaceManager {
  async create(input: CreateSurfaceRequest): Promise<SurfaceHandle> {
    const state = loadState();
    const surfaceId = parseSurfaceId(`safe-demo-${state.surfaces.length + 1}-${slug(input.title)}`);
    const handle: SurfaceHandle = { surfaceId, title: input.title };
    state.surfaces.push(handle);
    saveState(state);
    return { ...handle };
  }

  async close(surfaceId: SurfaceId): Promise<void> {
    const state = loadState();
    const next = state.surfaces.filter((surface) => surface.surfaceId !== surfaceId);
    if (next.length === state.surfaces.length) {
      throw new Error(`surface not found: ${surfaceId}`);
    }
    state.surfaces = next;
    saveState(state);
  }

  async rename(surfaceId: SurfaceId, title: string): Promise<void> {
    const state = loadState();
    const idx = state.surfaces.findIndex((s) => s.surfaceId === surfaceId);
    if (idx < 0) throw new Error(`surface not found: ${surfaceId}`);
    state.surfaces[idx] = { ...state.surfaces[idx]!, title };
    saveState(state);
  }

  async exists(surfaceId: SurfaceId): Promise<boolean> {
    return loadState().surfaces.some((surface) => surface.surfaceId === surfaceId);
  }

  async list(_projectId: ProjectId): Promise<SurfaceHandle[]> {
    return loadState().surfaces.map((surface) => ({ ...surface }));
  }

  async reconcile(_projectId: ProjectId, expected: SurfaceId[]): Promise<SurfaceReconciliation> {
    const live = new Set(loadState().surfaces.map((surface) => surface.surfaceId));
    const present: SurfaceId[] = [];
    const missing: SurfaceId[] = [];
    for (const surfaceId of expected) {
      if (live.has(surfaceId)) present.push(surfaceId);
      else missing.push(surfaceId);
    }
    return { present, missing };
  }

  async sendInput(_surfaceId: SurfaceId, _text: string): Promise<void> {}

  async sendKey(_surfaceId: SurfaceId, _key: SurfaceKey): Promise<void> {}

  async runCommand(_surfaceId: SurfaceId, _command: string): Promise<void> {}
}

function slug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "pane";
}

function createRequest(title: string): CreateSurfaceRequest {
  return {
    projectId: DEMO_PROJECT,
    title,
    direction: "right",
    cwd: DEMO_CWD,
  };
}

function resolveMode(explicitLive: boolean): DemoMode {
  if (explicitLive) return "live";
  return loadConfig().mode;
}

function createManager(mode: DemoMode): SurfaceManager {
  if (mode === "live") {
    return new DelegatingSurfaceManager(createCmuxSurfaceBackend());
  }
  return new PersistedSafeSurfaceManager();
}

function printReconcile(result: SurfaceReconciliation): void {
  log("present", result.present.length ? result.present.join(", ") : "(none)");
  log("missing", result.missing.length ? result.missing.join(", ") : "(none)");
}

async function runInit(live: boolean): Promise<void> {
  ensureDemoRoot();
  const mode: DemoMode = live ? "live" : "safe";
  saveConfig({ mode });
  if (mode === "safe") saveState({ surfaces: [] });
  log("init", `ready at ${DEMO_ROOT}`);
  log("mode", mode);
  if (mode === "live") log("note", "requires a running cmux daemon");
}

async function runCreate(title: string | undefined, live: boolean): Promise<void> {
  const manager = createManager(resolveMode(live));
  const handle = await manager.create(createRequest(title ?? "reviewer"));
  log("create", formatHandle(handle));
}

async function runClose(surfaceIdRaw: string, live: boolean): Promise<void> {
  const manager = createManager(resolveMode(live));
  const surfaceId = parseSurfaceId(surfaceIdRaw);
  await manager.close(surfaceId);
  log("close", surfaceIdRaw);
}

async function runExists(surfaceIdRaw: string, live: boolean): Promise<void> {
  const manager = createManager(resolveMode(live));
  const surfaceId = parseSurfaceId(surfaceIdRaw);
  const found = await manager.exists(surfaceId);
  log("exists", `${surfaceIdRaw} → ${found}`);
}

async function runList(live: boolean): Promise<void> {
  const manager = createManager(resolveMode(live));
  const rows = await manager.list(DEMO_PROJECT);
  if (rows.length === 0) {
    log("list", "no surfaces (run init + create first)");
    return;
  }
  for (const row of rows) log("surface", formatHandle(row));
}

async function runReconcile(ids: string[], live: boolean): Promise<void> {
  const manager = createManager(resolveMode(live));
  const listed = await manager.list(DEMO_PROJECT);
  const expected =
    ids.length > 0
      ? ids.map((id) => parseSurfaceId(id))
      : [...listed.map((surface) => surface.surfaceId), parseSurfaceId("surf-missing-demo")];
  const result = await manager.reconcile(DEMO_PROJECT, expected);
  log("reconcile", `checked ${expected.length} expected surface(s)`);
  printReconcile(result);
}

async function runWalkthrough(): Promise<void> {
  const manager = new DelegatingSurfaceManager(new SafeSurfaceBackend());

  console.log("\n=== SurfaceManager walkthrough (safe / in-process) ===\n");

  console.log("--- 1) create ---\n");
  const reviewer = await manager.create(createRequest("reviewer"));
  const coder = await manager.create(createRequest("coder"));
  log("create reviewer", formatHandle(reviewer));
  log("create coder", formatHandle(coder));

  console.log("\n--- 2) exists ---\n");
  log("exists reviewer", String(await manager.exists(reviewer.surfaceId)));
  log("exists coder", String(await manager.exists(coder.surfaceId)));

  console.log("\n--- 3) list ---\n");
  const listed = await manager.list(DEMO_PROJECT);
  log("list", `${listed.length} surface(s)`);
  for (const row of listed) log("  ", formatHandle(row));

  console.log("\n--- 4) close ---\n");
  await manager.close(coder.surfaceId);
  log("close", String(coder.surfaceId));
  log("exists coder after close", String(await manager.exists(coder.surfaceId)));
  log("exists reviewer after close", String(await manager.exists(reviewer.surfaceId)));

  console.log("\n--- 5) reconcile ---\n");
  const missing = parseSurfaceId("surf-missing-demo");
  const result = await manager.reconcile(DEMO_PROJECT, [
    reviewer.surfaceId,
    coder.surfaceId,
    missing,
  ]);
  log("reconcile", "reviewer still open, coder closed, surf-missing-demo never existed");
  printReconcile(result);

  await manager.close(reviewer.surfaceId);
  log("cleanup", String(reviewer.surfaceId));

  console.log("\nDone. For persisted manual play:");
  console.log("  npm run surface:demo -- init");
  console.log("  npm run surface:demo -- create reviewer");
  console.log("  npm run surface:demo -- list");
  console.log("  npm run surface:demo -- exists <surfaceId>");
  console.log("  npm run surface:demo -- reconcile");
  console.log("  npm run surface:demo -- close <surfaceId>\n");
}

async function main(): Promise<void> {
  const { live, args: argv } = parseArgs(process.argv.slice(2));
  const command = argv[0] ?? "walkthrough";

  switch (command) {
    case "walkthrough":
      await runWalkthrough();
      return;
    case "init":
      await runInit(live);
      return;
    case "create":
      await runCreate(argv[1], live);
      return;
    case "close":
      if (!argv[1]) usage();
      await runClose(argv[1], live);
      return;
    case "exists":
      if (!argv[1]) usage();
      await runExists(argv[1], live);
      return;
    case "list":
      await runList(live);
      return;
    case "reconcile":
      await runReconcile(argv.slice(1), live);
      return;
    default:
      usage();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
