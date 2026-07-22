import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { PrototypeClient, socketExists } from "./client.js";
import { injectAgentMessage } from "./inject-agent-message.js";
import { readyDelayMs, sleep } from "./ready-delay.js";

const ORCHESTRATOR_ID = "orchestrator";
const PROJECT_ID = "prototype";

let active: {
  client: PrototypeClient;
  child?: ChildProcess;
  projectLocation: string;
  socketPath: string;
  unsubInbound?: () => void;
} | null = null;

/** Directory containing this bundled extension entry (…/dist). */
function extensionDistDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/** Installed/extension package root (parent of dist/). */
function extensionPackageRoot(): string {
  return resolve(extensionDistDir(), "..");
}

/**
 * Prefer the bundled broker next to this extension (works after `pi install`).
 * Fall back to monorepo source only when developing without a build.
 */
function resolveBrokerLaunch(): { command: string; args: string[]; cwd: string } {
  const distDir = extensionDistDir();
  const packageRoot = extensionPackageRoot();
  const bundled = join(distDir, "broker.js");
  if (existsSync(bundled)) {
    return {
      command: process.execPath,
      args: [bundled],
      cwd: packageRoot,
    };
  }

  // Dev fallback: monorepo apps/prototype via local tsx.
  const repoRoot = findRepoRoot(packageRoot) || findRepoRoot(process.cwd());
  const mainTs = join(repoRoot, "apps", "prototype", "src", "main.ts");
  const tsx = join(repoRoot, "node_modules", ".bin", "tsx");
  if (existsSync(mainTs) && existsSync(tsx)) {
    return { command: tsx, args: [mainTs], cwd: repoRoot };
  }

  throw new Error(
    `ma2-prototype: broker entry not found. Run "npm run prototype:build" and reinstall ` +
      `(expected ${bundled}).`,
  );
}

function findRepoRoot(start: string): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "apps", "prototype", "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "";
}

function resolveSocketPath(projectLocation: string): string {
  return (
    process.env.MA2_PROTOTYPE_SOCKET ??
    join(projectLocation, ".pi", "multi-agent-v2", "prototype.sock")
  );
}

async function waitForSocket(socketPath: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (socketExists(socketPath)) {
      try {
        const client = new PrototypeClient(socketPath);
        await client.connect();
        client.close();
        return;
      } catch {
        // still booting
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`prototype broker failed to start within timeout (${socketPath})`);
}

async function ensureBroker(projectLocation: string): Promise<PrototypeClient> {
  if (active?.client) return active.client;

  const socketPath = resolveSocketPath(projectLocation);
  mkdirSync(dirname(socketPath), { recursive: true });

  let child: ChildProcess | undefined;
  if (!socketExists(socketPath)) {
    const launch = resolveBrokerLaunch();
    const args = [...launch.args];
    if (process.env.MA2_LIVE === "1") args.push("--live");

    const packageRoot = extensionPackageRoot();
    const personasDir = join(packageRoot, "personas");
    const connectorPath = join(extensionDistDir(), "connector.js");

    child = spawn(launch.command, args, {
      cwd: launch.cwd,
      env: {
        ...process.env,
        MA2_PROJECT_LOCATION: projectLocation,
        MA2_PROTOTYPE_SOCKET: socketPath,
        MA2_LIVE: process.env.MA2_LIVE ?? "1",
        MA2_PERSONAS_DIR: existsSync(personasDir) ? personasDir : (process.env.MA2_PERSONAS_DIR ?? ""),
        ...(existsSync(connectorPath)
          ? { MA2_CONNECTOR_EXT: connectorPath }
          : {}),
      },
      stdio: ["ignore", "inherit", "inherit"],
      detached: false,
    });
    child.on("error", (error) => {
      console.error(`[ma2-prototype] failed to spawn broker:`, error);
    });
    child.on("exit", (code, signal) => {
      console.error(`[ma2-prototype] broker exited code=${code} signal=${signal}`);
      if (active?.child === child) active = null;
    });
    await waitForSocket(socketPath);
  }

  const client = new PrototypeClient(socketPath);
  await client.connect();
  const identity = await client.presentIdentity({
    kind: "orchestrator",
    projectId: PROJECT_ID,
    holderAgentId: ORCHESTRATOR_ID,
    holderInstanceId: `proto-orc-${randomUUID().slice(0, 8)}`,
    fencingToken: 1,
  });
  if (!identity.ok) {
    client.close();
    throw new Error(identity.error ?? "failed to present orchestrator identity");
  }

  active = { client, projectLocation, socketPath };
  if (child) active.child = child;
  return client;
}

export function getPrototypeClient(): PrototypeClient {
  if (!active?.client) {
    throw new Error("prototype broker is not connected yet");
  }
  return active.client;
}

export function getProjectLocation(): string {
  if (!active) throw new Error("prototype broker is not connected yet");
  return active.projectLocation;
}

export function registerDaemon(pi: ExtensionAPI): void {
  // Startup order: session_start → resources_discover → (settle delay) → broker.
  // Skip in spawned specialists (they load this package via project settings
  // but must only run the connector entry, not start/own the broker).
  pi.on("resources_discover", async (event, ctx) => {
    if (process.env.MA2_AGENT_ID) return;

    try {
      const delayMs = readyDelayMs();
      if (delayMs > 0) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            `ma2-prototype: waiting ${delayMs}ms after resources_discover before broker boot`,
            "info",
          );
        }
        await sleep(delayMs);
      }

      const client = await ensureBroker(event.cwd);
      if (active && !active.unsubInbound) {
        const hasUI = ctx.hasUI;
        active.unsubInbound = client.onAgentMessage((message) => {
          void (async () => {
            await client.acknowledge(message.messageId).catch(() => undefined);
            if (hasUI) {
              ctx.ui.notify(
                `reply from ${String(message.from)}: ${message.body?.text ?? ""}`,
                "info",
              );
            }
            injectAgentMessage(pi, message, "orchestrator");
          })();
        });
      }
      if (ctx.hasUI) {
        ctx.ui.notify("ma2-prototype: broker connected", "info");
      }
    } catch (error) {
      if (ctx.hasUI) {
        ctx.ui.notify(`ma2-prototype: broker boot failed: ${String(error)}`, "error");
      }
      throw error;
    }
  });

  pi.on("session_shutdown", async () => {
    if (process.env.MA2_AGENT_ID) return;
    if (!active) return;
    const { client, child, unsubInbound } = active;
    unsubInbound?.();
    client.close();
    if (child && !child.killed) {
      child.kill("SIGTERM");
    }
    active = null;
  });
}
