import { UnixSocketClient, type JsonRpcRequest } from "@broker/broker-transport-unix";
import type { AgentFilter, AgentView } from "@contracts/agents";
import { type AgentId, type InstanceId, type MessageId, type ProjectId, type RunId, type TaskId, type WorkspaceId } from "@contracts/ids";
import type { AgentMessage, MessageReceipt, StoredMessage } from "@contracts/messages";
import type { TaskRecord } from "@contracts/tasks";
import type { RunRecord, RunResult } from "@contracts/runs";
import type { SystemEvent } from "@contracts/events";
import type { OrchestratorAuth, OrchestratorLease } from "@contracts/leases";
import type { WorkspaceHandle } from "@contracts/ports/workspace-manager";
import type { StructuredLifecycleEvent } from "@broker-core/application/lifecycle-event-mapper";
import type {
  AuthenticateRequest,
  AuthenticateResult,
  BrokerClient,
  DisconnectRequest,
  HeartbeatRequest,
  MessagePrincipal,
  ReconnectedAgentResult,
  ReconnectRequest,
  RegisterAgentRequest,
  RegisterAgentResult,
  ReconciliationReport,
  RecoverRequest,
  RecoveryReport,
  ReleaseReceipt,
  ReleaseRequest,
  RetryOrphanedRequest,
  RetryReport,
  SpawnReceipt,
  SpawnRequest,
  PublishRunResultRequest,
  PublishRunResultResult,
  RegisterArtifactRequest,
  RegisterArtifactResult,
  GetSpawnResult,
} from "@contracts/ports/broker-client";
import type { EventHandler, Unsubscribe } from "@contracts/ports/audit-logger";
import type { GetEventsFilter } from "@contracts/ports/broker-client";

export class SocketBrokerClient implements BrokerClient {
  private readonly client: UnixSocketClient;

  constructor(socketPath: string) {
    this.client = new UnixSocketClient(socketPath);
  }

  async connect(): Promise<void> {
    await this.client.connect();
  }

  async close(): Promise<void> {
    await this.client.disconnect();
  }

  /** No-op on the client side; delivery sinking is a server-side concern. */
  setDeliverySink(_fn: (message: AgentMessage) => void): void {}

  /** Forward server→client push frames (e.g. delivered messages) to a handler. */
  onNotification(handler: (request: JsonRpcRequest) => void): void {
    this.client.onNotification(handler);
  }

  /**
   * M6R-5: subscribe to broker system events. The server streams each recorded
   * event as a notification `{ method: "event", params: { event } }`. The caller
   * must register its own `onNotification` handler to receive them (this method
   * does not install a handler, so existing notification routing is preserved).
   * Returns an unsubscribe that tells the server to stop streaming.
   */
  subscribe(_handler: EventHandler): Unsubscribe {
    // Tell the server to start streaming events to this connection. The caller
    // receives them via its own onNotification handler.
    void this.client.request({ method: "subscribe", params: {} }).catch(() => undefined);
    return () => {
      void this.client.request({ method: "unsubscribe", params: {} }).catch(() => undefined);
    };
  }

  private async call<T>(method: string, params?: unknown): Promise<T> {
    const response = await this.client.request({ method, params });
    if (!response.ok) {
      throw new Error(response.error?.message ?? "broker call failed");
    }
    return response.result as T;
  }

  async authenticate(request: AuthenticateRequest): Promise<AuthenticateResult> {
    const result = await this.call<AuthenticateResult>("authenticate", request);
    return result;
  }

  register(request: RegisterAgentRequest): Promise<RegisterAgentResult> {
    return this.call("register", request);
  }

  heartbeat(request: HeartbeatRequest): Promise<void> {
    return this.call("heartbeat", request);
  }

  disconnect(request: DisconnectRequest): Promise<void> {
    return this.call("disconnect", request);
  }

  reconnect(request: ReconnectRequest): Promise<ReconnectedAgentResult> {
    return this.call("reconnect", request);
  }

