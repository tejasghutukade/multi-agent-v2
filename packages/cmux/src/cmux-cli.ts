import { spawn, execFileSync } from "node:child_process";

import type { SurfaceBackend, SurfaceKey } from "@contracts/ports/surface-backend";
import type {
  CreateSurfaceRequest,
  SurfaceHandle,
  SurfaceReconciliation,
} from "@contracts/ports/surface-manager";
import { parseSurfaceId, type ProjectId, type SurfaceId } from "@contracts/ids";

/** @deprecated Use {@link SurfaceBackend} from `@contracts/ports/surface-backend`. */
export type CmuxCli = SurfaceBackend;

/**
 * A command runner the {@link ProcessCmuxCli} uses to talk to the cmux binary.
 * The default implementation shells out to the real `cmux` process; tests inject
 * a fake so the observation/parse logic can be exercised without a daemon.
 */
export interface CmuxCommandRunner {
  run(args: string[]): Promise<string>;
  runSync(args: string[]): string;
}

export function createCmuxSurfaceBackend(
  binary = "cmux",
  runner?: CmuxCommandRunner,
): SurfaceBackend {
  return new ProcessCmuxCli(binary, runner);
}

/** Parse surface id from `new-split` / `new-pane` / legacy `new-surface` replies. */
export function parseNewSplitReply(stdout: string): string | null {
  const surfaceEq = stdout.match(/surface[=:]?\s*([0-9A-Fa-f-]{36})/i);
  if (surfaceEq?.[1]) return surfaceEq[1];
  const okUuid = stdout.match(/OK\s+([0-9A-Fa-f-]{36})/i);
  if (okUuid?.[1]) return okUuid[1];
  const anyUuid = stdout.match(/([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})/);
  return anyUuid?.[1] ?? null;
}

function normalizeSurfaceKey(id: string): string {
  return id.trim().toLowerCase();
}

function parseUuidLines(stdout: string): Array<[SurfaceId, string]> {
  const entries: Array<[SurfaceId, string]> = [];
  for (const line of stdout.split("\n")) {
    const match = line.match(/([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})\s*(.*)$/i);
    if (match?.[1]) {
      entries.push([parseSurfaceId(match[1]), (match[2] ?? "").trim()]);
    }
  }
  return entries;
}

function parsePaneTargets(stdout: string): string[] {
  const uuids = [...stdout.matchAll(/([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})/gi)].map(
    (m) => m[1]!,
  );
  if (uuids.length > 0) return [...new Set(uuids)];
  const refs = [...stdout.matchAll(/\bpane:\d+\b/g)].map((m) => m[0]!);
  return [...new Set(refs)];
}

/**
 * cmux adapter for {@link SurfaceBackend}.
 *
 * Uses `new-split` (spatial pane) rather than `new-surface` (tab in current pane).
 * `list-pane-surfaces` is pane-scoped (defaults to focused pane), so exists/list
 * enumerate all panes — otherwise a just-created split looks "unreachable".
 */
export class ProcessCmuxCli implements SurfaceBackend {
  private readonly runner: CmuxCommandRunner;
  /** Surfaces we created (or renamed) this process — survives pane-scoped list gaps. */
  private readonly known = new Map<string, string>();

  constructor(binary = "cmux", runner: CmuxCommandRunner = defaultRunner(binary)) {
    this.runner = runner;
  }

  async create(input: CreateSurfaceRequest): Promise<SurfaceHandle> {
    const direction = input.direction ?? "right";
    // Global --id-format so replies carry UUIDs (not surface:N refs).
    const args = ["--id-format", "uuids", "new-split", direction];
    if (input.relativeTo) args.push("--surface", String(input.relativeTo));
    const raw = await this.runner.run(args);
    const surfaceId = parseNewSplitReply(raw);
    if (!surfaceId) {
      throw new Error(
        `cmux new-split produced no surface id (stdout=${JSON.stringify(raw.slice(0, 200))})`,
      );
    }
    const id = parseSurfaceId(surfaceId);
    this.known.set(normalizeSurfaceKey(String(id)), input.title);
    if (input.title) {
      await this.rename(id, input.title);
    }
    return { surfaceId: id, title: input.title };
  }

