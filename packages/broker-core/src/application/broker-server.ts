import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";

import { UnixSocketServer } from "@broker/broker-transport-unix";
import type { JsonRpcRequest, JsonRpcResponse } from "@broker/broker-transport-unix";
import type { AgentId, InstanceId, MessageId, ProjectId, RunId, TaskId, WorkspaceId } from "@contracts/ids";
import type { StructuredLifecycleEvent } from "./lifecycle-event-mapper";
import { parseConnectionId } from "@contracts/ids";
import { AgentAlreadyRegisteredError } from "@contracts/errors";
import type { SystemEvent } from "@contracts/events";
import type {
  BrokerClient,
  AuthenticateRequest,
  DisconnectRequest,
  HeartbeatRequest,
  MessagePrincipal,
  ReconnectRequest,
  RegisterAgentRequest,
  ReleaseRequest,
  SpawnRequest,
  RecoverRequest,
  GetEventsFilter,
  PublishRunResultRequest,
  RegisterArtifactRequest,
} from "@contracts/ports/broker-client";
import type { Clock } from "@contracts/ports/clock";
import type { ConnectionPrincipal } from "@contracts/ports/connection-identity";
import type { MessageRepository } from "@contracts/ports/message-repository";
import type { AgentView } from "@contracts/agents";
import type { AgentMessage } from "@contracts/messages";

import { BrokerClientMessageDeliveryService } from "./client-message-delivery-service.js";
import { BrokerConnectionMethodGuard } from "../infrastructure/connection-identity/broker-connection-method-guard.js";
import { InMemoryConnectionIdentityRegistry } from "../infrastructure/connection-identity/in-memory-connection-identity-registry.js";
import { SocketConnectionBridge } from "../infrastructure/connection-identity/socket-connection-bridge.js";

export interface BrokerServerOptions {
  socketPath: string;
  messages: MessageRepository;
  clock: Clock;
}

export class BrokerServer {
  private server: UnixSocketServer | null = null;
  private readonly registry = new InMemoryConnectionIdentityRegistry();
  private readonly guard = new BrokerConnectionMethodGuard();
  private readonly bridge: SocketConnectionBridge;
  private readonly delivery: BrokerClientMessageDeliveryService;
  /** Event-subscription teardown keyed by the subscriber socket (M6R-5). */
  private readonly eventSubs = new Map<Socket, () => void>();

  constructor(
    private readonly broker: BrokerClient,
    private readonly options: BrokerServerOptions,
  ) {
    this.bridge = new SocketConnectionBridge(this.registry);
    this.delivery = new BrokerClientMessageDeliveryService(
      options.messages,
      (connectionId, message) => this.pushToConnection(connectionId, message),
      options.clock,
    );
  }

  async start(): Promise<void> {
    this.server = new UnixSocketServer(
      this.options.socketPath,
      (request, socket) => this.dispatch(request, socket),
      (socket) => this.handleDisconnect(socket),
    );
    this.broker.setDeliverySink((message) => {
      this.delivery.pushLive(message);
    });
    await this.server.start();
  }

  async stop(): Promise<void> {
    if (this.server) {
      await this.server.stop();
      this.server = null;
    }
  }

  private pushToConnection(connectionId: string, message: AgentMessage): boolean {
    const socket = this.bridge.socketFor(connectionId);
    if (!socket || !this.server) return false;
    return (
      this.server.push(socket, {
        id: randomUUID(),
        method: "message",
        params: { message },
      }) !== false
    );
  }

  private connectionIdFor(socket: Socket): string {
    return this.bridge.enroll(socket);
  }

  /** Overlay durable AgentView.connected with socket live presence. */
  private withSocketPresence(view: AgentView): AgentView {
    return { ...view, connected: this.delivery.isConnected(view.agentId) };
  }

  private requireMessagePrincipal(connectionId: string): MessagePrincipal {
    const state = this.registry.get(connectionId);
    if (state.status !== "authenticated") {
      throw new Error("send requires an authenticated connection");
    }
    return this.registry.toMessagePrincipal(state.principal);
  }

  private recipientAgentId(principal: ConnectionPrincipal): AgentId {
    if (principal.kind === "orchestrator" || principal.kind === "stage_router") {
      return principal.auth.holderAgentId;
    }
    return principal.agentId;
  }

  private async dispatch(request: JsonRpcRequest, socket: Socket): Promise<JsonRpcResponse> {
    try {
      const result = await this.invoke(request, socket);
      return { id: request.id, ok: true, result };
    } catch (error) {
      return {
        id: request.id,
        ok: false,
        error: { code: "broker_error", message: (error as Error).message },
      };
    }
  }

