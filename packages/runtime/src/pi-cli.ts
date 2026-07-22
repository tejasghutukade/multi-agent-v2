import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import type { ResolvedLaunchConfig, RuntimeDelivery } from "@contracts/ports/pi-runtime-adapter";
import type { SurfaceBackend } from "@contracts/ports/surface-backend";
import { parseSessionId, type SessionId, type SurfaceId } from "@contracts/ids";

import {
  buildPiLaunchArgvFromLaunchConfig,
  buildPiLaunchCommandFromLaunchConfig,
} from "./build-pi-launch-command.js";

export interface PiCli {
  launch(input: ResolvedLaunchConfig): Promise<{ sessionId: SessionId }>;
  deliver(input: RuntimeDelivery): Promise<void>;
  /** Forced/kill-signal teardown (immediate, no settle). */
  abort(sessionId: SessionId): Promise<void>;
  shutdown(sessionId: SessionId): Promise<void>;
}

export class SafePiCli implements PiCli {
  async launch(input: ResolvedLaunchConfig): Promise<{ sessionId: SessionId }> {
    return { sessionId: parseSessionId(`safe-${input.agentId}`) };
  }

  async deliver(_input: RuntimeDelivery): Promise<void> {
    // Safe mode: no external process is spawned.
  }

  async shutdown(_sessionId: SessionId): Promise<void> {
    // Safe mode: no external process is terminated.
  }

  async abort(_sessionId: SessionId): Promise<void> {
    // Safe mode: no external process is terminated.
  }
}

/** Shell-quote a single argument for the pane's shell (single-quote wrapping). */
function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const CONNECTOR_PLACEHOLDERS = new Set(["multi-agent-connector", "prototype-connector"]);

interface LaunchContext {
  launchCwd: string;
  env: Record<string, string>;
  /** Full `pi …` command with shell-quoted args (for surface typing). */
  piCommand: string;
  /** Unquoted argv for detached spawn("pi", argv). */
  piCliArgs: string[];
}

function resolveLaunchCwd(input: ResolvedLaunchConfig): string {
  const requested = input.cwd;
  if (requested && existsSync(requested) && statSync(requested).isDirectory()) {
    return requested;
  }
  if (requested) {
    try {
      mkdirSync(requested, { recursive: true });
      return requested;
    } catch {
      /* fall through to process.cwd() */
    }
  }
  return process.cwd();
}

function resolveConnectorExtension(input: ResolvedLaunchConfig, launchCwd: string): string {
  if (input.connectorExtensionPath && existsSync(input.connectorExtensionPath)) {
    return input.connectorExtensionPath;
  }
  if (process.env.MA2_CONNECTOR_EXT && existsSync(process.env.MA2_CONNECTOR_EXT)) {
    return process.env.MA2_CONNECTOR_EXT;
  }
  const projectRoot = input.brokerSocketPath
    ? dirname(dirname(dirname(input.brokerSocketPath)))
    : launchCwd;
  const connectorExt = join(projectRoot, ".pi", "extensions", "multi-agent-v2");
  if (!existsSync(connectorExt)) {
    throw new Error(
      `pi-cli: multi-agent-v2 connector extension not found at ${
        input.connectorExtensionPath ?? process.env.MA2_CONNECTOR_EXT ?? connectorExt
      }. ` +
        `A specialist launched without it can never register with the broker. ` +
        `Build the package (npm run build --workspace=multi-agent-v2), then either ` +
        `pi install -l <path/to/packages/multi-agent-v2> and restart the broker, ` +
        `pi install <pkg> (copy under .pi/extensions/multi-agent-v2), ` +
        `or set MA2_CONNECTOR_EXT to …/dist/connector/index.js.`,
    );
  }
  return connectorExt;
}

/** Splice absolute connector path into extensions (replace YAML placeholder). */
export function withConnectorExtension(
  input: ResolvedLaunchConfig,
  connectorExt: string,
): ResolvedLaunchConfig {
  const rest = (input.extensions ?? []).filter(
    (ext) => ext !== connectorExt && !CONNECTOR_PLACEHOLDERS.has(ext),
  );
  return {
    ...input,
    connectorExtensionPath: connectorExt,
    extensions: [connectorExt, ...rest],
  };
}

/**
 * Write the system prompt to a file and return a launch config that passes the
 * file path to `pi --system-prompt <path>`. Pi's CLI resolves existing paths via
 * resolvePromptInput. Needed for cmux surface launches: typing a multiline
 * `--system-prompt '…'` into the pane shell shows zsh `cmdand quote>` prompts
 * and long commands can truncate mid-flag.
 */
export function materializeSystemPromptFile(
  input: ResolvedLaunchConfig,
): ResolvedLaunchConfig {
  const prompt = input.systemPrompt;
  if (!prompt) return input;
  const baseDir = input.brokerSocketPath
    ? join(dirname(input.brokerSocketPath), "prompts")
    : join(tmpdir(), "ma2-prompts");
  mkdirSync(baseDir, { recursive: true });
  const safeId = String(input.agentId).replace(/[^a-zA-Z0-9._-]+/g, "_");
  const promptPath = join(baseDir, `${safeId}.system-prompt.txt`);
  writeFileSync(promptPath, prompt, "utf8");
  return { ...input, systemPrompt: promptPath };
}