  async close(surfaceId: SurfaceId): Promise<void> {
    this.known.delete(normalizeSurfaceKey(String(surfaceId)));
    await this.runner.run([
      "--id-format",
      "uuids",
      "close-surface",
      "--surface",
      String(surfaceId),
    ]);
  }

  async rename(surfaceId: SurfaceId, title: string): Promise<void> {
    this.known.set(normalizeSurfaceKey(String(surfaceId)), title);
    await this.runner.run([
      "--id-format",
      "uuids",
      "rename-tab",
      "--surface",
      String(surfaceId),
      "--title",
      title,
    ]);
  }

  async exists(surfaceId: SurfaceId): Promise<boolean> {
    const key = normalizeSurfaceKey(String(surfaceId));
    if (this.known.has(key)) return true;
    for (const [id] of await this.listRawEntries()) {
      if (normalizeSurfaceKey(String(id)) === key) return true;
    }
    return false;
  }

  async list(_projectId: ProjectId): Promise<SurfaceHandle[]> {
    const byKey = new Map<string, SurfaceHandle>();
    for (const [id, title] of this.known) {
      byKey.set(id, { surfaceId: parseSurfaceId(id), title });
    }
    for (const [id, title] of await this.listRawEntries()) {
      byKey.set(normalizeSurfaceKey(String(id)), { surfaceId: id, title });
    }
    return [...byKey.values()];
  }

  async reconcile(_projectId: ProjectId, expected: SurfaceId[]): Promise<SurfaceReconciliation> {
    const liveKeys = new Set<string>();
    for (const key of this.known.keys()) liveKeys.add(key);
    for (const [id] of await this.listRawEntries()) {
      liveKeys.add(normalizeSurfaceKey(String(id)));
    }
    const present: SurfaceId[] = [];
    const missing: SurfaceId[] = [];
    for (const surfaceId of expected) {
      if (liveKeys.has(normalizeSurfaceKey(String(surfaceId)))) present.push(surfaceId);
      else missing.push(surfaceId);
    }
    return { present, missing };
  }

  async sendInput(surfaceId: SurfaceId, text: string): Promise<void> {
    await this.runner.run(["send", "--surface", String(surfaceId), text]);
  }

  async sendKey(surfaceId: SurfaceId, key: SurfaceKey): Promise<void> {
    await this.runner.run(["send-key", "--surface", String(surfaceId), key]);
  }

  async runCommand(surfaceId: SurfaceId, command: string): Promise<void> {
    await this.sendInput(surfaceId, command);
    await this.sendKey(surfaceId, "enter");
  }

  private async listRawEntries(): Promise<Array<[SurfaceId, string]>> {
    const panesOut = await this.runner.run(["--id-format", "uuids", "list-panes"]);
    const panes = parsePaneTargets(panesOut);
    if (panes.length === 0) {
      // Focused-pane fallback (legacy / single-pane).
      const stdout = await this.runner.run(["--id-format", "uuids", "list-pane-surfaces"]);
      return parseUuidLines(stdout);
    }
    const entries: Array<[SurfaceId, string]> = [];
    const seen = new Set<string>();
    for (const pane of panes) {
      const stdout = await this.runner.run([
        "--id-format",
        "uuids",
        "list-pane-surfaces",
        "--pane",
        pane,
      ]);
      for (const [id, title] of parseUuidLines(stdout)) {
        const key = normalizeSurfaceKey(String(id));
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push([id, title]);
      }
    }
    return entries;
  }
}

function defaultRunner(binary: string): CmuxCommandRunner {
  return {
    run: (args) => runCmux(binary, args),
    runSync: (args) => runCmuxSync(binary, args),
  };
}

function runCmux(binary: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    child.stdout?.on("data", (chunk) => (stdout += chunk.toString()));
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(stdout.trim()));
  });
}

function runCmuxSync(binary: string, args: string[]): string {
  try {
    return execFileSync(binary, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}
