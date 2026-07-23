/**
 * Broker daemon supervisor (spike §6.1, WB-0064 + WB-0065).
 *
 * Per the locked decisions (WB-0051 §8.1): the project Pi session is the ONLY
 * thing that boots the broker, lazily on session_start. The broker runs as an
 * EXTERNAL long-lived process (thin-bridge Option A) — never in-process. This
 * supervisor:
 *   - attaches if a project broker is already listening (attach-if-running),
 *   - otherwise spawns the broker boot entry (apps/broker) over the
 *     project-local socket + SQLite/WAL db path (WB-0065),
 *   - tracks ownership via a PID file so it only stops the broker on
 *     session_shutdown when THIS session started it (one broker per project;
 *     other sessions keep it alive),
 *   - never starts a long-lived resource from the factory or on load — only
 *     from the session_start hook (extension spec rule).
 *
 * The broker remains the sole authority on lease/fencing/state; this module
 * only manages process lifecycle and exposes a connected client (WB-0066).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SocketBrokerClient } from "@broker-core/application/broker-client";
import type { BrokerClient } from "@contracts/ports/broker-client";
import type { AgentMessage } from "@contracts/messages";
import type { JsonRpcRequest } from "@broker/broker-transport-unix";

import { orchestratorAgentId, parseConnectionId, parseProjectId } from "@contracts/ids";

import { resolveBrokerPaths, projectIdForCwd, DEFAULT_HEARTBEAT_TIMEOUT_MS } from "./config.js";
import {
  formatInboundAgentMessage,
  IdleGatedInjectQueue,
} from "./inject-agent-message.js";
import {
  formatPersonaDirsEnv,
  resolvePersonaDirectories,
} from "./persona-directories.js";
import { readyDelayMs, sleep } from "./ready-delay.js";
import { formatBrokerSpawnLog, resolveBrokerBin } from "./resolve-broker-bin.js";
import { resolveConnectorExtensionPath, extensionPackageRoot, resolvePersonasDir } from "./resolve-connector-extension-path.js";

/**
 * WB-0082: this orchestrator session's unique instance id. Generated once per
 * extension process and passed to the broker we spawn (MA2_INSTANCE_ID), so
 * the orchestrator lease genuinely distinguishes holders: a second Pi session
 * on the same project is REFUSED the lease (OrchestratorLeaseConflictError)
 * instead of silently sharing the hardcoded "ma2-orchestrator-instance".
 */
const sessionInstanceId = `ma2-orc-${randomUUID().slice(0, 8)}`;
/** Stable agent-facing connection id for orch heartbeats (mirrors specialist connector). */
const orchConnectionId = parseConnectionId(`conn-${sessionInstanceId}`);
let orchHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

export interface SupervisorState {
  owned: boolean;
  child: ChildProcess | null;
  client: SocketBrokerClient | null;
  socketPath: string;
  dbPath: string;
  pidPath: string;
  /** Derived broker project id for this session's cwd (WB-0082). */
  projectId: string;
  /** True when broker child gets MA2_LIVE=true (real Pi/cmux). False only for tests. */
  live: boolean;
  stopChild?: () => void;
}

// Module-level singleton so the tools/commands (WB-0066) and commands
// (WB-0067) share one client + lifecycle without re-spawning.
const state: SupervisorState = {
  owned: false,
  child: null,
  client: null,
  socketPath: "",
  dbPath: "",
  pidPath: "",
  projectId: "",
  live: false,
};

/** Guard against a hot respawn loop when the broker exits on boot (WB-0082). */
let respawnAttempts = 0;
const MAX_RESPAWN_ATTEMPTS = 5;

/** True when a broker socket already exists and is accepting connections. */
async function isSocketLive(socketPath: string): Promise<boolean> {
  if (!existsSync(socketPath)) return false;
  const probe = new SocketBrokerClient(socketPath);
  try {
    await probe.connect();
    await probe.close();
    return true;
  } catch {
    // Stale socket file with no listener — treat as not live so we can respawn
    // after cleaning the orphaned file.
    return false;
  }
}

/** Connect a shared client to the project broker socket. */
async function connectClient(): Promise<SocketBrokerClient> {
  const client = new SocketBrokerClient(state.socketPath);
  await client.connect();
  state.client = client;
  attachInboundIfNeeded();
  return client;
}

/**
 * Boot or attach the project broker. Idempotent: safe to call from every
 * session_start — only the first (no live socket) spawns it and becomes the
 * owner.
 */
