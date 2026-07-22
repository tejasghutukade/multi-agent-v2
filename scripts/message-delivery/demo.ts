/**
 * Messages on the wire use the full AgentMessage contract (send + receive).
 *
 * Terminal 1: server
 * Terminal 2: agent (connect, authenticate, wait for message, reply)
 * Terminal 3: orchestrator (connect, authenticate, send message, wait for reply)
 *
 * Usage:
 *   npm run message:demo -- server [socketPath]
 *   npm run message:demo -- client agent [socketPath]
 *   npm run message:demo -- client orchestrator [socketPath] [message]
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  NodeUnixSocketEndpoint,
  NodeUnixSocketEndpointClient,
} from "../../packages/broker-transport-unix/src/node-unix-socket-endpoint.js";
import { InMemoryConnectionIdentityRegistry } from "../../packages/broker-core/src/infrastructure/connection-identity/in-memory-connection-identity-registry.js";
import { InMemoryLiveConnectionDirectory } from "../../packages/broker-core/src/infrastructure/message-delivery/in-memory-live-connection-directory.js";
import { InMemoryMessageDelivery } from "../../packages/broker-core/src/infrastructure/message-delivery/in-memory-message-delivery.js";
import type { ConnectionPrincipal } from "../../packages/contracts/src/ports/connection-identity.js";
import {
  SEND_AGENT_MESSAGE_REQUEST_TYPE,
  draftAgentMessage,
  serializeAgentMessageNotification,
} from "../../packages/contracts/src/wire/agent-message-wire.js";
import {
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parseProjectId,
  type AgentId,
  type ProjectId,
} from "../../packages/contracts/src/ids.js";
import { sendAgentMessage, waitForAgentMessage } from "../shared/demo-agent-message-transport.js";
import { handleSendAgentMessage } from "../shared/demo-message-handlers.js";

const DEFAULT_SOCKET = join(process.cwd(), ".pi", "multi-agent-v2", "message-demo.sock");
const DEMO_PROJECT = parseProjectId("demo");
const DEMO_ORCHESTRATOR = parseAgentId("demo:orchestrator");
const DEMO_SPECIALIST = parseAgentId("demo:reviewer:1");
const DEMO_INSTANCE = parseInstanceId("inst-demo");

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

type PresentIdentityRequest = {
  id: string;
  type: "present_identity";
  credentials: OrchestratorCredentials | AgentCredentials;
};

type WireResponse = {
  id: string;
  ok: boolean;
  identity?: ConnectionPrincipal;
  delivery?: "delivered" | "queued";
  error?: string;
};

function usage(): never {
  console.log(`
Message delivery demo (identity + routed messages — not broker RPCs)

  npm run message:demo -- server [socketPath]
  npm run message:demo -- client agent [socketPath]
  npm run message:demo -- client orchestrator [socketPath] [message]

Default socket path: ${DEFAULT_SOCKET}
`);
  process.exit(1);
}

function formatPrincipal(principal: ConnectionPrincipal): string {
  if (principal.kind === "orchestrator") {
    const a = principal.auth;
    return `kind=orchestrator holderAgentId=${a.holderAgentId}`;
  }
  return `kind=agent agentId=${principal.agentId}`;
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

function senderAgentId(registry: InMemoryConnectionIdentityRegistry, connectionId: string): AgentId {
  const state = registry.get(connectionId);
  if (state.status !== "authenticated") {
    throw new Error("send requires an authenticated connection");
  }
  if (state.principal.kind === "orchestrator") {
    return state.principal.auth.holderAgentId;
  }
  return state.principal.agentId;
}

function recipientAgentId(
  registry: InMemoryConnectionIdentityRegistry,
  directory: InMemoryLiveConnectionDirectory,
  principal: ConnectionPrincipal,
): AgentId {
  if (principal.kind === "orchestrator") {
    return principal.auth.holderAgentId;
  }
  return principal.agentId;
}

function enrollPrincipal(
  registry: InMemoryConnectionIdentityRegistry,
  directory: InMemoryLiveConnectionDirectory,
  delivery: InMemoryMessageDelivery,
  connectionId: string,
  principal: ConnectionPrincipal,
): void {
  const agentId = recipientAgentId(registry, directory, principal);
  directory.bind(agentId, connectionId);
  const flushed = delivery.flushPending(agentId);
  if (flushed > 0) {
    console.log(`[server] ${connectionId} flushed ${flushed} pending message(s) to ${agentId}`);
  }
}

async function runServer(socketPath: string): Promise<void> {
  const registry = new InMemoryConnectionIdentityRegistry();
  const directory = new InMemoryLiveConnectionDirectory();
  const writers = new Map<string, (line: string) => boolean>();

  const delivery = new InMemoryMessageDelivery(directory, (connectionId, message) => {
    const write = writers.get(connectionId);
    if (!write) return false;
      return write(serializeAgentMessageNotification(message));
  });

  const endpoint = new NodeUnixSocketEndpoint({ socketPath });
  await endpoint.listen((connection) => {
    const connectionId = connection.id;
    writers.set(connectionId, (line) => connection.write(line));
    let buffer = "";

    console.log(`[server] connection opened: ${connectionId}`);

    connection.onData((chunk) => {
      void (async () => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");

        const trimmed = line.trim();
        if (!trimmed) continue;

        let payload: { id?: string; type?: string };
        try {
          payload = JSON.parse(trimmed) as { id?: string; type?: string };
        } catch {
          connection.write(
            `${JSON.stringify({ id: "unknown", ok: false, error: "invalid JSON" } satisfies WireResponse)}\n`,
          );
          continue;
        }

        if (payload.type === "present_identity") {
          const request = payload as PresentIdentityRequest;
          const existing = registry.get(connectionId);
          if (existing.status === "authenticated") {
            connection.write(
              `${JSON.stringify({
                id: request.id,
                ok: false,
                error: "identity already bound on this connection",
              } satisfies WireResponse)}\n`,
            );
            continue;
          }

          const validationError = validateCredentials(request.credentials);
          if (validationError) {
            console.log(`[server] ${connectionId} identity rejected: ${validationError}`);
            connection.write(
              `${JSON.stringify({ id: request.id, ok: false, error: validationError } satisfies WireResponse)}\n`,
            );
            continue;
          }

          const principal = bindCredentials(registry, connectionId, request.credentials);
          enrollPrincipal(registry, directory, delivery, connectionId, principal);
          console.log(`[server] ${connectionId} identity accepted: ${formatPrincipal(principal)}`);
          connection.write(
            `${JSON.stringify({ id: request.id, ok: true, identity: principal } satisfies WireResponse)}\n`,
          );
          continue;
        }

        if (payload.type === SEND_AGENT_MESSAGE_REQUEST_TYPE) {
          const responseLine = await handleSendAgentMessage(
            trimmed,
            connectionId,
            registry,
            async (message) => delivery.deliver(message),
            (id) => senderAgentId(registry, id),
          );
          connection.write(`${responseLine}\n`);
          continue;
        }

        connection.write(
          `${JSON.stringify({
            id: payload.id ?? "unknown",
            ok: false,
            error: `unknown message type "${String(payload.type)}"`,
          } satisfies WireResponse)}\n`,
        );
      }
      })();
    });

    connection.onClose(() => {
      writers.delete(connectionId);
      const state = registry.get(connectionId);
      if (state.status === "authenticated") {
        const agentId = recipientAgentId(registry, directory, state.principal);
        directory.unbind(agentId);
      }
      registry.clear(connectionId);
      console.log(`[server] connection closed: ${connectionId}`);
    });
  });

  console.log(`[server] listening on ${socketPath}`);
  console.log(`[server] socket file exists: ${existsSync(socketPath)}`);
  console.log("[server] start agent client first, then orchestrator (Ctrl+C to stop)");

  const shutdown = async () => {
    console.log("\n[server] closing...");
    await endpoint.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function writeLine(client: NodeUnixSocketEndpointClient, line: string): void {
  client.write(`${line}\n`);
}

async function readResponse(
  client: NodeUnixSocketEndpointClient,
  matchId: string,
  timeoutMs = 5000,
): Promise<WireResponse> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("timed out waiting for response")), timeoutMs);
    const onData = (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        const response = JSON.parse(line) as WireResponse;
        if (response.id === matchId) {
          clearTimeout(timer);
          resolve(response);
        }
      }
    };
    client.onData(onData);
  });
}

async function presentIdentity(
  client: NodeUnixSocketEndpointClient,
  credentials: OrchestratorCredentials | AgentCredentials,
): Promise<WireResponse> {
  const id = `present-${Date.now()}`;
  writeLine(client, JSON.stringify({ id, type: "present_identity", credentials }));
  return readResponse(client, id);
}

async function runAgentClient(socketPath: string): Promise<void> {
  if (!existsSync(socketPath)) {
    console.error(`[client:agent] socket file not found: ${socketPath}`);
    process.exit(1);
  }

  const client = new NodeUnixSocketEndpointClient({ socketPath });
  await client.connect();
  console.log(`[client:agent] connected to ${socketPath}`);

  const identity = await presentIdentity(client, {
    kind: "agent",
    projectId: String(DEMO_PROJECT),
    agentId: String(DEMO_SPECIALIST),
    connectionId: "agent-conn-1",
  });
  if (!identity.ok) {
    console.error(`[client:agent] identity rejected: ${identity.error}`);
    process.exit(1);
  }
  console.log(`[client:agent] identity accepted — waiting for AgentMessage...`);

  const incoming = await waitForAgentMessage(client, 60_000);
  console.log(
    `[client:agent] received AgentMessage ${incoming.messageId} from ${incoming.from}: "${incoming.body.text}"`,
  );

  const replyTo =
    typeof incoming.from === "string" && incoming.from !== "human" && incoming.from !== "system"
      ? parseAgentId(incoming.from)
      : DEMO_ORCHESTRATOR;
  const reply = draftAgentMessage({
    projectId: DEMO_PROJECT,
    from: DEMO_SPECIALIST,
    to: replyTo,
    text: `Reply to: ${incoming.body.text}`,
  });
  const sent = await sendAgentMessage(client, reply);
  if (!sent.ok) {
    console.error(`[client:agent] reply failed: ${sent.error}`);
    process.exit(1);
  }
  console.log(`[client:agent] replied (${sent.delivery}) AgentMessage ${sent.message?.messageId}`);

  await new Promise<void>((resolve) => {
    process.on("SIGINT", () => resolve());
    process.on("SIGTERM", () => resolve());
  });
  await client.disconnect();
}

async function runOrchestratorClient(socketPath: string, body: string): Promise<void> {
  if (!existsSync(socketPath)) {
    console.error(`[client:orchestrator] socket file not found: ${socketPath}`);
    process.exit(1);
  }

  const client = new NodeUnixSocketEndpointClient({ socketPath });
  await client.connect();
  console.log(`[client:orchestrator] connected to ${socketPath}`);

  const identity = await presentIdentity(client, {
    kind: "orchestrator",
    projectId: String(DEMO_PROJECT),
    holderAgentId: String(DEMO_ORCHESTRATOR),
    holderInstanceId: String(DEMO_INSTANCE),
    fencingToken: 1,
  });
  if (!identity.ok) {
    console.error(`[client:orchestrator] identity rejected: ${identity.error}`);
    process.exit(1);
  }

  const outbound = draftAgentMessage({
    projectId: DEMO_PROJECT,
    from: DEMO_ORCHESTRATOR,
    to: DEMO_SPECIALIST,
    text: body,
  });
  const sent = await sendAgentMessage(client, outbound);
  if (!sent.ok) {
    console.error(`[client:orchestrator] send failed: ${sent.error}`);
    process.exit(1);
  }
  console.log(
    `[client:orchestrator] sent (${sent.delivery}) AgentMessage ${sent.message?.messageId}`,
  );
  console.log(`[client:orchestrator] waiting for reply...`);

  const reply = await waitForAgentMessage(client, 30_000);
  console.log(
    `[client:orchestrator] reply AgentMessage ${reply.messageId}: "${reply.body.text}"`,
  );
  await client.disconnect();
}

async function main(): Promise<void> {
  const [, , mode, arg1, arg2, arg3] = process.argv;
  if (!mode || (mode !== "server" && mode !== "client")) usage();

  if (mode === "server") {
    await runServer(resolve(arg1 ?? DEFAULT_SOCKET));
    return;
  }

  if (!arg1 || (arg1 !== "orchestrator" && arg1 !== "agent")) usage();
  const socketPath = resolve(arg2 ?? DEFAULT_SOCKET);
  if (arg1 === "agent") {
    await runAgentClient(socketPath);
    return;
  }
  await runOrchestratorClient(socketPath, arg3 ?? "Hello from orchestrator");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
