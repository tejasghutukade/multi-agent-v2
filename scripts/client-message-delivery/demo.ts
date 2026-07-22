/**
 * Client message delivery service demo — single intermediary for connect + deliver.
 *
 * Messages on the wire use the full AgentMessage contract (send + receive).
 *
 * Terminal 1: server (uses BrokerClientMessageDeliveryService)
 * Terminal 2: orchestrator (send while agent offline)
 * Terminal 3: agent (connect later, receives saved message)
 *
 * Usage:
 *   npm run delivery:demo -- server [socketPath]
 *   npm run delivery:demo -- client orchestrator [socketPath] [message]
 *   npm run delivery:demo -- client agent [socketPath]
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  NodeUnixSocketEndpoint,
  NodeUnixSocketEndpointClient,
} from "../../packages/broker-transport-unix/src/node-unix-socket-endpoint.js";
import { BrokerClientMessageDeliveryService } from "../../packages/broker-core/src/application/client-message-delivery-service.js";
import { InMemoryConnectionIdentityRegistry } from "../../packages/broker-core/src/infrastructure/connection-identity/in-memory-connection-identity-registry.js";
import { FakeClock } from "../../packages/broker-core/src/infrastructure/in-memory/fake-clock.js";
import { InMemoryMessageRepository } from "../../packages/broker-core/src/infrastructure/in-memory/in-memory-message-repository.js";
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

const DEFAULT_SOCKET = join(process.cwd(), ".pi", "multi-agent-v2", "delivery-demo.sock");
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
  delivery?: "delivered" | "saved";
  error?: string;
};

function usage(): never {
  console.log(`
Client message delivery service demo

  npm run delivery:demo -- server [socketPath]
  npm run delivery:demo -- client orchestrator [socketPath] [message]
  npm run delivery:demo -- client agent [socketPath]

Run server → orchestrator (agent offline) → agent.

Default socket path: ${DEFAULT_SOCKET}
`);
  process.exit(1);
}

function formatPrincipal(principal: ConnectionPrincipal): string {
  if (principal.kind === "orchestrator") {
    return `kind=orchestrator holderAgentId=${principal.auth.holderAgentId}`;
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

function recipientAgentId(principal: ConnectionPrincipal): AgentId {
  if (principal.kind === "orchestrator") {
    return principal.auth.holderAgentId;
  }
  return principal.agentId;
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

async function runServer(socketPath: string): Promise<void> {
  const registry = new InMemoryConnectionIdentityRegistry();
  const writers = new Map<string, (line: string) => boolean>();

  const deliveryService = new BrokerClientMessageDeliveryService(
    new InMemoryMessageRepository(),
    (connectionId, message) => {
      const write = writers.get(connectionId);
      if (!write) return false;
      return write(serializeAgentMessageNotification(message));
    },
    new FakeClock(),
  );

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
            if (registry.get(connectionId).status === "authenticated") {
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
              connection.write(
                `${JSON.stringify({ id: request.id, ok: false, error: validationError } satisfies WireResponse)}\n`,
              );
              continue;
            }

            const principal = bindCredentials(registry, connectionId, request.credentials);
            const agentId = recipientAgentId(principal);
            console.log(`[server] ${connectionId} identity accepted: ${formatPrincipal(principal)}`);

            connection.write(
              `${JSON.stringify({ id: request.id, ok: true, identity: principal } satisfies WireResponse)}\n`,
            );

            const pushed = await deliveryService.onClientConnected(agentId, connectionId);
            if (pushed > 0) {
              console.log(
                `[server] delivery service pushed ${pushed} message(s) to ${agentId} on connect`,
              );
            }
            continue;
          }

          if (payload.type === SEND_AGENT_MESSAGE_REQUEST_TYPE) {
            const responseLine = await handleSendAgentMessage(
              trimmed,
              connectionId,
              registry,
              (message) => deliveryService.deliver(message),
              (id) => senderAgentId(registry, id),
            );
            const response = JSON.parse(responseLine) as {
              ok: boolean;
              delivery?: string;
              message?: { from: string; to: string; body: { text: string } };
            };
            if (response.ok && response.message) {
              console.log(
                `[server] delivery service ${response.delivery} ${response.message.from} -> ${response.message.to}: "${response.message.body.text}"`,
              );
            }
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
        deliveryService.onClientDisconnected(recipientAgentId(state.principal));
      }
      registry.clear(connectionId);
      console.log(`[server] connection closed: ${connectionId}`);
    });
  });

  console.log(`[server] listening on ${socketPath}`);
  console.log(`[server] using BrokerClientMessageDeliveryService`);
  console.log("[server] run orchestrator first, then agent");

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

async function runOrchestratorClient(socketPath: string, body: string): Promise<void> {
  const client = new NodeUnixSocketEndpointClient({ socketPath });
  await client.connect();
  console.log(`[client:orchestrator] connected`);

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
    `[client:orchestrator] ${sent.delivery} AgentMessage ${sent.message?.messageId} → ${DEMO_SPECIALIST}`,
  );
  await client.disconnect();
}

async function runAgentClient(socketPath: string): Promise<void> {
  const client = new NodeUnixSocketEndpointClient({ socketPath });
  await client.connect();
  console.log(`[client:agent] connected`);

  const incomingPromise = waitForAgentMessage(client, 60_000);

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

  const incoming = await incomingPromise;
  console.log(
    `[client:agent] received AgentMessage ${incoming.messageId} from ${incoming.from}: "${incoming.body.text}"`,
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
  if (!existsSync(socketPath) && mode === "client") {
    console.error(`socket not found: ${socketPath} — start the server first`);
    process.exit(1);
  }

  if (arg1 === "agent") {
    await runAgentClient(socketPath);
    return;
  }
  await runOrchestratorClient(socketPath, arg3 ?? "Message waiting for you");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