export async function ensureBroker(
  cwd: string,
  opts?: { live?: boolean },
): Promise<{ client: BrokerClient; owned: boolean }> {
  const paths = resolveBrokerPaths(cwd);
  mkdirSync(paths.stateDir, { recursive: true });
  state.socketPath = paths.socketPath;
  state.dbPath = paths.dbPath;
  state.pidPath = paths.pidPath;
  state.projectId = projectIdForCwd(cwd);
  // Orchestrator path always uses real Pi/cmux. opts.live=false is for tests only.
  state.live = opts?.live ?? true;

  // Already attached in this process? Reuse.
  if (state.client) {
    return { client: state.client, owned: state.owned };
  }

  // Attach-if-running: a live socket means a broker is already serving.
  if (await isSocketLive(paths.socketPath)) {
    const client = await connectClient();
    return { client, owned: false };
  }

  // Orphaned socket file with no listener — clean it before respawn.
  if (existsSync(paths.socketPath)) {
    try {
      rmSync(paths.socketPath);
    } catch {
      /* ignore */
    }
  }

  mkdirSync(paths.stateDir, { recursive: true });

  // Portable broker discovery (WB-0077 / WB-0081): env -> bundled
  // dist/bin/ma2-broker -> project node_modules/.bin -> extension-local bin
  // -> npx @broker/cli -> monorepo dev fallback (tsx apps/broker). The broker
  // cwd is the PROJECT root so its relative state dir resolves under
  // .pi/multi-agent-v2/ (unchanged from WB-0065). The dev fallback instead
  // runs from the repo root so tsx resolves the @contracts/* / @broker/*
  // tsconfig path aliases. Socket/db/env paths are absolute, so cwd never
  // affects broker state.
  const bin = resolveBrokerBin(cwd);
  console.log(formatBrokerSpawnLog(bin));
  const connectorPath = resolveConnectorExtensionPath();
  const packagePersonasDir = resolvePersonasDir();
  if (!packagePersonasDir) {
    console.error(
      `[ma2-daemon] WARNING: personas dir missing under ${extensionPackageRoot()} (tried personas/ and dist/personas/); broker will fall back to minimal defaults unless configured dirs supply personas`,
    );
  }
  const personaDirs = resolvePersonaDirectories({
    cwd,
    ...(packagePersonasDir !== undefined ? { packagePersonasDir } : {}),
    env: process.env,
  });
  if (personaDirs.length === 0) {
    console.error(
      `[ma2-daemon] WARNING: no persona directories resolved; broker will use minimal defaults`,
    );
  } else {
    console.log(`[ma2-daemon] persona dirs (${personaDirs.length}): ${personaDirs.join(", ")}`);
  }
  const child = spawn(bin.command, bin.args, {
    cwd: bin.cwd ?? cwd,
    env: {
      ...process.env,
      MA2_PROJECT_ID: state.projectId,
      // WB-0084: the broker registers this as the project's repoRoot so
      // read-only specialist workspaces resolve to the actual repo checkout
      // instead of an empty temp scratch dir.
      MA2_PROJECT_ROOT: cwd,
      MA2_INSTANCE_ID: sessionInstanceId,
      MA2_SOCKET_PATH: paths.socketPath,
      MA2_DB_PATH: paths.dbPath,
      MA2_LIVE: state.live ? "true" : "false",
      MA2_HEARTBEAT_MS: String(DEFAULT_HEARTBEAT_TIMEOUT_MS),
      // Absolute connector path so ProcessPiCli works with `pi install -l`
      // (no copy under .pi/extensions/multi-agent-v2 required).
      ...(connectorPath ? { MA2_CONNECTOR_EXT: connectorPath } : {}),
      ...(personaDirs.length > 0
        ? { MA2_PERSONAS_DIRS: formatPersonaDirsEnv(personaDirs) }
        : {}),
      ...(process.env.MA2_BASE_BRANCH
        ? { MA2_BASE_BRANCH: process.env.MA2_BASE_BRANCH }
        : {}),
      ...(process.env.MA2_MAX_WRITER_WORKTREES
        ? { MA2_MAX_WRITER_WORKTREES: process.env.MA2_MAX_WRITER_WORKTREES }
        : {}),
      ...(process.env.CMUX_SURFACE_ID
        ? { MA2_ORCH_SURFACE_ID: process.env.CMUX_SURFACE_ID }
        : {}),
    },
    stdio: ["ignore", "inherit", "inherit"],
    detached: false,
  });
  state.child = child;
  state.owned = true;
  writeFileSync(paths.pidPath, String(child.pid), "utf8");

  // Restart-on-crash: if WE own the broker and it exits unexpectedly (not via
  // our intentional stop), respawn it so the project keeps a broker. Skips the
  // intentional SIGTERM from stopBrokerIfOwned (guarded by state.owned).
  // WB-0082: the stale client/ownership MUST be cleared first — the old code
  // re-entered ensureBroker, which early-returned the dead client and never
  // respawned. Attempts are capped so a broker that fails on boot does not
  // hot-loop; the cap resets once a broker is reachable again.
  let stopping = false;
  child.on("exit", (code, signal) => {
    if (state.owned && !stopping && code !== 0) {
      console.error(
        `[ma2-daemon] broker exited unexpectedly (code=${code} signal=${signal}); respawning`,
      );
      if (respawnAttempts >= MAX_RESPAWN_ATTEMPTS) {
        console.error("[ma2-daemon] respawn attempts exhausted; giving up until next session_start");
        return;
      }
      respawnAttempts++;
      void state.client?.close().catch(() => undefined);
      state.client = null;
      wiredClient = null;
      state.child = null;
      state.owned = false;
      setTimeout(() => {
        void ensureBroker(cwd, opts).catch((err) =>
          console.error("[ma2-daemon] broker respawn failed:", String(err)),
        );
      }, 500);
    }
  });
  state.stopChild = () => {
    stopping = true;
  };

  // Poll until the broker socket accepts connections (boot is async).
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await isSocketLive(paths.socketPath)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!(await isSocketLive(paths.socketPath))) {
    throw new Error("multi-agent-v2: broker failed to start within timeout");
  }

  respawnAttempts = 0;
  const client = await connectClient();
  return { client, owned: true };
}

