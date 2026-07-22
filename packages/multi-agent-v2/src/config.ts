/**
 * Project-local broker configuration (locked decisions, WB-0051 §8.1).
 *
 * Every path is derived from a project working directory so that:
 *   - Q#2 connector is discoverable (package dist via MA2_CONNECTOR_EXT, or
 *     project-local .pi/extensions/multi-agent-v2 for copy installs),
 *   - Q#3 broker DB is project-local (.pi/multi-agent-v2/db.sqlite, WAL),
 *   - Q#4 the project Pi session boots the broker (daemon supervisor),
 *   - Q#1 there is ONE broker per project (socket + DB + PID are per-project).
 *
 * WAL is enabled by openSqlite() itself; this module only fixes the paths.
 */

import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

/** Project-local state directory for multi-agent-v2 (sibling of the extension). */
export const MA2_STATE_DIR = ".pi/multi-agent-v2";

export interface ProjectBrokerPaths {
  /** Directory that holds the db + socket + pid file (absolute). */
  stateDir: string;
  /** SQLite/WAL database path (absolute). */
  dbPath: string;
  /** Unix socket the broker listens on (absolute). */
  socketPath: string;
  /** PID file written by the supervisor while it owns the broker (absolute). */
  pidPath: string;
}

/**
 * Resolve the canonical per-project broker paths from a project working dir.
 * All paths are absolute and unique per project (one broker per project).
 */
export function resolveBrokerPaths(cwd: string): ProjectBrokerPaths {
  const stateDir = join(cwd, MA2_STATE_DIR);
  return {
    stateDir,
    dbPath: join(stateDir, "db.sqlite"),
    socketPath: join(stateDir, "broker.sock"),
    pidPath: join(stateDir, "broker.pid"),
  };
}

/**
 * WB-0082: derive the broker project id from the project directory (stable
 * sha256 prefix of the resolved absolute path). Every project gets a DISTINCT
 * id — the previous hardcoded "ma2-project" made unrelated projects share one
 * broker project (one registry, one task space, one lease namespace). The
 * daemon computes this once per session and the tools/commands reuse it.
 */
export function projectIdForCwd(cwd: string): string {
  const digest = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 10);
  return `ma2-${digest}`;
}

/** Default heartbeat staleness threshold (ms) before an agent is disconnected. */
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5000;