  private async invoke(request: JsonRpcRequest, socket: Socket): Promise<unknown> {
    const connectionId = this.connectionIdFor(socket);
    this.guard.assertAllowed(request.method, this.registry.get(connectionId));

    switch (request.method) {
      case "authenticate": {
        const params = request.params as AuthenticateRequest;
        const result = await this.broker.authenticate(params);
        const kind = params.kind ?? "orchestrator";
        const auth = {
          projectId: params.projectId,
          kind,
          holderAgentId: params.holderAgentId,
          holderInstanceId: params.holderInstanceId,
          fencingToken: params.fencingToken,
        };
        if (kind === "stage_router") {
          this.registry.bindStageRouter(connectionId, auth);
        } else {
          this.registry.bindOrchestrator(connectionId, auth);
        }
        // Stamp lastHeartbeatAt so HeartbeatMonitor does not mark the router
        // disconnected before the daemon's periodic heartbeats begin.
        await this.broker.heartbeat({
          agentId: params.holderAgentId,
          connectionId: parseConnectionId(connectionId),
          status: "ready",
        });
        await this.delivery.onClientConnected(params.holderAgentId, connectionId);
        return result;
      }
      case "register": {
        const params = request.params as RegisterAgentRequest;
        await this.bindAgent(params);
        const agentConnectionId = params.connectionId ?? parseConnectionId("anon");
        this.registry.bindAgent(connectionId, params.agentId, params.projectId, agentConnectionId);
        await this.delivery.onClientConnected(params.agentId, connectionId);
        return { agentId: params.agentId, status: params.status ?? "ready" };
      }
      case "heartbeat":
        return this.broker.heartbeat(request.params as HeartbeatRequest);
      case "disconnect":
        return this.broker.disconnect(request.params as DisconnectRequest);
      case "reconnect": {
        const result = await this.broker.reconnect(request.params as ReconnectRequest);
        this.registry.bindAgent(
          connectionId,
          result.agentId,
          projectIdFromAgentId(result.agentId),
          result.connectionId,
        );
        await this.delivery.onClientConnected(result.agentId, connectionId);
        return result;
      }
      case "send": {
        const params = request.params as { message: AgentMessage };
        const principal = this.requireMessagePrincipal(connectionId);
        return this.broker.send(params.message, principal);
      }
      case "acknowledge":
        return this.broker.acknowledge(
          (request.params as { messageId: AgentMessage["messageId"] }).messageId,
        );
      case "listAgents": {
        const views = await this.broker.listAgents(
          (request.params as { filter?: never })?.filter,
        );
        return views.map((view) => this.withSocketPresence(view));
      }
      case "listWorkspaces": {
        const projectId = (request.params as { projectId: ProjectId }).projectId;
        return this.broker.listWorkspaces(projectId);
      }
      case "releaseWorkspace": {
        const workspaceId = (request.params as { workspaceId: WorkspaceId }).workspaceId;
        await this.broker.releaseWorkspace(workspaceId);
        return { ok: true };
      }
      case "getTask":
        return this.broker.getTask((request.params as { taskId: never }).taskId);
      case "getSpawn":
        return this.broker.getSpawn((request.params as { idempotencyKey: string }).idempotencyKey);
      case "getRun":
        return this.broker.getRun((request.params as { runId: RunId }).runId);
      case "getRunResult":
        return this.broker.getRunResult((request.params as { runId: RunId }).runId);
      case "listTaskRuns":
        return this.broker.listTaskRuns((request.params as { taskId: TaskId }).taskId);
      case "getTaskResult":
        return this.broker.getTaskResult((request.params as { taskId: TaskId }).taskId);
      case "publishRunResult": {
        const principal = this.requireMessagePrincipal(connectionId);
        if (principal.kind !== "agent") {
          throw new Error("publishRunResult requires an authenticated agent connection");
        }
        const params = request.params as PublishRunResultRequest;
        return this.broker.publishRunResult({ ...params, principal });
      }
      case "registerArtifact": {
        const principal = this.requireMessagePrincipal(connectionId);
        if (principal.kind !== "agent") {
          throw new Error("registerArtifact requires an authenticated agent connection");
        }
        const params = request.params as RegisterArtifactRequest;
        return this.broker.registerArtifact({ ...params, principal });
      }
      case "getEvents":
        return this.broker.getEvents((request.params as GetEventsFilter) ?? undefined);
      case "getAgent": {
        const view = await this.broker.getAgent(
          (request.params as { agentId: AgentId }).agentId,
        );
        return view ? this.withSocketPresence(view) : null;
      }
      case "getMessage":
        return this.broker.getMessage((request.params as { messageId: MessageId }).messageId);
      case "subscribe":
        return this.subscribe(socket);
      case "unsubscribe":
        this.unsubscribe(socket);
        return { ok: true };
      case "requestSpawn": {
        const params = request.params as SpawnRequest;
        const auth = this.registry.requirePrivilegedRouter(connectionId);
        return this.broker.requestSpawn(auth, params);
      }
      case "requestRelease": {
        const params = request.params as ReleaseRequest;
        const auth = this.registry.requirePrivilegedRouter(connectionId);
        const receipt = await this.broker.requestRelease(auth, params);
        this.delivery.onClientDisconnected(params.agentId);
        return receipt;
      }
      case "ingestLifecycle": {
        const p = request.params as { event: StructuredLifecycleEvent };
        return this.broker.ingestLifecycle(p.event);
      }
      case "acquireOrchestratorLease": {
        const p = request.params as {
          projectId: ProjectId;
          holderAgentId: AgentId;
          holderInstanceId: InstanceId;
        };
        return this.broker.acquireOrchestratorLease(
          p.projectId,
          p.holderAgentId,
          p.holderInstanceId,
        );
      }
      case "acquireStageRouterLease": {
        const p = request.params as {
          projectId: ProjectId;
          holderAgentId: AgentId;
          holderInstanceId: InstanceId;
        };
        return this.broker.acquireStageRouterLease(
          p.projectId,
          p.holderAgentId,
          p.holderInstanceId,
        );
      }
      case "reconcile": {
        const auth = this.registry.requireOrchestrator(connectionId);
        return this.broker.reconcile(auth);
      }
      case "recover": {
        const auth = this.registry.requireOrchestrator(connectionId);
        return this.broker.recover(auth, request.params as RecoverRequest);
      }
      case "retryOrphanedTasks": {
        const auth = this.registry.requireOrchestrator(connectionId);
        return this.broker.retryOrphanedTasks(auth, request.params as never);
      }
      default:
        throw new Error(`unknown broker method: ${request.method}`);
    }
  }