  /**
   * The server derives the sender principal from the authenticated connection
   * context; the wire only carries the message. `principal` here is accepted
   * for interface conformance and is intentionally not forwarded.
   */
  send(message: AgentMessage, _principal: MessagePrincipal): Promise<MessageReceipt> {
    return this.call("send", { message });
  }

  acknowledge(messageId: MessageId): Promise<void> {
    return this.call("acknowledge", { messageId });
  }

  listAgents(filter?: AgentFilter): Promise<AgentView[]> {
    return this.call("listAgents", { filter });
  }

  listWorkspaces(projectId: ProjectId): Promise<WorkspaceHandle[]> {
    return this.call("listWorkspaces", { projectId });
  }

  releaseWorkspace(workspaceId: WorkspaceId): Promise<void> {
    return this.call("releaseWorkspace", { workspaceId });
  }

  getTask(taskId: TaskId): Promise<TaskRecord | null> {
    return this.call("getTask", { taskId });
  }

  getSpawn(idempotencyKey: string): Promise<GetSpawnResult | null> {
    return this.call("getSpawn", { idempotencyKey });
  }

  getRun(runId: RunId): Promise<RunRecord | null> {
    return this.call("getRun", { runId });
  }

  getRunResult(runId: RunId): Promise<RunResult | null> {
    return this.call("getRunResult", { runId });
  }

  listTaskRuns(taskId: TaskId): Promise<RunResult[]> {
    return this.call("listTaskRuns", { taskId });
  }

  getTaskResult(taskId: TaskId): Promise<RunResult | null> {
    return this.call("getTaskResult", { taskId });
  }

  getEvents(filter?: GetEventsFilter): Promise<SystemEvent[]> {
    return this.call("getEvents", filter ?? {});
  }

  publishRunResult(request: PublishRunResultRequest): Promise<PublishRunResultResult> {
    return this.call("publishRunResult", request);
  }

  /** The server injects the connection principal, overriding any payload value. */
  registerArtifact(request: RegisterArtifactRequest): Promise<RegisterArtifactResult> {
    return this.call("registerArtifact", request);
  }

  getAgent(agentId: AgentId): Promise<AgentView | null> {
    return this.call("getAgent", { agentId });
  }

  getMessage(messageId: MessageId): Promise<StoredMessage | null> {
    return this.call("getMessage", { messageId });
  }

  /** `auth` is accepted for interface conformance; the server injects the connection's principal. */
  requestSpawn(_auth: AuthenticateRequest, request: SpawnRequest): Promise<SpawnReceipt> {
    return this.call("requestSpawn", request);
  }

  requestRelease(_auth: AuthenticateRequest, request: ReleaseRequest): Promise<ReleaseReceipt> {
    return this.call("requestRelease", request);
  }

  /** `auth` is accepted for interface conformance; the server injects the connection's principal. */
  reconcile(_auth: OrchestratorAuth): Promise<ReconciliationReport> {
    return this.call("reconcile", {});
  }

  /** Acquire (or renew) the project orchestrator lease, returning a fresh fencing token. */
  acquireOrchestratorLease(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
  ): Promise<OrchestratorLease> {
    return this.call("acquireOrchestratorLease", { projectId, holderAgentId, holderInstanceId });
  }

  /** Acquire (or renew) the project stage_router lease slot. */
  acquireStageRouterLease(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
  ): Promise<OrchestratorLease> {
    return this.call("acquireStageRouterLease", { projectId, holderAgentId, holderInstanceId });
  }

  /** WB-0069 — forward a structured lifecycle event to the broker. */
  ingestLifecycle(event: StructuredLifecycleEvent): Promise<void> {
    return this.call("ingestLifecycle", { event });
  }

  /** `auth` is accepted for interface conformance; the server injects the connection's principal. */
  recover(_auth: OrchestratorAuth, request: RecoverRequest): Promise<RecoveryReport> {
    return this.call("recover", request);
  }

  /** `auth` is accepted for interface conformance; the server injects the connection's principal. */
  retryOrphanedTasks(
    _auth: OrchestratorAuth,
    request: RetryOrphanedRequest,
  ): Promise<RetryReport> {
    return this.call("retryOrphanedTasks", request);
  }
}