/** Stop the broker only if THIS session owns it (one broker per project). */
export async function stopBrokerIfOwned(): Promise<void> {
  if (!state.owned) {
    // Not our broker; just drop the client connection, leave the process.
    await state.client?.close().catch(() => undefined);
    state.client = null;
    wiredClient = null;
    return;
  }
  await state.client?.close().catch(() => undefined);
  state.client = null;
  wiredClient = null;
  if (state.child) {
    state.stopChild?.();
    state.child.kill("SIGTERM");
    state.child = null;
  }
  if (existsSync(state.pidPath)) {
    try {
      rmSync(state.pidPath);
    } catch {
      /* ignore */
    }
  }
  state.owned = false;
}

/** Access the shared broker client (throws if not yet booted). */
export function getBrokerClient(): SocketBrokerClient {
  if (!state.client) {
    throw new Error("multi-agent-v2: broker not started (call ensureBroker first)");
  }
  return state.client;
}

/** The derived broker project id for this session's cwd (WB-0082). */
export function getProjectId(): string {
  if (!state.projectId) {
    throw new Error("multi-agent-v2: broker not started (call ensureBroker first)");
  }
  return state.projectId;
}

/** This orchestrator session's unique instance id (WB-0082 lease fencing). */
export function getOrchestratorInstanceId(): string {
  return sessionInstanceId;
}

type ResultNotifyWaiter = {
  agentId?: string;
  resolve: (message: AgentMessage) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const resultNotifyWaiters: ResultNotifyWaiter[] = [];
let wiredClient: SocketBrokerClient | null = null;
let inboundCtx: {
  pi: ExtensionAPI;
  notify?: (text: string, level: "info" | "error") => void;
} | null = null;
let injectQueue: IdleGatedInjectQueue | null = null;
let lifecycleWired = false;

function dispatchResultNotify(message: AgentMessage): void {
  const meta = message.body.metadata ?? {};
  if (meta.kind !== "run_result_notify") return;
  const remaining: ResultNotifyWaiter[] = [];
  for (const waiter of resultNotifyWaiters) {
    if (waiter.agentId && String(message.from) !== waiter.agentId) {
      remaining.push(waiter);
      continue;
    }
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  }
  resultNotifyWaiters.length = 0;
  resultNotifyWaiters.push(...remaining);
}

/**
 * Wait for a broker auto-notify of a published run result (push, not poll).
 * Optional agentId filters to one specialist.
 */
export function waitForRunResultNotify(opts: {
  timeoutMs: number;
  agentId?: string;
}): Promise<AgentMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = resultNotifyWaiters.findIndex((w) => w.timer === timer);
      if (idx >= 0) resultNotifyWaiters.splice(idx, 1);
      reject(new Error(`timeout waiting for run result notify (${opts.timeoutMs}ms)`));
    }, opts.timeoutMs);
    const waiter: ResultNotifyWaiter = {
      resolve,
      reject,
      timer,
    };
    if (opts.agentId) waiter.agentId = opts.agentId;
    resultNotifyWaiters.push(waiter);
  });
}

