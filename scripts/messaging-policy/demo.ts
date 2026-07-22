/**
 * Messaging policy demo — pluggable who-can-message-whom rules on delivery.
 *
 * Policy file: scripts/messaging-policy/policy.json
 *   orchestrator → reviewer ✓
 *   orchestrator → coder ✓
 *   reviewer → coder ✓
 *   coder → reviewer ✗ (structured rejection receipt)
 *
 * Terminal 1: server
 * Terminal 2: orchestrator sends to reviewer (allowed, saved while offline)
 * Terminal 3: coder sends to reviewer (denied — receipt.status=rejected)
 * Terminal 4: reviewer connects (receives saved message)
 *
 * Usage:
 *   npm run policy:demo -- server [policyPath] [socketPath]
 *   npm run policy:demo -- client <role> [socketPath] [toRole] [message]
 *
 * Roles: orchestrator | reviewer | coder
 * To roles (for send): reviewer | coder | orchestrator
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  NodeUnixSocketEndpoint,
  NodeUnixSocketEndpointClient,
} from "../../packages/broker-transport-unix/src/node-unix-socket-endpoint.js";
import { PolicyGatedClientMessageDeliveryService } from "../../packages/broker-core/src/application/policy-gated-client-message-delivery-service.js";
import { InMemoryConnectionIdentityRegistry } from "../../packages/broker-core/src/infrastructure/connection-identity/in-memory-connection-identity-registry.js";
import { FakeClock } from "../../packages/broker-core/src/infrastructure/in-memory/fake-clock.js";
import { InMemoryMessageRepository } from "../../packages/broker-core/src/infrastructure/in-memory/in-memory-message-repository.js";
import { loadAgentRoutingPolicy } from "../../packages/broker-core/src/infrastructure/messaging-policy/agent-routing-policy.js";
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
import { handleSendAgentMessageWithResult } from "../shared/demo-message-handlers.js";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_POLICY = join(SCRIPT_DIR, "policy.json");
const DEFAULT_SOCKET = join(process.cwd(), ".pi", "multi-agent-v2", "policy-demo.sock");
const DEMO_PROJECT = parseProjectId("demo");
const DEMO_ORCHESTRATOR = parseAgentId("demo:orchestrator");
const DEMO_REVIEWER = parseAgentId("demo:reviewer:1");
const DEMO_CODER = parseAgentId("demo:coder:1");
const DEMO_INSTANCE = parseInstanceId("inst-demo");

type Role = "orchestrator" | "reviewer" | "coder";

const ROLE_AGENT: Record<Role, AgentId> = {
  orchestrator: DEMO_ORCHESTRATOR,
  reviewer: DEMO_REVIEWER,
  coder: DEMO_CODER,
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
  receipt?: { messageId: string; status: string; reason?: string };
  error?: string;
};

function usage(): never {
  console.log(`
Messaging policy demo

  npm run policy:demo -- server [policyPath] [socketPath]
  npm run policy:demo -- client <role> [socketPath] [toRole] [message]

Roles: orchestrator | reviewer | coder

Policy (default ${DEFAULT_POLICY}):
  orchestrator → reviewer, coder
  reviewer → coder
  coder → reviewer  (denied)

Examples:
  npm run policy:demo -- server
  npm run policy:demo -- client orchestrator .pi/multi-agent-v2/policy-demo.sock reviewer "hello"
  npm run policy:demo -- client coder .pi/multi-agent-v2/policy-demo.sock reviewer "blocked"
  npm run policy:demo -- client reviewer .pi/multi-agent-v2/policy-demo.sock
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

function credentialsForRole(role: Role): OrchestratorCredentials | AgentCredentials {
  if (role === "orchestrator") {
    return {
      kind: "orchestrator",
      projectId: String(DEMO_PROJECT),
      holderAgentId: String(DEMO_ORCHESTRATOR),
      holderInstanceId: String(DEMO_INSTANCE),
      fencingToken: 1,
    };
  }

  return {
    kind: "agent",
    projectId: String(DEMO_PROJECT),
    agentId: String(ROLE_AGENT[role]),
    connectionId: `${role}-conn-1`,
  };
}

function parseRole(value: string | undefined): Role {
  if (value === "orchestrator" || value === "reviewer" || value === "coder") {
    return value;
  }
  usage();
}

async function runServer(policyPath: string, socketPath: string): Promise<void> {
  const canDeliver = loadAgentRoutingPolicy(policyPath);
  const registry = new InMemoryConnectionIdentityRegistry();
  const writers = new Map<string, (line: string) => boolean>();

  const deliveryService = new PolicyGatedClientMessageDeliveryService(
    new InMemoryMessageRepository(),
    (connectionId, message) => {
      const write = writers.get(connectionId);
      if (!write) return false;
      return write(serializeAgentMessageNotification(message));
    },
    new FakeClock(),
    canDeliver,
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
                `[server] policy-gated delivery pushed ${pushed} message(s) to ${agentId} on connect`,
              );
            }
            continue;
          }

          if (payload.type === SEND_AGENT_MESSAGE_REQUEST_TYPE) {
            const responseLine = await handleSendAgentMessageWithResult(
              trimmed,
              connectionId,
              registry,
              (message) => deliveryService.deliver(message),
              (id) => senderAgentId(registry, id),
            );
            const response = JSON.parse(responseLine) as WireResponse & {
              message?: { from: string; to: string; body: { text: string } };
            };
            if (response.ok && response.message) {
              console.log(
                `[server] allowed ${response.delivery} ${response.message.from} -> ${response.message.to}: "${response.message.body.text}"`,
              );
            } else if (response.receipt) {
              console.log(
                `[server] rejected ${response.receipt.messageId} reason=${response.receipt.reason ?? "unknown"}`,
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
  console.log(`[server] policy: ${policyPath}`);
  console.log("[server] allowed: orchestrator→reviewer/coder, reviewer→coder");
  console.log("[server] denied:  coder→reviewer (structured rejection receipt)");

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

async function runSenderClient(
  role: Role,
  socketPath: string,
  toRole: Role,
  body: string,
): Promise<void> {
  const client = new NodeUnixSocketEndpointClient({ socketPath });
  await client.connect();
  console.log(`[client:${role}] connected`);

  const identity = await presentIdentity(client, credentialsForRole(role));
  if (!identity.ok) {
    console.error(`[client:${role}] identity rejected: ${identity.error}`);
    process.exit(1);
  }

  const from = ROLE_AGENT[role];
  const to = ROLE_AGENT[toRole];
  const outbound = draftAgentMessage({
    projectId: DEMO_PROJECT,
    from,
    to,
    text: body,
  });
  const sent = await sendAgentMessage(client, outbound);
  if (!sent.ok) {
    if (sent.receipt) {
      console.log(
        `[client:${role}] rejected receipt messageId=${sent.receipt.messageId} status=${sent.receipt.status} reason=${sent.receipt.reason ?? "unknown"}`,
      );
      await client.disconnect();
      return;
    }
    console.error(`[client:${role}] send failed: ${sent.error}`);
    process.exit(1);
  }

  console.log(
    `[client:${role}] allowed ${sent.delivery} AgentMessage ${sent.message?.messageId} ${from} -> ${to}`,
  );
  await client.disconnect();
}

async function runReceiverClient(role: Role, socketPath: string): Promise<void> {
  const client = new NodeUnixSocketEndpointClient({ socketPath });
  await client.connect();
  console.log(`[client:${role}] connected`);

  const incomingPromise = waitForAgentMessage(client, 60_000);
  const identity = await presentIdentity(client, credentialsForRole(role));
  if (!identity.ok) {
    console.error(`[client:${role}] identity rejected: ${identity.error}`);
    process.exit(1);
  }

  const incoming = await incomingPromise;
  console.log(
    `[client:${role}] received AgentMessage ${incoming.messageId} from ${incoming.from}: "${incoming.body.text}"`,
  );
  await client.disconnect();
}

async function main(): Promise<void> {
  const [, , mode, arg1, arg2, arg3, arg4] = process.argv;
  if (!mode || (mode !== "server" && mode !== "client")) usage();

  if (mode === "server") {
    const firstArg = arg1 ? resolve(arg1) : undefined;
    const policyPath =
      firstArg && firstArg.endsWith(".json")
        ? firstArg
        : resolve(DEFAULT_POLICY);
    const socketPath =
      firstArg && firstArg.endsWith(".sock")
        ? firstArg
        : resolve(arg2 ?? firstArg ?? DEFAULT_SOCKET);
    if (!existsSync(policyPath)) {
      console.error(`policy file not found: ${policyPath}`);
      process.exit(1);
    }
    await runServer(policyPath, socketPath);
    return;
  }

  const role = parseRole(arg1);
  const socketPath = resolve(arg2 ?? DEFAULT_SOCKET);
  if (!existsSync(socketPath)) {
    console.error(`socket not found: ${socketPath} — start the server first`);
    process.exit(1);
  }

  if (arg3 && (arg3 === "reviewer" || arg3 === "coder" || arg3 === "orchestrator")) {
    await runSenderClient(role, socketPath, parseRole(arg3), arg4 ?? "hello");
    return;
  }

  await runReceiverClient(role, socketPath);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
