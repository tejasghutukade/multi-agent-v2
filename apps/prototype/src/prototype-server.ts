import { randomUUID } from "node:crypto";

import { NodeUnixSocketEndpoint } from "@broker/broker-transport-unix";
import type { UnixSocketConnection } from "@contracts/ports/unix-socket-endpoint";
import {
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parseMessageId,
  parseProjectId,
  type AgentId,
} from "@contracts/ids";
import type { ConnectionPrincipal } from "@contracts/ports/connection-identity";
import {
  SEND_AGENT_MESSAGE_REQUEST_TYPE,
  parseSendAgentMessageRequest,
  withTrustedSender,
  type SendAgentMessageResponse,
} from "@contracts/wire/agent-message-wire";
import { MessageValidationError } from "@contracts/errors";
import { ConflictingRunResultError } from "@contracts/ports/run-result-repository";
import type { RunResult } from "@contracts/runs";
import type { TaskRecord } from "@contracts/tasks";
import type { InMemoryConnectionIdentityRegistry } from "@broker-core/infrastructure/connection-identity/in-memory-connection-identity-registry";

import type { PrototypeComposition } from "./composition.js";
import type { ActiveRun } from "./prototype-task-service.js";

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
  agents?: Array<{ id: string; name: string; role: string; description: string }>;
  spawned?: boolean;
  delivered?: string;
  released?: boolean;
  surfaceId?: string;
  agentId?: string;
  taskId?: string;
  runId?: string;
  command?: string;
  result?: RunResult | null;
  task?: TaskRecord | null;
  results?: RunResult[];
  active?: ActiveRun | null;
  error?: string;
};

function recipientAgentId(principal: ConnectionPrincipal): AgentId {
  if (principal.kind === "orchestrator" || principal.kind === "stage_router") {
    return principal.auth.holderAgentId;
  }
  return principal.agentId;
}

function senderAgentId(registry: InMemoryConnectionIdentityRegistry, connectionId: string): AgentId {
  const state = registry.get(connectionId);
  if (state.status !== "authenticated") {
    throw new Error("send requires an authenticated connection");
  }
  if (state.principal.kind === "orchestrator" || state.principal.kind === "stage_router") {
    return state.principal.auth.holderAgentId;
  }
  return state.principal.agentId;
}

function requireOrchestrator(registry: InMemoryConnectionIdentityRegistry, connectionId: string): void {
  const state = registry.get(connectionId);
  if (state.status !== "authenticated" || state.principal.kind !== "orchestrator") {
    throw new Error("command requires an authenticated orchestrator connection");
  }
}

function requireAgent(registry: InMemoryConnectionIdentityRegistry, connectionId: string): AgentId {
  const state = registry.get(connectionId);
  if (state.status !== "authenticated" || state.principal.kind !== "agent") {
    throw new Error("command requires an authenticated agent connection");
  }
  return state.principal.agentId;
}

function validateCredentials(
  credentials: OrchestratorCredentials | AgentCredentials,
): string | null {
  if (credentials.kind === "orchestrator") {
    if (!credentials.projectId) return "orchestrator: projectId is required";
    if (!credentials.holderAgentId) return "orchestrator: holderAgentId is required";
    if (!credentials.holderInstanceId) return "orchestrator: holderInstanceId is required";
    if (credentials.fencingToken < 1) return "orchestrator: fencingToken must be >= 1";
    return null;
  }
  if (!credentials.projectId) return "agent: projectId is required";
  if (!credentials.agentId) return "agent: agentId is required";
  if (!credentials.connectionId) return "agent: connectionId is required";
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

function writeJson(connection: UnixSocketConnection, response: WireResponse): void {
  connection.write(`${JSON.stringify(response)}\n`);
}

export async function startPrototypeServer(root: PrototypeComposition): Promise<NodeUnixSocketEndpoint> {
  const { registry, delivery, writers, config } = root;
  const identityRegistry = registry as InMemoryConnectionIdentityRegistry;
  const endpoint = new NodeUnixSocketEndpoint({ socketPath: config.socketPath });

  await endpoint.listen((connection) => {
    const connectionId = connection.id;
    writers.set(connectionId, (line) => connection.write(line.endsWith("\n") ? line : `${line}\n`));
    let buffer = "";

    console.log(`[prototype] connection opened: ${connectionId}`);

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
            writeJson(connection, { id: "unknown", ok: false, error: "invalid JSON" });
            continue;
          }

          try {
            await handleLine(trimmed, payload, connection, connectionId, root, identityRegistry);
          } catch (error) {
            writeJson(connection, {
              id: payload.id ?? "unknown",
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      })();
    });

    connection.onClose(() => {
      writers.delete(connectionId);
      const state = identityRegistry.get(connectionId);
      if (state.status === "authenticated") {
        delivery.onClientDisconnected(recipientAgentId(state.principal));
      }
      identityRegistry.clear(connectionId);
      console.log(`[prototype] connection closed: ${connectionId}`);
    });
  });

  console.log(`[prototype] listening on ${config.socketPath}`);
  console.log(`[prototype] projectLocation=${config.projectLocation} live=${config.live}`);
  return endpoint;
}

