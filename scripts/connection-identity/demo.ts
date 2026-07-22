/**
 * Connection identity demo — socket + identity presentation only.
 *
 * No broker RPCs (no requestSpawn, authenticate, register, etc.).
 * Client connects, presents who it is; server validates, binds identity, prints it.
 * On success the client stays connected until Ctrl+C.
 *
 * Usage:
 *   npm run identity:demo -- server [socketPath]
 *   npm run identity:demo -- client orchestrator [socketPath]
 *   npm run identity:demo -- client agent [socketPath]
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  NodeUnixSocketEndpoint,
  NodeUnixSocketEndpointClient,
} from "../../packages/broker-transport-unix/src/node-unix-socket-endpoint.js";
import { InMemoryConnectionIdentityRegistry } from "../../packages/broker-core/src/infrastructure/connection-identity/in-memory-connection-identity-registry.js";
import type { ConnectionPrincipal } from "../../packages/contracts/src/ports/connection-identity.js";
import {
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parseProjectId,
  type AgentId,
  type ProjectId,
} from "../../packages/contracts/src/ids.js";

const DEFAULT_SOCKET = join(process.cwd(), ".pi", "multi-agent-v2", "identity-demo.sock");
const DEMO_PROJECT = parseProjectId("demo");
const DEMO_ORCHESTRATOR = parseAgentId("demo:orchestrator");
const DEMO_SPECIALIST = parseAgentId("demo:reviewer:1");
const DEMO_INSTANCE = parseInstanceId("inst-demo");

type PresentIdentityRequest = {
  id: string;
  type: "present_identity";
  credentials: OrchestratorCredentials | AgentCredentials;
};

type OrchestratorCredentials = {
  kind: "orchestrator";
  projectId: string;
  holderAgentId: string;
  holderInstanceId: string;
  fencingToken: number;
};

type AgentCredentials = {
  kind: "agent";
  projectId: string;
  agentId: string;
  connectionId: string;
};

type IdentityResponse = {
  id: string;
  ok: boolean;
  identity?: ConnectionPrincipal;
  error?: string;
};

function usage(): never {
  console.log(`
Connection identity demo (identity presentation only — not broker RPCs)

  npm run identity:demo -- server [socketPath]
  npm run identity:demo -- client orchestrator [socketPath]
  npm run identity:demo -- client agent [socketPath]

Default socket path: ${DEFAULT_SOCKET}
`);
  process.exit(1);
}

function formatPrincipal(principal: ConnectionPrincipal): string {
  if (principal.kind === "orchestrator") {
    const a = principal.auth;
    return [
      `kind=orchestrator`,
      `projectId=${a.projectId}`,
      `holderAgentId=${a.holderAgentId}`,
      `holderInstanceId=${a.holderInstanceId}`,
      `fencingToken=${a.fencingToken}`,
    ].join(" ");
  }
  return [
    `kind=agent`,
    `projectId=${principal.projectId}`,
    `agentId=${principal.agentId}`,
    `connectionId=${principal.connectionId}`,
  ].join(" ");
}

function agentBelongsToProject(agentId: AgentId, projectId: ProjectId): boolean {
  return String(agentId).startsWith(`${projectId}:`);
}

function validateCredentials(
  credentials: OrchestratorCredentials | AgentCredentials,
): string | null {
  if (credentials.kind === "orchestrator") {
    if (!credentials.projectId) return "orchestrator: projectId is required";
    if (!credentials.holderAgentId) return "orchestrator: holderAgentId is required";
    if (!credentials.holderInstanceId) return "orchestrator: holderInstanceId is required";
    if (credentials.fencingToken < 1) return "orchestrator: fencingToken must be >= 1";
    const projectId = parseProjectId(credentials.projectId);
    const holderAgentId = parseAgentId(credentials.holderAgentId);
    if (!agentBelongsToProject(holderAgentId, projectId)) {
      return "orchestrator: holderAgentId must belong to projectId";
    }
    return null;
  }

  if (!credentials.projectId) return "agent: projectId is required";
  if (!credentials.agentId) return "agent: agentId is required";
  if (!credentials.connectionId) return "agent: connectionId is required";
  const projectId = parseProjectId(credentials.projectId);
  const agentId = parseAgentId(credentials.agentId);
  if (!agentBelongsToProject(agentId, projectId)) {
    return "agent: agentId must belong to projectId";
  }
  return null;
}

function bindCredentials(
  registry: InMemoryConnectionIdentityRegistry,
  connectionId: string,
  credentials: OrchestratorCredentials | AgentCredentials,
): ConnectionPrincipal {
  if (credentials.kind === "orchestrator") {
    const auth = {
      projectId: parseProjectId(credentials.projectId),
      holderAgentId: parseAgentId(credentials.holderAgentId),
      holderInstanceId: parseInstanceId(credentials.holderInstanceId),
      fencingToken: credentials.fencingToken,
    };
    registry.bindOrchestrator(connectionId, auth);
    return { kind: "orchestrator", auth };
  }

  const principal = {
    kind: "agent" as const,
    agentId: parseAgentId(credentials.agentId),
    projectId: parseProjectId(credentials.projectId),
    connectionId: parseConnectionId(credentials.connectionId),
  };
  registry.bindAgent(
    connectionId,
    principal.agentId,
    principal.projectId,
    principal.connectionId,
  );
  return principal;
}

async function runServer(socketPath: string): Promise<void> {
  const registry = new InMemoryConnectionIdentityRegistry();

  const endpoint = new NodeUnixSocketEndpoint({ socketPath });
  await endpoint.listen((connection) => {
    const connectionId = connection.id;
    let buffer = "";

    console.log(`[server] connection opened: ${connectionId} (no identity yet)`);

    connection.onData((chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");

        const trimmed = line.trim();
        if (!trimmed) continue;

        let request: PresentIdentityRequest;
        try {
          request = JSON.parse(trimmed) as PresentIdentityRequest;
        } catch {
          const response: IdentityResponse = {
            id: "unknown",
            ok: false,
            error: "invalid JSON",
          };
          connection.write(`${JSON.stringify(response)}\n`);
          continue;
        }

        if (request.type !== "present_identity") {
          const response: IdentityResponse = {
            id: request.id,
            ok: false,
            error: `expected type "present_identity", got "${String((request as { type?: string }).type)}"`,
          };
          connection.write(`${JSON.stringify(response)}\n`);
          continue;
        }

        const existing = registry.get(connectionId);
        if (existing.status === "authenticated") {
          const response: IdentityResponse = {
            id: request.id,
            ok: false,
            error: "identity already bound on this connection",
          };
          connection.write(`${JSON.stringify(response)}\n`);
          continue;
        }

        const validationError = validateCredentials(request.credentials);
        if (validationError) {
          console.log(`[server] ${connectionId} identity rejected: ${validationError}`);
          const response: IdentityResponse = {
            id: request.id,
            ok: false,
            error: validationError,
          };
          connection.write(`${JSON.stringify(response)}\n`);
          continue;
        }

        const principal = bindCredentials(registry, connectionId, request.credentials);
        console.log(`[server] ${connectionId} identity accepted: ${formatPrincipal(principal)}`);
        console.log(`[server] ${connectionId} staying connected`);

        const response: IdentityResponse = {
          id: request.id,
          ok: true,
          identity: principal,
        };
        connection.write(`${JSON.stringify(response)}\n`);
      }
    });

    connection.onClose(() => {
      registry.clear(connectionId);
      console.log(`[server] connection closed: ${connectionId}`);
    });
  });

  console.log(`[server] listening on ${socketPath}`);
  console.log(`[server] socket file exists: ${existsSync(socketPath)}`);
  console.log("[server] waiting for identity presentations (Ctrl+C to stop)");

  const shutdown = async () => {
    console.log("\n[server] closing...");
    await endpoint.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function presentIdentity(
  client: NodeUnixSocketEndpointClient,
  credentials: OrchestratorCredentials | AgentCredentials,
): Promise<IdentityResponse> {
  const id = `present-${Date.now()}`;
  const request: PresentIdentityRequest = { id, type: "present_identity", credentials };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for identity response")), 5000);
    const onData = (chunk: string) => {
      clearTimeout(timer);
      resolve(JSON.parse(chunk.trim()) as IdentityResponse);
    };
    client.onData(onData);
    client.write(`${JSON.stringify(request)}\n`);
  });
}

async function runClient(
  socketPath: string,
  role: "orchestrator" | "agent",
): Promise<void> {
  const client = new NodeUnixSocketEndpointClient({ socketPath });
  await client.connect();
  console.log(`[client:${role}] connected to ${socketPath}`);

  const credentials: OrchestratorCredentials | AgentCredentials =
    role === "orchestrator"
      ? {
          kind: "orchestrator",
          projectId: String(DEMO_PROJECT),
          holderAgentId: String(DEMO_ORCHESTRATOR),
          holderInstanceId: String(DEMO_INSTANCE),
          fencingToken: 1,
        }
      : {
          kind: "agent",
          projectId: String(DEMO_PROJECT),
          agentId: String(DEMO_SPECIALIST),
          connectionId: "agent-conn-1",
        };

  const response = await presentIdentity(client, credentials);
  if (!response.ok) {
    console.log(`[client:${role}] identity rejected: ${response.error}`);
    console.log(`[client:${role}] staying connected (unauthenticated) — Ctrl+C to exit`);
  } else {
    console.log(`[client:${role}] identity accepted: ${formatPrincipal(response.identity!)}`);
    console.log(`[client:${role}] staying connected — Ctrl+C to exit`);
  }

  await new Promise<void>((resolve) => {
    process.on("SIGINT", () => resolve());
    process.on("SIGTERM", () => resolve());
  });

  await client.disconnect();
  console.log(`[client:${role}] disconnected`);
}

async function main(): Promise<void> {
  const [, , mode, arg1, arg2] = process.argv;
  if (!mode || (mode !== "server" && mode !== "client")) usage();

  if (mode === "server") {
    await runServer(resolve(arg1 ?? DEFAULT_SOCKET));
    return;
  }

  if (!arg1 || (arg1 !== "orchestrator" && arg1 !== "agent")) usage();
  await runClient(resolve(arg2 ?? DEFAULT_SOCKET), arg1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