  /**
   * Register a freshly-spawned agent. The spawn flow pre-registers the agent
   * record (status `starting`); if it already exists, claim it for this
   * connection via heartbeat rather than re-inserting.
   */
  private async bindAgent(params: RegisterAgentRequest): Promise<void> {
    try {
      await this.broker.register(params);
    } catch (error) {
      if (error instanceof AgentAlreadyRegisteredError) {
        const connectionId = params.connectionId ?? parseConnectionId("anon");
        const existing = await this.broker.getAgent(params.agentId);
        if (existing && existing.status === "starting") {
          await this.broker.heartbeat({ agentId: params.agentId, connectionId, status: "connecting" });
          await this.broker.heartbeat({ agentId: params.agentId, connectionId, status: "ready" });
          return;
        }
        await this.broker.heartbeat({
          agentId: params.agentId,
          connectionId,
          ...(params.status ? { status: params.status } : {}),
        });
        return;
      }
      throw error;
    }
  }

  private subscribe(socket: Socket): { subscribed: true } {
    this.unsubscribe(socket);
    const unsub = this.broker.subscribe((event: SystemEvent) => {
      const delivered = this.server?.push(socket, {
        id: randomUUID(),
        method: "event",
        params: { event },
      });
      if (delivered === false) this.unsubscribe(socket);
    });
    this.eventSubs.set(socket, unsub);
    return { subscribed: true };
  }

  private unsubscribe(socket: Socket): void {
    const unsub = this.eventSubs.get(socket);
    if (unsub) {
      unsub();
      this.eventSubs.delete(socket);
    }
  }

  private handleDisconnect(socket: Socket): void {
    this.unsubscribe(socket);
    const connectionId = this.bridge.connectionIdFor(socket);
    if (connectionId) {
      const state = this.registry.get(connectionId);
      if (state.status === "authenticated") {
        this.delivery.onClientDisconnected(this.recipientAgentId(state.principal));
      }
      this.bridge.release(socket);
    }
  }
}

/** Agent ids follow the `projectId:persona:suffix` convention. */
function projectIdFromAgentId(agentId: AgentId): ProjectId {
  const prefix = String(agentId).split(":")[0];
  return (prefix ?? String(agentId)) as ProjectId;
}