function resolveLaunchContext(input: ResolvedLaunchConfig): LaunchContext {
  const launchCwd = resolveLaunchCwd(input);
  const connectorExt = resolveConnectorExtension(input, launchCwd);
  const enriched = withConnectorExtension(input, connectorExt);
  return {
    launchCwd,
    env: {
      MA2_PROJECT_ID: String(input.projectId),
      MA2_AGENT_ID: String(input.agentId),
      MA2_PERSONA_ID: String(input.personaId),
      MA2_SOCKET_PATH: input.brokerSocketPath ?? "",
      ...(process.env.MA2_DEBUG_DELIVERY
        ? { MA2_DEBUG_DELIVERY: process.env.MA2_DEBUG_DELIVERY }
        : {}),
    },
    piCommand: buildPiLaunchCommandFromLaunchConfig(enriched),
    piCliArgs: buildPiLaunchArgvFromLaunchConfig(enriched),
  };
}

function buildSurfaceLaunchCommand(
  launchCwd: string,
  env: Record<string, string>,
  piCommand: string,
): string {
  const envPrefix = Object.entries(env)
    .map(([key, value]) => `${key}=${shq(value)}`)
    .join(" ");
  return `cd ${shq(launchCwd)} && ${envPrefix} ${piCommand}`.trim();
}

export class ProcessPiCli implements PiCli {
  private readonly children = new Map<string, ChildProcess>();
  /** Sessions launched inside a cmux surface (sessionId -> surfaceId). */
  private readonly surfaceSessions = new Map<string, SurfaceId>();

  constructor(private readonly surfaces: SurfaceBackend) {}

  async launch(input: ResolvedLaunchConfig): Promise<{ sessionId: SessionId }> {
    const sessionId = parseSessionId(`conn-${input.agentId}`);
    const wantsSurface = Boolean(input.surfaceId && !String(input.surfaceId).startsWith("safe-"));
    // Surface typing goes through the pane shell — never embed multiline prompts.
    const launchInput = wantsSurface ? materializeSystemPromptFile(input) : input;
    const { launchCwd, env, piCommand, piCliArgs } = resolveLaunchContext(launchInput);

    if (wantsSurface && launchInput.surfaceId) {
      const launched = await this.launchInSurface(launchInput.surfaceId, launchCwd, env, piCommand);
      if (launched) {
        this.surfaceSessions.set(String(sessionId), launchInput.surfaceId);
        return { sessionId };
      }
      throw new Error(
        `pi-cli: surface ${String(launchInput.surfaceId)} unreachable; refusing detached fallback in LIVE spawn`,
      );
    }

    const child = spawn("pi", piCliArgs, {
      cwd: launchCwd,
      env: { ...process.env, ...env },
      stdio: "ignore",
      detached: true,
    });
    child.on("error", (error) => console.error("[pi-cli] spawn error:", error));
    child.on("exit", () => this.children.delete(String(sessionId)));
    this.children.set(String(sessionId), child);
    child.unref();
    return { sessionId };
  }

  /**
   * Type the launch command into the agent's surface pane and press enter.
   * Prefixes `cd` so the pane working directory is correct even when create
   * used `new-split` (no --working-directory).
   */
  private async launchInSurface(
    surfaceId: SurfaceId,
    launchCwd: string,
    env: Record<string, string>,
    piCommand: string,
  ): Promise<boolean> {
    await sleep(300);
    if (!(await this.surfaces.exists(surfaceId))) return false;
    await this.surfaces.runCommand(
      surfaceId,
      buildSurfaceLaunchCommand(launchCwd, env, piCommand),
    );
    return true;
  }

  async deliver(_input: RuntimeDelivery): Promise<void> {
    // M1.5: the broker pushes messages to the live agent over the socket;
    // the runtime adapter's deliver is unused for the connector model.
  }

  async shutdown(sessionId: SessionId): Promise<void> {
    const surfaceId = this.surfaceSessions.get(String(sessionId));
    if (surfaceId) {
      await this.surfaces.sendKey(surfaceId, "ctrl+c");
      this.surfaceSessions.delete(String(sessionId));
      return;
    }
    const child = this.children.get(String(sessionId));
    if (child) {
      child.kill("SIGTERM");
      this.children.delete(String(sessionId));
    }
  }

  async abort(sessionId: SessionId): Promise<void> {
    const surfaceId = this.surfaceSessions.get(String(sessionId));
    if (surfaceId) {
      await this.surfaces.sendKey(surfaceId, "ctrl+c");
      this.surfaceSessions.delete(String(sessionId));
      return;
    }
    const child = this.children.get(String(sessionId));
    if (child) {
      child.kill("SIGKILL");
      this.children.delete(String(sessionId));
    }
  }
}

export { buildSurfaceLaunchCommand, resolveLaunchContext, shq };
