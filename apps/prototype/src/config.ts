import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseAgentId, parseProjectId, type AgentId, type ProjectId } from "@contracts/ids";

/** Package root: parent of `src/` in dev, parent of `dist/` when bundled as broker.js. */
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const ORCHESTRATOR_AGENT_ID: AgentId = parseAgentId("orchestrator");
export const DEFAULT_PROJECT_ID: ProjectId = parseProjectId("prototype");

export interface PrototypeConfig {
  socketPath: string;
  projectId: ProjectId;
  projectLocation: string;
  personasDir: string;
  connectorExtensionPath: string;
  live: boolean;
  orchestratorAgentId: AgentId;
}

function findUp(start: string, marker: (dir: string) => boolean): string {
  let dir = resolve(start);
  for (;;) {
    if (marker(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "";
}

export function findRepoRoot(cwd: string = process.cwd()): string {
  const found = findUp(cwd, (d) => existsSync(join(d, "apps", "prototype", "package.json")));
  return found || cwd;
}

export function resolveConnectorExtensionPath(packageRoot: string = PACKAGE_ROOT): string {
  if (process.env.MA2_CONNECTOR_EXT && existsSync(process.env.MA2_CONNECTOR_EXT)) {
    return process.env.MA2_CONNECTOR_EXT;
  }
  // Bundled broker lives in dist/; connector is a sibling file.
  const sibling = join(dirname(fileURLToPath(import.meta.url)), "connector.js");
  if (existsSync(sibling)) return sibling;
  const built = join(packageRoot, "dist", "connector.js");
  if (existsSync(built)) return built;
  return join(packageRoot, "extension", "src", "connector.ts");
}

function resolvePersonasDir(): string {
  if (process.env.MA2_PERSONAS_DIR && existsSync(process.env.MA2_PERSONAS_DIR)) {
    return process.env.MA2_PERSONAS_DIR;
  }
  const nextToPackage = join(PACKAGE_ROOT, "personas");
  if (existsSync(nextToPackage)) return nextToPackage;
  return nextToPackage;
}

export function resolvePrototypeConfig(overrides: Partial<PrototypeConfig> = {}): PrototypeConfig {
  const projectLocation = resolve(
    overrides.projectLocation ?? process.env.MA2_PROJECT_LOCATION ?? process.cwd(),
  );
  const socketPath =
    overrides.socketPath ??
    process.env.MA2_PROTOTYPE_SOCKET ??
    join(projectLocation, ".pi", "multi-agent-v2", "prototype.sock");
  const personasDir = overrides.personasDir ?? resolvePersonasDir();
  const live =
    overrides.live ??
    (process.env.MA2_LIVE === "1" || process.argv.includes("--live"));

  return {
    socketPath,
    projectId: overrides.projectId ?? DEFAULT_PROJECT_ID,
    projectLocation,
    personasDir,
    connectorExtensionPath:
      overrides.connectorExtensionPath ?? resolveConnectorExtensionPath(),
    live,
    orchestratorAgentId: overrides.orchestratorAgentId ?? ORCHESTRATOR_AGENT_ID,
  };
}

export function packageRoot(): string {
  return PACKAGE_ROOT;
}