function ensureInjectQueue(pi: ExtensionAPI): IdleGatedInjectQueue {
  if (!injectQueue) {
    injectQueue = new IdleGatedInjectQueue(pi, "[ma2-daemon]");
  }
  if (!lifecycleWired) {
    lifecycleWired = true;
    pi.on("agent_start", async () => {
      injectQueue?.markBusy();
    });
    pi.on("agent_settled", async () => {
      await injectQueue?.markIdle();
    });
  }
  return injectQueue;
}

function attachInboundIfNeeded(): void {
  if (!inboundCtx || !state.client) return;
  if (wiredClient === state.client) return;
  wiredClient = state.client;
  const { pi, notify } = inboundCtx;
  const queue = ensureInjectQueue(pi);

  state.client.onNotification((req: JsonRpcRequest) => {
    if (req.method !== "message") return;
    const message = (req.params as { message: AgentMessage }).message;
    const text = formatInboundAgentMessage(message);
    queue.enqueue({
      messageId: String(message.messageId),
      text,
      onSuccess: async () => {
        dispatchResultNotify(message);
        try {
          await state.client?.acknowledge(message.messageId);
        } catch (err) {
          console.error(
            `[ma2-daemon] acknowledge failed (message ${message.messageId}):`,
            String(err),
          );
        }
        if (notify) {
          const meta = message.body.metadata ?? {};
          if (meta.kind === "run_result_notify") {
            notify(
              `result from ${String(message.from)}: ${String(meta.summary ?? "").slice(0, 120)}`,
              "info",
            );
          }
        }
      },
    });
  });
}

function wireOrchestratorInbound(
  pi: ExtensionAPI,
  notify?: (text: string, level: "info" | "error") => void,
): void {
  inboundCtx = notify ? { pi, notify } : { pi };
  ensureInjectQueue(pi);
  attachInboundIfNeeded();
}

/**
 * Specialists heartbeat every 1s; orch must too. Without this, HeartbeatMonitor
 * (default 5s) marks the orch `disconnected` while the socket stays live —
 * list_agents then shows status=disconnected + live.
 */
function startOrchestratorHeartbeat(): void {
  stopOrchestratorHeartbeat();
  const client = state.client;
  if (!client || !state.projectId) return;
  const agentId = orchestratorAgentId(parseProjectId(state.projectId));
  const beat = () =>
    client.heartbeat({ agentId, connectionId: orchConnectionId }).catch((err) =>
      console.error("[ma2-daemon] orch heartbeat failed:", String(err)),
    );
  void beat();
  orchHeartbeatTimer = setInterval(() => void beat(), 1000);
  orchHeartbeatTimer.unref?.();
}

function stopOrchestratorHeartbeat(): void {
  if (orchHeartbeatTimer) {
    clearInterval(orchHeartbeatTimer);
    orchHeartbeatTimer = null;
  }
}

export function registerDaemonSupervisor(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    try {
      const { owned } = await ensureBroker(ctx.cwd);
      if (ctx.hasUI) {
        ctx.ui.notify(
          `multi-agent-v2: broker ${owned ? "started" : "attached"} (orchestrator)`,
          "info",
        );
      }
    } catch (error) {
      if (ctx.hasUI) {
        ctx.ui.notify(`multi-agent-v2: broker boot failed: ${String(error)}`, "error");
      }
    }
  });

  // After ready settle: authenticate + listen for inbound result notifies / replies.
  pi.on("resources_discover", async (_event, ctx) => {
    if (process.env.MA2_AGENT_ID) return;
    try {
      const delayMs = readyDelayMs();
      if (delayMs > 0) await sleep(delayMs);
      if (!state.client) await ensureBroker(ctx.cwd);
      const { ensureOrchestratorAuth } = await import("./lease.js");
      await ensureOrchestratorAuth();
      startOrchestratorHeartbeat();
      wireOrchestratorInbound(
        pi,
        ctx.hasUI ? (text, level) => ctx.ui.notify(text, level) : undefined,
      );
    } catch (error) {
      if (ctx.hasUI) {
        ctx.ui.notify(`multi-agent-v2: orchestrator inbound setup failed: ${String(error)}`, "error");
      }
    }
  });

  pi.on("session_shutdown", async (_event, _ctx) => {
    stopOrchestratorHeartbeat();
    wiredClient = null;
    inboundCtx = null;
    injectQueue = null;
    lifecycleWired = false;
    await stopBrokerIfOwned();
  });
}
