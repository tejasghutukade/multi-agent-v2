/**
 * Surface manager + ProcessPiCli end-to-end demo.
 *
 * Safe (default): in-memory backend records what would be typed into a pane.
 * Live (--live): opens a real cmux pane, then ProcessPiCli types `pi` + enter.
 *
 * Prerequisites for --live:
 *   - cmux on PATH with a running daemon
 *   - pi on PATH
 *
 *   npm run surface-runtime:demo
 *   npm run surface-runtime:demo -- --live
 *   npm run surface-runtime:demo -- --live --title reviewer
 */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { DelegatingSurfaceManager } from "../../packages/broker-core/src/infrastructure/surface/delegating-surface-manager.js";
import { SafeSurfaceBackend } from "../../packages/broker-core/src/infrastructure/surface/safe-surface-backend.js";
import { createCmuxSurfaceBackend } from "../../packages/cmux/src/index.js";
import {
  parseAgentId,
  parsePersonaId,
  parseProjectId,
  type ProjectId,
  type SurfaceId,
} from "../../packages/contracts/src/ids.js";
import type { SurfaceBackend, SurfaceKey } from "../../packages/contracts/src/ports/surface-backend.js";
import type {
  CreateSurfaceRequest,
  SurfaceHandle,
  SurfaceReconciliation,
} from "../../packages/contracts/src/ports/surface-manager.js";
import { ProcessPiCli } from "../../packages/runtime/src/pi-cli.js";

const DEMO_ROOT = join(process.cwd(), ".pi", "multi-agent-v2", "surface-runtime-demo");
const DEMO_CWD = join(DEMO_ROOT, "cwd");

function usage(): never {
  console.log(`
Surface + runtime demo

  npm run surface-runtime:demo
  npm run surface-runtime:demo -- --live [--title <name>]
  npm run surface-runtime:demo:live

Safe mode (default): no cmux, no pi — prints the commands ProcessPiCli would send.
Live mode (--live): creates a cmux pane (with cwd), then ProcessPiCli sends "pi" + enter.

Live prerequisites:
  - cmux daemon running (cmux on PATH)
  - pi on PATH
`);
  process.exit(0);
}

function log(step: string, detail?: string): void {
  if (detail) console.log(`${step.padEnd(22)} → ${detail}`);
  else console.log(step);
}

function parseArgs(argv: string[]): { live: boolean; title: string } {
  const live = argv.includes("--live");
  const titleIdx = argv.indexOf("--title");
  const title =
    titleIdx >= 0 && argv[titleIdx + 1] ? argv[titleIdx + 1]! : "reviewer";
  if (titleIdx >= 0 && !argv[titleIdx + 1]) usage();
  return { live, title };
}

class TracingSurfaceBackend implements SurfaceBackend {
  paneCommandSent = false;

  constructor(private readonly inner: SurfaceBackend) {}

  create(input: CreateSurfaceRequest): Promise<SurfaceHandle> {
    return this.inner.create(input);
  }

  close(surfaceId: SurfaceId): Promise<void> {
    return this.inner.close(surfaceId);
  }

  rename(surfaceId: SurfaceId, title: string): Promise<void> {
    return this.inner.rename(surfaceId, title);
  }

  exists(surfaceId: SurfaceId): Promise<boolean> {
    return this.inner.exists(surfaceId);
  }

  list(projectId: ProjectId): Promise<SurfaceHandle[]> {
    return this.inner.list(projectId);
  }

  reconcile(projectId: ProjectId, expected: SurfaceId[]): Promise<SurfaceReconciliation> {
    return this.inner.reconcile(projectId, expected);
  }

  sendInput(surfaceId: SurfaceId, text: string): Promise<void> {
    return this.inner.sendInput(surfaceId, text);
  }

  sendKey(surfaceId: SurfaceId, key: SurfaceKey): Promise<void> {
    return this.inner.sendKey(surfaceId, key);
  }

  async runCommand(surfaceId: SurfaceId, command: string): Promise<void> {
    this.paneCommandSent = true;
    await this.inner.runCommand(surfaceId, command);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function runSafeDemo(title: string): Promise<void> {
  const backend = new SafeSurfaceBackend();
  const surfaces = new DelegatingSurfaceManager(backend);
  const pi = new ProcessPiCli(backend);

  log("mode", "safe (in-memory transcript, no cmux)");
  log("1. create surface");
  const handle = await surfaces.create({
    projectId: parseProjectId("demo"),
    title,
    cwd: DEMO_CWD,
  });
  log("   surface", handle.surfaceId);

  log("2. launch via ProcessPiCli");
  await pi.launch(launchConfig(handle.surfaceId));

  log("3. surface backend transcript");
  for (const entry of backend.transcript) {
    log(`   ${entry.action}`, `${entry.surfaceId}: ${entry.value}`);
  }

  log("done", "runtime used SurfaceBackend only — no cmux import in runtime package");
}

async function runLiveDemo(title: string): Promise<void> {
  const traced = new TracingSurfaceBackend(createCmuxSurfaceBackend());
  const surfaces = new DelegatingSurfaceManager(traced);
  const pi = new ProcessPiCli(traced);

  log("mode", "live (real cmux pane + pi)");
  log("note", "requires cmux daemon — start cmux in another terminal if needed");

  log("1. create cmux pane");
  const handle = await surfaces.create({
    projectId: parseProjectId("demo"),
    title,
    direction: "right",
    cwd: DEMO_CWD,
  });
  log("   surface", handle.surfaceId);
  log("   cwd", DEMO_CWD);

  await sleep(500);
  if (!(await surfaces.exists(handle.surfaceId))) {
    throw new Error(
      `cmux pane ${handle.surfaceId} not visible after create.\n` +
        `Is the cmux daemon running? Try: cmux list-pane-surfaces`,
    );
  }

  log("2. launch pi via ProcessPiCli → SurfaceBackend.runCommand");
  const { sessionId } = await pi.launch(launchConfig(handle.surfaceId));
  log("   session", sessionId);

  if (!traced.paneCommandSent) {
    throw new Error(
      "ProcessPiCli did not send a command to the pane (surface unreachable?).\n" +
        "Check cmux is running and the pane id is valid.",
    );
  }

  log("done", "pi should be starting in the new cmux pane");
  log("close pane", `npm run surface:demo -- close ${handle.surfaceId} --live`);
}

function launchConfig(surfaceId: SurfaceId) {
  return {
    agentId: parseAgentId("demo:reviewer"),
    personaId: parsePersonaId("reviewer"),
    projectId: parseProjectId("demo"),
    cwd: DEMO_CWD,
    surfaceId,
  };
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) usage();

  const { live, title } = parseArgs(process.argv.slice(2));
  mkdirSync(DEMO_CWD, { recursive: true });

  console.log("\n=== Surface manager + ProcessPiCli demo ===\n");

  if (live) await runLiveDemo(title);
  else await runSafeDemo(title);

  console.log();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