async function handleLine(
  trimmed: string,
  payload: { id?: string; type?: string },
  connection: UnixSocketConnection,
  connectionId: string,
  root: PrototypeComposition,
  registry: InMemoryConnectionIdentityRegistry,
): Promise<void> {
  const { delivery, spawn, tasks } = root;

  if (payload.type === "present_identity") {
    const request = payload as PresentIdentityRequest;
    if (registry.get(connectionId).status === "authenticated") {
      writeJson(connection, {
        id: request.id,
        ok: false,
        error: "identity already bound on this connection",
      });
      return;
    }
    const validationError = validateCredentials(request.credentials);
    if (validationError) {
      writeJson(connection, { id: request.id, ok: false, error: validationError });
      return;
    }
    const principal = bindCredentials(registry, connectionId, request.credentials);
    writeJson(connection, { id: request.id, ok: true, identity: principal });
    const agentId = recipientAgentId(principal);
    const pushed = await delivery.onClientConnected(agentId, connectionId);
    if (pushed > 0) {
      console.log(`[prototype] pushed ${pushed} message(s) to ${agentId} on connect`);
    }
    return;
  }

  if (payload.type === "list_agents") {
    requireOrchestrator(registry, connectionId);
    const agents = await spawn.listAgents();
    writeJson(connection, { id: payload.id ?? "unknown", ok: true, agents });
    return;
  }

  if (payload.type === "spawn_agent") {
    requireOrchestrator(registry, connectionId);
    const body = payload as {
      id: string;
      type: "spawn_agent";
      persona?: string;
      message?: string;
    };
    if (!body.persona || !body.message) {
      writeJson(connection, {
        id: body.id,
        ok: false,
        error: "spawn_agent requires persona and message",
      });
      return;
    }
    const from = senderAgentId(registry, connectionId);
    const result = await spawn.spawn({
      personaId: body.persona,
      messageText: body.message,
      from,
    });
    const response: WireResponse = {
      id: body.id,
      ok: true,
      spawned: result.spawned,
      delivered: result.delivered,
      agentId: String(result.agentId),
      taskId: String(result.taskId),
      runId: String(result.runId),
    };
    if (result.surfaceId) response.surfaceId = String(result.surfaceId);
    if (result.command) response.command = result.command;
    writeJson(connection, response);
    console.log(
      `[prototype] spawn_agent persona=${body.persona} spawned=${result.spawned} delivered=${result.delivered} task=${result.taskId}`,
    );
    return;
  }

  if (payload.type === "release_agent") {
    requireOrchestrator(registry, connectionId);
    const body = payload as { id?: string; type: "release_agent"; agentId?: string };
    const requestId = body.id ?? "unknown";
    if (!body.agentId || typeof body.agentId !== "string") {
      writeJson(connection, {
        id: requestId,
        ok: false,
        error: "release_agent requires agentId",
      });
      return;
    }
    const result = await spawn.release(parseAgentId(body.agentId));
    const response: WireResponse = {
      id: requestId,
      ok: true,
      released: result.released,
      agentId: String(result.agentId),
    };
    if (result.surfaceId) response.surfaceId = String(result.surfaceId);
    writeJson(connection, response);
    console.log(
      `[prototype] release_agent agentId=${body.agentId} released=${result.released}`,
    );
    return;
  }

  if (payload.type === "publish_run_result") {
    const body = payload as {
      id?: string;
      type: "publish_run_result";
      outcome?: string;
      summary?: string;
      artifactIds?: string[];
      warnings?: string[];
      nextActions?: string[];
      data?: Record<string, unknown>;
    };
    const requestId = body.id ?? "unknown";
    try {
      const agentId = requireAgent(registry, connectionId);
      if (!body.outcome || typeof body.outcome !== "string") {
        writeJson(connection, {
          id: requestId,
          ok: false,
          error: "publish_run_result requires outcome",
        });
        return;
      }
      if (!body.summary || typeof body.summary !== "string") {
        writeJson(connection, {
          id: requestId,
          ok: false,
          error: "publish_run_result requires summary",
        });
        return;
      }
      const result = await tasks.publish(agentId, {
        outcome: body.outcome,
        summary: body.summary,
        ...(body.artifactIds !== undefined ? { artifactIds: body.artifactIds } : {}),
        ...(body.warnings !== undefined ? { warnings: body.warnings } : {}),
        ...(body.nextActions !== undefined ? { nextActions: body.nextActions } : {}),
        ...(body.data !== undefined ? { data: body.data } : {}),
      });
      writeJson(connection, {
        id: requestId,
        ok: true,
        result,
        taskId: String(result.taskId),
        runId: String(result.runId),
        agentId: String(result.agentId),
      });
      console.log(
        `[prototype] publish_run_result agent=${agentId} run=${result.runId} outcome=${result.outcome}`,
      );
    } catch (error) {
      const message =
        error instanceof ConflictingRunResultError
          ? error.message
          : error instanceof Error
            ? error.message
            : "publish failed";
      writeJson(connection, { id: requestId, ok: false, error: message });
    }
    return;
  }

  if (payload.type === "get_task_status") {
    requireOrchestrator(registry, connectionId);
    const body = payload as {
      id?: string;
      type: "get_task_status";
      taskId?: string;
      runId?: string;
      agentId?: string;
    };
    const requestId = body.id ?? "unknown";
    const view = await tasks.status({
      ...(body.taskId !== undefined ? { taskId: body.taskId } : {}),
      ...(body.runId !== undefined ? { runId: body.runId } : {}),
      ...(body.agentId !== undefined ? { agentId: body.agentId } : {}),
    });
    writeJson(connection, {
      id: requestId,
      ok: true,
      task: view.task,
      result: view.result,
      results: view.results,
      active: view.active,
    });
    return;
  }

  if (payload.type === SEND_AGENT_MESSAGE_REQUEST_TYPE) {
    let requestId = payload.id ?? "unknown";
    try {
      if (registry.get(connectionId).status !== "authenticated") {
        writeJson(connection, {
          id: requestId,
          ok: false,
          error: "send requires an authenticated connection",
        } as WireResponse);
        return;
      }
      const request = parseSendAgentMessageRequest(trimmed);
      requestId = request.id;
      const trusted = withTrustedSender(request.message, senderAgentId(registry, connectionId));
      const outcome = await delivery.deliver(trusted);
      const response: SendAgentMessageResponse = {
        id: request.id,
        ok: true,
        delivery: outcome,
        message: trusted,
      };
      connection.write(`${JSON.stringify(response)}\n`);
      console.log(
        `[prototype] send ${String(trusted.from)} -> ${String(trusted.to)}: ${outcome}`,
      );
    } catch (error) {
      const message =
        error instanceof MessageValidationError
          ? error.message
          : error instanceof Error
            ? error.message
            : "send failed";
      connection.write(
        `${JSON.stringify({ id: requestId, ok: false, error: message } satisfies SendAgentMessageResponse)}\n`,
      );
    }
    return;
  }

  if (payload.type === "acknowledge") {
    const body = payload as { id?: string; type: "acknowledge"; messageId?: string };
    const requestId = body.id ?? "unknown";
    if (registry.get(connectionId).status !== "authenticated") {
      writeJson(connection, {
        id: requestId,
        ok: false,
        error: "acknowledge requires an authenticated connection",
      });
      return;
    }
    if (!body.messageId || typeof body.messageId !== "string") {
      writeJson(connection, {
        id: requestId,
        ok: false,
        error: "acknowledge requires messageId",
      });
      return;
    }
    await delivery.acknowledge(parseMessageId(body.messageId));
    writeJson(connection, { id: requestId, ok: true });
    console.log(`[prototype] ack ${body.messageId}`);
    return;
  }

  writeJson(connection, {
    id: payload.id ?? "unknown",
    ok: false,
    error: `unknown message type "${String(payload.type)}"`,
  });
}

export function newRequestId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}
