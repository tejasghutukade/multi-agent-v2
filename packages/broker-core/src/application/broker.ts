import { existsSync, readFileSync, statSync } from "node:fs";

import type { AgentFilter, AgentRecord, AgentStatus, AgentView } from "@contracts/agents";
import { sha256 } from "@contracts/hash";
import {
  parseAgentId,
  parseMessageId,
  parsePersonaId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  parseWorkspaceId,
  parseArtifactId,
  orchestratorAgentId,
  type AgentId,
  type ArtifactId,
  type InstanceId,
  type MessageId,
  type PersonaId,
  type ProjectId,
  type RunId,
  type SurfaceId,
  type TaskId,
  type WorkspaceId,
} from "@contracts/ids";
import type {
  AgentMessage,
  MessageReceipt,
  StoredMessage,
  ReplyRoutingDenyReason,
} from "@contracts/messages";
import type { TaskRecord } from "@contracts/tasks";
import {
  type RunStatus,
  type RunResult,
  type RunOutcome,
  type RunRecord,
  TERMINAL_RUN_STATUSES,
} from "@contracts/runs";
import { RUN_OUTCOMES } from "@contracts/runs";
import type { PersonaDefinition } from "@contracts/persona";
import type { TaskManager } from "@contracts/ports/task-manager";
import {
  AgentNotFoundError,
  ArtifactVerificationError,
  DuplicateSpawnRequestError,
  MessageDeliveryRejectedError,
  OrchestratorLeaseNotHeldError,
  SpawnFailedError,
  AgentNotSettledError,
  WriterAgentRequiresWorktreeError,
  PersonaNotFoundError,
  ControlPlaneViolationError,
  UnauthorizedRunResultError,
  NoActiveRunError,
  InvalidRunResultError,
} from "@contracts/errors";
import type { SystemEvent } from "@contracts/events";
import { EventType } from "@contracts/events";
import { makeTaskTerminalPayload } from "@contracts/events";
import type { AgentRegistry } from "@contracts/ports/agent-registry";
import type { ArtifactStore } from "@contracts/ports/artifact-store";
import type { AuditLogger, EventHandler, Unsubscribe } from "@contracts/ports/audit-logger";
import type { Clock } from "@contracts/ports/clock";
import type { IdGenerator } from "@contracts/ports/id-generator";
import type { MessageBroker } from "@contracts/ports/message-broker";
import type { MessageRepository } from "@contracts/ports/message-repository";
import type { PiRuntimeAdapter } from "@contracts/ports/pi-runtime-adapter";
import type { ResolvedLaunchConfig } from "@contracts/ports/pi-runtime-adapter";
import type { LeaseService } from "@contracts/ports/lease";
import type { ReleaseMode } from "@contracts/leases";
import type { SurfaceManager } from "@contracts/ports/surface-manager";
import type { WorkspaceManager, WorkspaceHandle } from "@contracts/ports/workspace-manager";
import type { PersonaStore } from "@contracts/ports/persona-store";
import type { ProjectRepository } from "@contracts/ports/project-repository";
import type {
  AgentMessagingPolicy,
  MessagingAuthorizationDecision,
  MessagingDenyReason,
  PersonaDefinitionLike,
} from "@contracts/ports/messaging-policy";
import type { ControlPlanePolicy } from "@contracts/ports/control-plane-policy";
import type {
  ControlPlaneAgentRecord,
  ControlPlaneDecision,
  ControlPlaneDenyReason,
} from "@contracts/ports/control-plane-policy";
import type { ArtifactType } from "@contracts/artifacts";
import { canDrain, AGENT_LIVE_STATUSES } from "../domain/agent-state-machine";
import type { Reconciler as ReconcilerPort } from "@contracts/reconciler";
import { ReconcilerImpl } from "./reconciler";
import type {
  SpawnRequestRepository,
  SpawnRequestRecord,
} from "@contracts/ports/spawn-request-repository";
import type { RunResultRepository } from "@contracts/ports/run-result-repository";
import { ConflictingRunResultError } from "@contracts/ports/run-result-repository";
import { normalizeOutboundMessage } from "./message-normalization";
import { resolveWorkspaceMode } from "./workspace-policy";
import { verifyArtifacts } from "./artifact-verification";
import { TaskRetryService } from "./task-retry-service";
import type { RetryOrphanedOptions } from "./task-retry-service";
import { ArtifactReuseDecider, type ExpectedArtifact } from "./artifact-reuse-decider";
import { BrokerAgentMessagingPolicy } from "./agent-messaging-policy";
import { AgentRegistrationService } from "./agent-registration-service";
import { BrokerControlPlanePolicy } from "./control-plane-policy";
import { buildInitialTaskRecord } from "../infrastructure/task/materialize-initial-task";
import {
  mintRunId,
  shouldMintFollowUpRun,
} from "../infrastructure/task/materialize-follow-up-run";
import { mapLifecycleEvent, type StructuredLifecycleEvent } from "./lifecycle-event-mapper";
import { isWritableWorkspaceMode } from "@contracts/workspace-exclusivity";
import type {
  BrokerClient,
  DisconnectRequest,
  HeartbeatRequest,
  MessagePrincipal,
  RegisterAgentRequest,
  RegisterAgentResult,
  ReleaseReceipt,
  ReleaseRequest,
  ReconciliationReport,
  SpawnReceipt,
  SpawnRequest,
  GetSpawnResult,
  AuthenticateRequest,
  AuthenticateResult,
  ReconnectRequest,
  ReconnectedAgentResult,
  RecoverRequest,
  RecoveryReport,
  RetryOrphanedRequest,
  RetryOutcome,
  RetryReport,
  PublishRunResultRequest,
  PublishRunResultResult,
  RegisterArtifactRequest,
  RegisterArtifactResult,
  GetEventsFilter,
} from "@contracts/ports/broker-client";
import type { OrchestratorAuth, OrchestratorLease } from "@contracts/leases";

const TERMINAL_STATUSES: ReadonlySet<AgentStatus> = new Set([
  "terminated",
  "disconnected",
  "failed",
]);

function isLiveAgent(status: AgentStatus): boolean {
  return !TERMINAL_STATUSES.has(status);
}

function shortHash(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

async function runCompensations(compensations: Array<() => Promise<void>>): Promise<void> {
  for (const compensate of compensations.reverse()) {
    try {
      await compensate();
    } catch {
      // Best-effort cleanup; ignore individual compensation failures.
    }
  }
}

function spawnRequestEqual(a: SpawnRequestRecord, b: SpawnRequestRecord): boolean {
  return (
    a.projectId === b.projectId &&
    a.agentId === b.agentId &&
    a.persona === b.persona &&
    a.taskId === b.taskId &&
    a.workspaceMode === b.workspaceMode &&
    JSON.stringify(a.externalReference ?? null) === JSON.stringify(b.externalReference ?? null)
  );
}

export interface BrokerDependencies {
  registry: AgentRegistry;
  broker: MessageBroker;
  messages: MessageRepository;
  taskManager: TaskManager;
  runtime: PiRuntimeAdapter;
  surfaces: SurfaceManager;
  workspaces: WorkspaceManager;
  personas: PersonaStore;
  spawnRequests: SpawnRequestRepository;
  /** M5.x: durable store for generic run results (run_results). Enforces the
   *  run-completion invariant and exposes results through the broker boundary.
   *  Optional so pre-M5.x call sites that construct the Broker directly remain valid. */
  runResults?: RunResultRepository;
  projects: ProjectRepository;
  /** M6-0 (§14.3): broker-authoritative specialist-to-specialist messaging policy. */
  messagingPolicy?: AgentMessagingPolicy;
  /** WB-0033 (§21): broker-authoritative control-plane privilege boundary. */
  controlPlanePolicy?: ControlPlanePolicy;
  audit: AuditLogger;
  clock: Clock;
  ids: IdGenerator;
  lease: LeaseService;
  /** M4-1/M4-3: artifact manifest store; also labels a run's artifacts 'partial' on aborted release (M4-4). */
  artifacts: ArtifactStore;
  /** M1.6 #11: writer personas are disabled in the shared checkout by default. */
  allowWriterAgents?: boolean;
  gracefulReleaseTimeoutMs?: number;
  /** M5-5 (§8.6): identity/heartbeat expiry window used by the reconciler's
   *  "live connection with expired identity" detection. Defaults to 5000ms. */
  reconcileIdentityExpiryMs?: number;
  /** Socket path the spawned agent connects to (M1.5 agent-side connector). */
  brokerSocketPath: string;
  /** M5-6 (blueprint §24): controlled retry of `orphaned` tasks as new runs. Optional
   *  in the dependency contract; when omitted a default service is constructed over
   *  the injected task repository + a fresh reuse decider. */
  taskRetry?: TaskRetryService;
}

export class Broker implements BrokerClient {
  /** Set by the broker server; invoked after a message is stored so it can be pushed live. */
  private deliverySink?: (message: AgentMessage) => void;
  /** Run ids for which a result-notify has already been delivered to the orchestrator. */
  private readonly notifiedRunIds = new Set<string>();
  /** Last specialist surface per project — next spawn stacks down from this pane. */
  private readonly lastSpecialistSurfaceByProject = new Map<string, SurfaceId>();
  private readonly registration: AgentRegistrationService;

  constructor(private readonly deps: BrokerDependencies) {
    // M5-6: ensure a retry service exists even when one was not injected (keeps
    // the dependency contract non-breaking for call sites that predate M5-6).
    if (!deps.taskRetry) {
      deps.taskRetry = new TaskRetryService(
        deps.taskManager,
        new ArtifactReuseDecider(deps.artifacts),
        deps.audit,
        deps.clock,
        deps.ids,
      );
    }
    // M6-0 (§14.3): ensure a messaging policy exists even when one was not
    // injected (keeps the dependency contract non-breaking for call sites that
    // predate M6-0). Tests that construct `Broker` directly therefore still
    // enforce specialist-to-specialist authorization without opting in.
    if (!deps.messagingPolicy) {
      deps.messagingPolicy = new BrokerAgentMessagingPolicy();
    }
    // WB-0033 (§21): ensure a control-plane policy exists even when one was not
    // injected (keeps the dependency contract non-breaking for call sites that
    // predate WB-0033).
    if (!deps.controlPlanePolicy) {
      deps.controlPlanePolicy = new BrokerControlPlanePolicy();
    }
    this.registration = new AgentRegistrationService({
      registry: deps.registry,
      messages: deps.messages,
      audit: deps.audit,
      clock: deps.clock,
      ids: deps.ids,
    });
  }
  setDeliverySink(fn: (message: AgentMessage) => void): void {
    this.deliverySink = fn;
  }

  /**
   * M6R-5: subscribe to broker system events (§22 observability). The handler
   * is invoked for every recorded event; returns an unsubscribe function. The
   * broker simply forwards to the injected audit logger's subscription.
   */
  subscribe(handler: EventHandler): Unsubscribe {
    return this.deps.audit.subscribe(handler);
  }

  /**
   * M6R-5 (AC-4): historical event query, DISTINCT from live {@link subscribe}.
   * Filters the recorded event log by type/project/agent/task/run/sequence and
   * returns the matching events oldest-first. Never exposes the internal SQLite
   * repositories — only the projected event stream (works after a restart).
   */
  async getEvents(filter?: GetEventsFilter): Promise<SystemEvent[]> {
    const all = this.deps.audit.recorded();
    let out = all.filter((e) => {
      if (filter?.types && !filter.types.includes(e.type)) return false;
      if (filter?.projectId && e.projectId !== filter.projectId) return false;
      if (filter?.agentId && e.agentId !== filter.agentId) return false;
      if (filter?.taskId && e.taskId !== filter.taskId) return false;
      if (filter?.runId && e.runId !== filter.runId) return false;
      if (filter?.fromSequence !== undefined && e.sequence < filter.fromSequence) return false;
      return true;
    });
    if (filter?.limit !== undefined) out = out.slice(-filter.limit);
    return out;
  }

  /**
   * M5-7 (§20.4 split-brain prevention): every privileged broker command must
   * carry and validate the orchestrator's current fencing token. A command
   * whose token is stale/unknown is rejected and audit-logged as
   * `command.rejected`. After a lease takeover the token increments, so a
   * stale orchestrator's in-flight commands are rejected here.
   */
  private async requireFencing(auth: OrchestratorAuth): Promise<void> {
    if (await this.deps.lease.validate(auth)) return;
    await this.deps.audit.record(
      this.makeEvent(auth.projectId, auth.holderAgentId, EventType.CommandRejected, {
        reason: "fencing_token",
        fencingToken: auth.fencingToken,
        instanceId: auth.holderInstanceId,
        command: "privileged",
      }),
    );
    throw new OrchestratorLeaseNotHeldError(auth.projectId, auth.holderAgentId);
  }

  /** Project recovery ops are orch-only; stage_router may not call them. */
  private requireOrchestratorKind(auth: OrchestratorAuth): void {
    const kind = auth.kind ?? "orchestrator";
    if (kind !== "orchestrator") {
      throw new Error("command requires an authenticated orchestrator connection");
    }
  }

  async authenticate(request: AuthenticateRequest): Promise<AuthenticateResult> {
    const kind = request.kind ?? "orchestrator";
    const auth: OrchestratorAuth = {
      projectId: request.projectId,
      kind,
      holderAgentId: request.holderAgentId,
      holderInstanceId: request.holderInstanceId,
      fencingToken: request.fencingToken,
    };
    if (!(await this.deps.lease.validate(auth))) {
      await this.deps.audit.record(
        this.makeEvent(request.projectId, request.holderAgentId, EventType.CommandRejected, {
          reason: "fencing_token",
          fencingToken: request.fencingToken,
          instanceId: request.holderInstanceId,
          kind,
          command: "authenticate",
        }),
      );
      throw new OrchestratorLeaseNotHeldError(request.projectId, request.holderAgentId);
    }
    const holderId = request.holderAgentId;
    const role = kind === "stage_router" ? "stage_router" : "orchestrator";
    const persona =
      kind === "stage_router" ? parsePersonaId("stage-router") : parsePersonaId("orchestrator");
    const existing = await this.deps.registry.get(holderId);
    if (!existing) {
      await this.register({
        projectId: request.projectId,
        agentId: holderId,
        persona,
        role,
        status: "ready",
      });
    } else {
      await this.deps.registry.updateStatus(holderId, "ready");
    }
    return { ok: true };
  }

  /**
   * Acquire (or renew) the project orchestrator lease, returning a fresh
   * fencing token. This is a thin delegation to the existing
   * OrchestratorLeaseService — no domain or state-machine logic is added. The
   * returned token is what an orchestrator connection must present to
   * authenticate() before issuing privileged commands. Split-brain is prevented
   * by OrchestratorLeaseService (a conflicting live holder is rejected, so a
   * restarted/stale orchestrator cannot obtain a token).
   */
  async acquireOrchestratorLease(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
  ): Promise<OrchestratorLease> {
    return this.deps.lease.acquireOrchestrator(projectId, holderAgentId, holderInstanceId);
  }

  /**
   * Acquire (or renew) the project stage_router lease slot. Concurrent with the
   * orchestrator lease — workboard holds this while MA2 orch may still hold the
   * orchestrator slot.
   */
  async acquireStageRouterLease(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
  ): Promise<OrchestratorLease> {
    return this.deps.lease.acquireStageRouter(projectId, holderAgentId, holderInstanceId);
  }

  /**
   * WB-0069 — lifecycle ingestion endpoint (spike §8.1 Q#6 recommended shape).
   * The Pi extension connector forwards *structured* lifecycle events only;
   * this method is the single broker sink that interprets them via the
   * existing mapLifecycleEvent (which validates every transition through the
   * existing agent/run state machines). No new domain or state-machine logic
   * is introduced — illegal transitions are simply not produced by the mapper,
   * and intents are applied through the existing registry update methods.
   * The WB-0037 invariant (agent.settled carries no run transition) is
   * preserved by mapLifecycleEvent itself.
   */
  async ingestLifecycle(event: StructuredLifecycleEvent): Promise<void> {
    const record = await this.deps.registry.get(event.agentId);
    const current = {
      agent: record?.status ?? "starting",
      run: record?.runStatus ?? null,
    };
    const intents = mapLifecycleEvent(event, current);
    for (const intent of intents) {
      if (intent.kind === "agent") {
        await this.deps.registry.updateStatus(intent.agentId, intent.to);
      } else {
        // Run intents are keyed by agent (the registry maps run status per agent).
        await this.deps.registry.updateRunStatus(event.agentId, intent.to);
      }
    }
    const projectId = (String(event.agentId).split(":")[0] ?? String(event.agentId)) as ProjectId;
    await this.deps.audit.record(
      this.makeEvent(projectId, event.agentId, "agent.lifecycle.ingested", {
        type: event.type,
        runId: event.runId ?? null,
      }),
    );
  }

  async register(request: RegisterAgentRequest): Promise<RegisterAgentResult> {
    return this.registration.register(request);
  }

  async heartbeat(request: HeartbeatRequest): Promise<void> {
    return this.registration.heartbeat(request);
  }

  async disconnect(request: DisconnectRequest): Promise<void> {
    return this.registration.disconnect(request);
  }

  async reconnect(request: ReconnectRequest): Promise<ReconnectedAgentResult> {
    return this.registration.reconnect(request);
  }

  /**
   * Authorization is split by sender kind (M1.6 #4):
   * - orchestrator: validated against the lease (no token-free legacy path).
   * - agent: validated against its registered, non-terminal identity on the
   *   connection; the message `from` must match the connection principal.
   */
  async send(message: AgentMessage, principal: MessagePrincipal): Promise<MessageReceipt> {
    // WB-0033 (§21): the control-plane privilege boundary runs FIRST for
    // orchestrator principals, binding the authenticated orchestrator to a
    // registered orchestrator-role agent in the project (§21 (a)). A denial
    // returns a structured rejected receipt carrying a stable reason code.
    // Agent principals are authorized by the broker's existing specialist-
    // messaging policy and send flow (which own AC-1 / §21 (b)/(c)).
    const controlDecision = await this.authorizeControlMessage(message, principal);
    if (!controlDecision.allowed) {
      await this.deps.audit.record(
        this.makeEvent(
          message.projectId,
          "agentId" in principal ? principal.agentId : principal.auth.holderAgentId,
          EventType.ControlPlaneViolation,
          {
            to: message.to,
            type: message.type,
            kind: principal.kind,
            reason: controlDecision.reason,
          },
        ),
      );
      return {
        messageId: message.messageId,
        status: "rejected",
        reason: controlDecision.reason as ControlPlaneDenyReason,
      };
    }
    if (principal.kind === "orchestrator" || principal.kind === "stage_router") {
      await this.requireFencing(principal.auth);
    } else {
      const record = await this.deps.registry.get(principal.agentId);
      if (!record) {
        throw new AgentNotFoundError(principal.agentId);
      }
      if (message.from !== principal.agentId) {
        throw new MessageDeliveryRejectedError(
          "sender identity does not match connection principal",
        );
      }
      // M5-3 (§20.2): a superseded connection must not continue sending accepted
      // events. Reject any send whose principal connection is no longer the
      // agent's active connection (i.e. it has been superseded by a reconnect).
      if (record.supersededConnectionIds.includes(principal.connectionId)) {
        throw new MessageDeliveryRejectedError(
          `connection ${principal.connectionId} was superseded by a reconnect (§20.2)`,
        );
      }
      if (!isLiveAgent(record.status)) {
        throw new MessageDeliveryRejectedError(
          `agent ${principal.agentId} is not active (${record.status})`,
        );
      }
      // M6-0 (§14.3): broker-authoritative specialist-to-specialist messaging
      // authorization. Evaluated against the authenticated principal (never the
      // message `from` field). A denial returns a structured rejected receipt
      // carrying a stable reason code (deny-wins across all conditions).
      const decision = await this.authorizeSpecialistMessage(message, principal, record);
      if (!decision.allowed) {
        await this.deps.audit.record(
          this.makeEvent(message.projectId, principal.agentId, "message.rejected", {
            to: message.to,
            type: message.type,
            reason: decision.reason,
            policy: "specialist-messaging",
          }),
        );
        // `reason` is guaranteed present when `allowed` is false (deny-wins).
        return {
          messageId: message.messageId,
          status: "rejected",
          reason: decision.reason as MessagingDenyReason,
        };
      }
      // M6-1 (WB-0030): broker-validated direct question/reply routing. The
      // reply is explicitly constructed by the caller (to = original sender); the
      // broker validates it against the originating question and rejects forged
      // or mismatched reply destinations. The broker never derives routing from
      // a global pending map — validation is the only authority here.
      const routed = await this.authorizeReplyRouting(message, principal, record);
      if (routed.rejected) {
        const reason: string = routed.reason;
        await this.deps.audit.record(
          this.makeEvent(message.projectId, principal.agentId, "message.rejected", {
            to: message.to,
            type: message.type,
            causationId: message.causationId ?? null,
            reason,
            policy: "question-reply-routing",
          }),
        );
        return { messageId: message.messageId, status: "rejected", reason };
      }
      // Stamp the asking specialist's agentId so the reply routes back to them
      // and the exchange is discoverable. Derived from the authenticated
      // principal / originating question — never trusted from the caller.
      message = routed.message;
    }
    const recipient = await this.deps.registry.get(message.to);
    let outbound = message;
    if (recipient) {
      outbound = normalizeOutboundMessage(message, recipient.status);
      await this.maybeMintFollowUpRun(recipient);
    }
    const receipt = await this.deps.broker.send(outbound);
    // Duplicate idempotency keys must not re-push (at-least-once ≠ twice-before-ack).
    if (receipt.status !== "duplicate") {
      this.deliverySink?.(outbound);
    }
    return receipt;
  }

  /**
   * WB-0033 (§21): broker-authoritative control-plane authorization for a
   * `send`. Builds the {@link ControlMessageAuthorizationRequest} from the
   * authenticated principal, the registered sender/recipient records, the message
   * type, and replay state, then asks the injected {@link ControlPlanePolicy}.
   * Returns the same {@link ControlPlaneDecision} shape used by the policy.
   */
  private async authorizeControlMessage(
    message: AgentMessage,
    principal: MessagePrincipal,
  ): Promise<ControlPlaneDecision> {
    // WB-0033 (§21): the control-plane policy binds a privileged router principal
    // to a registered agent whose role matches the lease kind. Agent principals
    // are authorized by the broker's existing specialist-messaging policy and
    // send flow, so the control-plane policy is skipped for them (no-op here).
    if (principal.kind !== "orchestrator" && principal.kind !== "stage_router") {
      return { allowed: true };
    }
    const senderRecord = await this.deps.registry.get(principal.auth.holderAgentId);
    return this.deps.controlPlanePolicy!.authorizeControlMessage({
      principal: { kind: principal.kind, auth: principal.auth },
      senderRecord: senderRecord ? toControlPlaneRecord(senderRecord) : null,
      messageType: message.type,
    });
  }

  /**
   * WB-0033 (§21): broker-authoritative control-plane authorization for a
   * privileged router command (spawn / release / reconcile / recover / retry).
   * Builds the {@link OrchestratorCommandAuthorizationRequest} from the
   * authenticated `auth` + the registered router record, then asks the
   * injected {@link ControlPlanePolicy}. On denial it audit-logs a
   * `control-plane.violation` and throws, so the command cannot proceed.
   */
  private async authorizeOrchestratorControl(auth: OrchestratorAuth): Promise<void> {
    // requireFencing has already proven this principal holds the live lease
    // slot for auth.projectId + auth.kind. If a registry record exists for
    // the holder, bind it to the matching router role in this project (§21 (a)).
    const record = await this.deps.registry.get(auth.holderAgentId);
    if (!record) return;
    const decision = await this.deps.controlPlanePolicy!.authorizeOrchestratorCommand({
      auth,
      expectedRole: auth.kind ?? "orchestrator",
      orchestratorRecord: toControlPlaneRecord(record),
    });
    if (!decision.allowed) {
      await this.deps.audit.record(
        this.makeEvent(auth.projectId, auth.holderAgentId, EventType.ControlPlaneViolation, {
          kind: auth.kind ?? "orchestrator",
          reason: decision.reason,
          command: "privileged",
        }),
      );
      throw new ControlPlaneViolationError(auth.projectId, auth.holderAgentId, decision.reason!);
    }
  }

  /**
   * records, their resolved personas, and the project policy flag, then ask the
   * injected {@link AgentMessagingPolicy} to authorize. The policy never sees
   * the message `from` field — only the authenticated principal's identity.
   */
  private async authorizeSpecialistMessage(
    message: AgentMessage,
    principal: Extract<MessagePrincipal, { kind: "agent" }>,
    senderRecord: AgentRecord,
  ): Promise<MessagingAuthorizationDecision> {
    const recipientRecord = await this.deps.registry.get(message.to);
    if (!recipientRecord) {
      // Unknown recipient is handled downstream by the broker; the policy only
      // governs WHO may message WHOM, and an unknown recipient is not a
      // specialist-to-specialist pairing. Let it through to the broker's own
      // rejected receipt (reason: "unknown recipient").
      return { allowed: true };
    }
    const senderPersona = await this.deps.personas.get(senderRecord.persona);
    const recipientPersona = await this.deps.personas.get(recipientRecord.persona);
    const project = await this.deps.projects.get(principal.projectId);
    const policy = await this.deps.messagingPolicy!.authorize({
      sender: {
        agentId: principal.agentId,
        projectId: principal.projectId,
        personaId: senderRecord.persona,
        persona: toPolicyPersona(senderPersona),
        role: senderRecord.role,
      },
      recipient: {
        agentId: message.to,
        projectId: recipientRecord.projectId,
        persona: toPolicyPersona(recipientPersona),
        role: recipientRecord.role,
      },
      messageType: message.type,
      // §14.3 project flag; defaulted by the repository when the project omits it.
      projectAllowsSpecialistMessaging: project?.allowSpecialistMessaging ?? true,
    });
    return policy;
  }

  /**
   * M6-1 (WB-0030): validate a `reply` against the originating `question`.
   *
   * The caller constructs the reply (to = original sender). The broker validates:
   *  - the `causationId` resolves to an existing `question`;
   *  - that originating question `expectsReply` (preserve expectsReply; a reply
   *    to a question that did not ask for one is rejected);
   *  - the reply's `to` equals the originating question's `from` (the asking
   *    specialist) — forged/mismatched reply destinations are rejected.
   *
   * A `question` (or any non-reply) is stamped with `senderAgentId = from` (the
   * asking specialist) so the exchange is discoverable. The returned message
   * carries the resolved `senderAgentId`; for a reply it is the originating
   * question's sender, so the reply routes back to the asking specialist.
   */
  private async authorizeReplyRouting(
    message: AgentMessage,
    _principal: Extract<MessagePrincipal, { kind: "agent" }>,
    senderRecord: AgentRecord,
  ): Promise<
    { rejected: false; message: AgentMessage } | { rejected: true; reason: ReplyRoutingDenyReason }
  > {
    if (message.type !== "reply") {
      // A question is asked BY this authenticated specialist; record them as the
      // asking specialist so the reply routes back to them.
      return { rejected: false, message: { ...message, senderAgentId: senderRecord.agentId } };
    }
    if (!message.causationId) {
      return { rejected: true, reason: "REPLY_TO_NON_QUESTION" };
    }
    const origin = await this.deps.messages.findById(parseMessageId(message.causationId));
    if (!origin || origin.message.type !== "question") {
      return { rejected: true, reason: "REPLY_TO_NON_QUESTION" };
    }
    if (!origin.message.expectsReply) {
      return { rejected: true, reason: "REPLY_TO_NON_REPLYING_QUESTION" };
    }
    // Forged/mismatched reply destination: the reply must go back to the asking
    // specialist (the originating question's sender), not an arbitrary agent.
    if (message.to !== origin.message.from) {
      return { rejected: true, reason: "REPLY_DESTINATION_MISMATCH" };
    }
    return {
      rejected: false,
      message: { ...message, senderAgentId: origin.message.from as unknown as AgentId },
    };
  }

  acknowledge(messageId: MessageId): Promise<void> {
    return this.deps.broker.acknowledge(messageId);
  }

  async listAgents(filter?: AgentFilter): Promise<AgentView[]> {
    return this.registration.listAgents(filter);
  }

  async listWorkspaces(projectId: ProjectId): Promise<WorkspaceHandle[]> {
    await this.deps.workspaces.reconcileMissingPaths(projectId);
    return this.deps.workspaces.list(projectId);
  }

  async releaseWorkspace(workspaceId: WorkspaceId): Promise<void> {
    await this.deps.workspaces.releaseWorkspace(workspaceId);
  }

  /**
   * M5.x correlation: resolve a spawn by its durable, retry-safe idempotency
   * key. Reads the persisted `spawn_keys` table (so it works after a broker
   * restart) and resolves the agent's current active run via the registry.
   * Returns null when the key is unknown.
   */
  async getSpawn(idempotencyKey: string): Promise<GetSpawnResult | null> {
    const spawn = await this.deps.spawnRequests.find(idempotencyKey);
    if (!spawn) return null;
    const record = await this.deps.registry.get(spawn.agentId);
    return {
      agentId: spawn.agentId,
      taskId: spawn.taskId,
      runId: record?.activeRunId ?? null,
      idempotencyKey: spawn.idempotencyKey,
      externalRef: spawn.externalReference ?? null,
    };
  }

  async getTask(taskId: TaskId): Promise<TaskRecord | null> {
    const record = await this.deps.taskManager.get(taskId);
    if (!record) return null;
    // M5.x correlation: attach the spawn idempotency key (resolved via
    // spawn_keys.task_id) so external orchestrators can associate the task
    // with their own entity. Optional and backward-compatible.
    if (record.idempotencyKey === undefined) {
      const spawn = await this.deps.spawnRequests.findByTaskId(taskId);
      if (spawn) record.idempotencyKey = spawn.idempotencyKey;
    }
    return record;
  }

  /**
   * M5.x: fetch a run's persisted status. The `agents` row stores the active
   * run id and its status (§22), so we resolve the owning agent and surface a
   * RunRecord. Returns null when no agent currently holds the run.
   */
  async getRun(runId: RunId): Promise<RunRecord | null> {
    const agents = await this.deps.registry.list();
    const owner = agents.find((a) => a.activeRunId === runId);
    if (!owner) return null;
    return {
      runId,
      taskId: owner.activeTaskId ?? (parseTaskId("none") as TaskId),
      agentId: owner.agentId,
      status: (owner.runStatus ?? "active") as RunStatus,
      startedAt: null,
      completedAt: null,
      createdAt: owner.createdAt,
    };
  }

  /**
   * M5.x: fetch the structured result persisted for a run, or null when none
   * has been published yet. Reads the durable `run_results` table so it works
   * after a broker restart.
   */
  async getRunResult(runId: RunId): Promise<RunResult | null> {
    return this.deps.runResults ? this.deps.runResults.getByRunId(runId) : null;
  }

  /**
   * M5.x: list every structured result published for a task (oldest-first),
   * one per run. A task with multiple runs yields multiple results.
   */
  async listTaskRuns(taskId: TaskId): Promise<RunResult[]> {
    if (!this.deps.runResults) return [];
    return this.deps.runResults.listByTaskId(taskId);
  }

  /**
   * M5.x: fetch the selected (final) result for a task — the result of the
   * most recently completed run, or null when the task has no results.
   */
  async getTaskResult(taskId: TaskId): Promise<RunResult | null> {
    const results = this.deps.runResults ? await this.deps.runResults.listByTaskId(taskId) : [];
    if (results.length === 0) return null;
    const final = results[results.length - 1];
    return final ?? null;
  }

  /**
   * M6R-4: a real Pi agent publishes a generic, structured run result.
   *
   * Trust boundary: the agent supplies ONLY result content (outcome/summary/
   * artifacts/warnings/nextActions/data). The broker resolves the trusted
   * task/run/agent context from the authenticated principal's current active
   * run — the agent cannot assert who/task/run it is. The payload is validated,
   * then persisted through the private `publishRunResult` helper which enforces
   * the WB-0037 invariant (idempotent on runId; conflicting second result or a
   * save after the run is terminal is rejected).
   */
  async publishRunResult(request: PublishRunResultRequest): Promise<PublishRunResultResult> {
    const { principal } = request;
    if (principal.kind !== "agent") {
      throw new UnauthorizedRunResultError(
        `publishRunResult requires an agent principal, got ${principal.kind}`,
      );
    }
    const agentId = principal.agentId;
    const record = await this.deps.registry.get(agentId);
    if (!record) {
      throw new AgentNotFoundError(agentId);
    }
    if (!record.activeRunId) {
      throw new NoActiveRunError(agentId);
    }
    // Payload validation (agent-supplied content only).
    const outcome = this.validateOutcome(request.outcome);
    const summary = request.summary?.trim();
    if (!summary) {
      throw new InvalidRunResultError("summary is required and must be non-empty");
    }
    const result = await this.persistRunResult({
      projectId: record.projectId,
      runId: record.activeRunId,
      agentId,
      taskId: record.activeTaskId,
      outcome,
      summary,
      artifactIds: request.artifactIds ?? [],
      warnings: request.warnings ?? [],
      nextActions: request.nextActions ?? [],
      ...(request.data !== undefined ? { data: request.data } : {}),
    });
    return { result };
  }

  /**
   * WB-0082: a real Pi agent registers a durable artifact for its active run.
   *
   * Trust boundary (same as publishRunResult): the agent supplies ONLY the
   * artifact descriptor (name/ref/type); the broker resolves the trusted
   * project/task/run context from the authenticated principal's registry
   * record. The artifact is created in the durable store; when `ref` points at
   * an existing file, path/size/sha256 are recorded through the (scoped)
   * artifact store, so out-of-scope writes are still rejected by M4-5.
   */
  async registerArtifact(request: RegisterArtifactRequest): Promise<RegisterArtifactResult> {
    const { principal } = request;
    if (principal.kind !== "agent") {
      throw new UnauthorizedRunResultError(
        `registerArtifact requires an agent principal, got ${principal.kind}`,
      );
    }
    const agentId = principal.agentId;
    const record = await this.deps.registry.get(agentId);
    if (!record) {
      throw new AgentNotFoundError(agentId);
    }
    if (!record.activeTaskId) {
      throw new NoActiveRunError(agentId);
    }
    const name = request.name?.trim();
    if (!name) {
      throw new InvalidRunResultError("artifact name is required and must be non-empty");
    }
    const ref = request.ref?.trim();
    if (!ref) {
      throw new InvalidRunResultError("artifact ref is required and must be non-empty");
    }
    const ARTIFACT_TYPES: ReadonlySet<string> = new Set([
      "plan",
      "review",
      "patch",
      "report",
      "log",
      "other",
    ]);
    const type: ArtifactType = ARTIFACT_TYPES.has(request.type ?? "")
      ? (request.type as ArtifactType)
      : "other";

    const artifactId = parseArtifactId(this.deps.ids.generate("art"));
    await this.deps.artifacts.create({
      artifactId,
      projectId: record.projectId,
      taskId: record.activeTaskId,
      producerAgentId: agentId,
      type,
    });

    // Best-effort content record: only when `ref` is an existing file. Scope
    // enforcement (M4-5) lives in the ScopedArtifactStore and still applies.
    let recorded = false;
    if (existsSync(ref) && statSync(ref).isFile()) {
      const content = readFileSync(ref);
      await this.deps.artifacts.recordArtifact({
        artifactId,
        path: ref,
        size: content.length,
        hash: sha256(content),
        ...(record.activeRunId ? { runId: record.activeRunId } : {}),
      });
      recorded = true;
    }

    await this.deps.audit.record(
      this.makeEvent(record.projectId, agentId, EventType.ArtifactPublished, {
        artifactId,
        name,
        ref,
        type,
        recorded,
        taskId: record.activeTaskId,
        runId: record.activeRunId ?? null,
      }),
    );
    return { artifactId, recorded };
  }

  async getAgent(agentId: AgentId): Promise<AgentView | null> {
    return this.registration.getAgent(agentId);
  }

  async getMessage(messageId: MessageId): Promise<StoredMessage | null> {
    return this.deps.broker.findById(messageId);
  }

  async requestSpawn(auth: OrchestratorAuth, request: SpawnRequest): Promise<SpawnReceipt> {
    await this.requireFencing(auth);
    // WB-0033 (§21): bind the orchestrator principal to a registered
    // orchestrator-role agent in the project (on top of fencing), so a specialist
    // cannot forge an orchestrator identity to spawn/release/mutate the fleet.
    await this.authorizeOrchestratorControl(auth);

    const persona = await this.deps.personas.get(request.persona);
    if (!persona) {
      throw new PersonaNotFoundError(request.persona);
    }
    if (persona.writer && !this.deps.allowWriterAgents) {
      throw new WriterAgentRequiresWorktreeError(request.persona);
    }

    const agentId =
      request.agentId ??
      this.deriveAgentId(request.projectId, request.persona, request.idempotencyKey);
    const spawnRecord: SpawnRequestRecord = {
      idempotencyKey: request.idempotencyKey,
      projectId: request.projectId,
      agentId,
      persona: request.persona,
      taskId: request.taskId ?? null,
      workspaceMode: request.workspaceMode ?? null,
      createdAt: this.deps.clock.now(),
      ...(request.externalReference ? { externalReference: request.externalReference } : {}),
    };

    // Durable idempotency (survives restarts via spawn_keys).
    const existing = await this.deps.spawnRequests.reserve(spawnRecord);
    if (existing) {
      if (!spawnRequestEqual(existing, spawnRecord)) {
        throw new DuplicateSpawnRequestError(
          request.idempotencyKey,
          "request data differs from the original spawn",
        );
      }
      const record = await this.deps.registry.get(existing.agentId);
      if (record && isLiveAgent(record.status)) {
        return toSpawnReceipt(record);
      }
      // The previously spawned agent is gone; allow a fresh attempt.
      await this.deps.spawnRequests.remove(request.idempotencyKey);
    }

    // WB-0045 (M6R-8): `attachWorkspaceId` and `workspaceMode` are mutually
    // exclusive. When attaching, the mode (RO/RW) and location come from the
    // preserved workspace; allocate (and mode resolution) is skipped entirely.
    if (request.attachWorkspaceId && request.workspaceMode) {
      throw new Error("SpawnRequest.attachWorkspaceId and workspaceMode are mutually exclusive");
    }
    // Resolve + validate the workspace mode for the allocate path *before* entering
    // the compensated workflow, so persona-policy violations propagate unwrapped
    // (as WorkspacePolicyViolationError) rather than being wrapped by SpawnFailedError.
    const resolvedMode = request.attachWorkspaceId ? null : resolveWorkspaceMode(persona, request);
    const compensations: Array<() => Promise<void>> = [];
    const now = this.deps.clock.now();
    let phase = "workspace";
    try {
      const project = await this.deps.projects.get(request.projectId);
      const taskId = request.taskId ?? parseTaskId(`task-${this.deps.ids.generate("t")}`);
      await this.deps.spawnRequests.bindTaskId(request.idempotencyKey, taskId);
      const workspace = request.attachWorkspaceId
        ? // Reuse a preserved workspace (mode + path derived from it).
          await this.deps.workspaces.attach({
            workspaceId: request.attachWorkspaceId,
            agentId,
            taskId,
          })
        : // Allocate a fresh workspace per the resolved mode.
          await (async () => {
            const workspaceMode = resolvedMode!;
            // M4-0: writer agents' working location is pointed at the per-project
            // artifact directory (resolved from ProjectRepository) before start.
            // Read-only agents keep the repo checkout (non-writable) and get no artifact dir.
            const artifactDir =
              project && isWritableWorkspaceMode(workspaceMode)
                ? await this.deps.projects.artifactRoot(request.projectId)
                : null;
            return this.deps.workspaces.allocate({
              projectId: request.projectId,
              agentId,
              taskId,
              mode: workspaceMode,
              ...(project ? { repoRoot: project.repoRoot, baseRef: project.baseBranch } : {}),
              ...(artifactDir ? { artifactDir } : {}),
              ...(request.worktreeName ? { worktreeName: request.worktreeName } : {}),
            });
          })();
      compensations.push(() => this.deps.workspaces.release(workspace.workspaceId));
      phase = "surface";

      // Git-worktree agents must cwd into the isolated checkout. artifactDir remains
      // on the handle for artifact registration but must not replace the worktree path
      // (otherwise writers edit outside .worktrees/ and isolation is lost).
      const workingDir =
        workspace.mode === "git-worktree"
          ? workspace.path
          : (workspace.artifactDir ?? workspace.path);

      const orchSurfaceEnv = process.env.MA2_ORCH_SURFACE_ID?.trim();
      const orchSurface = orchSurfaceEnv ? parseSurfaceId(orchSurfaceEnv) : undefined;
      const lastSpecialist = this.lastSpecialistSurfaceByProject.get(String(request.projectId));
      const relativeTo = lastSpecialist ?? orchSurface;
      const direction = lastSpecialist ? "down" : "right";
      const paneTitle = shortAgentPaneTitle(agentId);

      const surface = await this.deps.surfaces
        .create({
          projectId: request.projectId,
          title: paneTitle,
          direction,
          ...(relativeTo ? { relativeTo } : {}),
          cwd: workingDir,
        })
        .catch((err) => {
          // M6R-5 (AC-3): a requested surface could not be provided.
          this.deps.audit.record(
            this.makeEvent(request.projectId, agentId, EventType.SurfaceMissing, {
              reason: asError(err).message,
            }),
          );
          throw err;
        });
      this.lastSpecialistSurfaceByProject.set(String(request.projectId), surface.surfaceId);
      compensations.push(() => this.deps.surfaces.close(surface.surfaceId));
      phase = "runtime";

      const launchConfig: ResolvedLaunchConfig = {
        agentId,
        personaId: request.persona,
        projectId: request.projectId,
        runId: request.activeRunId ?? null,
        cwd: workingDir,
        brokerRegistrationToken: this.deps.ids.generate("reg"),
        brokerSocketPath: this.deps.brokerSocketPath,
        // The live runtime launches the Pi session inside this surface so the
        // specialist has its own terminal pane (never the orchestrator's TTY).
        surfaceId: surface.surfaceId,
        persistent: request.persistent ?? false,
        workspace: {
          workspaceId: workspace.workspaceId,
          mode: workspace.mode,
          path: workspace.path,
          readOnly: persona?.writer !== true,
        },
        ...(request.taskId ? { taskId: request.taskId } : {}),
        ...(request.resourcePolicies ? { resourcePolicies: request.resourcePolicies } : {}),
        ...(request.externalReference ? { externalReference: request.externalReference } : {}),
      };
      if (request.initialTask) launchConfig.initialTask = request.initialTask;
      const standing = request.standingInstructions?.trim();
      const personaPrompt = persona?.systemPrompt?.trim();
      if (standing) {
        const block = `[spawn standing instructions]\n${standing}`;
        launchConfig.systemPrompt = personaPrompt ? `${personaPrompt}\n\n${block}` : block;
      } else if (personaPrompt) {
        launchConfig.systemPrompt = personaPrompt;
      }
      if (persona?.model) launchConfig.model = persona.model;
      if (persona?.thinking) launchConfig.thinkingLevel = persona.thinking;
      if (persona?.tools) launchConfig.tools = persona.tools;
      if (persona?.skills) launchConfig.skills = persona.skills;
      if (persona?.extensions) {
        launchConfig.extensions = persona.extensions.filter(
          (ext) => ext !== "multi-agent-connector" && ext !== "prototype-connector",
        );
      }
      const connectorExt = process.env.MA2_CONNECTOR_EXT;
      if (connectorExt) launchConfig.connectorExtensionPath = connectorExt;
      const runtime = await this.deps.runtime.launch(launchConfig);
      compensations.push(() => this.deps.runtime.shutdown(runtime.sessionId));
      phase = "registration";

      const record: AgentRecord = {
        agentId,
        projectId: request.projectId,
        persona: request.persona,
        role: "specialist",
        status: "starting",
        connectionId: null,
        sessionId: runtime.sessionId,
        surfaceId: surface.surfaceId,
        workspaceId: workspace.workspaceId,
        // WB-0083: a spawn carrying an initialTask starts the agent on that task
        // with a fresh active run (materialized below) unless the caller already
        // bound an explicit task/run.
        activeTaskId: request.taskId ?? (request.initialTask ? taskId : null),
        activeRunId:
          request.activeRunId ??
          (request.initialTask && !request.taskId
            ? mintRunId((prefix) => this.deps.ids.generate(prefix))
            : null),
        persistent: request.persistent ?? false,
        ...(standing ? { standingInstructions: standing } : {}),
        reconnectCredential: null,
        supersededConnectionIds: [],
        createdAt: now,
        updatedAt: now,
      };
      await this.deps.registry.register(record);
      compensations.push(() => this.deps.registry.remove(agentId).catch(() => undefined));

      // WB-0083: materialize the initial task into a durable TaskRecord bound to
      // this agent, with a fresh active run — the TaskRecord doc has always said
      // "the broker materializes it here", but the code only sent a message.
      // Without an active run the specialist's publishRunResult / registerArtifact
      // fail with NoActiveRunError and /orchestrate can never collect a result.
      // A RunRecord needs no separate row: getRun derives it from the agent
      // registry (activeTaskId + activeRunId + runStatus).
      if (request.initialTask && record.activeTaskId) {
        await this.deps.taskManager.save(
          buildInitialTaskRecord({
            taskId: record.activeTaskId,
            projectId: request.projectId,
            agentId,
            initialTask: request.initialTask,
            idempotencyKey: request.idempotencyKey,
            now,
          }),
        );
      }
      phase = "initial-task";

      // M6R-5 (AC-3): surface a run-lifecycle event when a spawn begins a run.
      if (record.activeRunId) {
        this.deps.audit.record(
          this.makeEvent(record.projectId, agentId, EventType.RunStarted, {
            runId: record.activeRunId,
            taskId: record.activeTaskId,
          }),
        );
      }

      if (request.initialTask) {
        const taskText =
          standing
            ? `${request.initialTask.description}\n\n(Standing instructions are in your system prompt.)`
            : request.initialTask.description;
        const message: AgentMessage = {
          schemaVersion: 1,
          messageId: parseMessageId(this.deps.ids.generate("msg")),
          idempotencyKey: `initial-${request.idempotencyKey}`,
          correlationId: "spawn-initial-task",
          projectId: request.projectId,
          from: auth.holderAgentId,
          to: agentId,
          type: "task",
          requestedDelivery: "nextTurn",
          urgency: "normal",
          expectsReply: false,
          body: {
            text: taskText,
            metadata: { title: request.initialTask.title },
          },
          createdAt: now,
        };
        await this.send(message, { kind: "orchestrator", auth });
      }

      this.deps.audit.record(
        this.makeEvent(request.projectId, agentId, "agent.spawned", {
          surfaceId: surface.surfaceId,
          sessionId: runtime.sessionId,
          workspaceId: workspace.workspaceId,
        }),
      );
      return toSpawnReceipt(record);
    } catch (error) {
      await runCompensations(compensations);
      throw new SpawnFailedError(phase, asError(error));
    }
  }

  async requestRelease(auth: OrchestratorAuth, request: ReleaseRequest): Promise<ReleaseReceipt> {
    const mode = request.mode ?? "immediate";
    const record = await this.deps.registry.get(request.agentId);
    if (!record) {
      throw new AgentNotFoundError(request.agentId);
    }
    await this.requireFencing(auth);
    // WB-0033 (§21): bind the orchestrator principal to a registered
    // orchestrator-role agent in the project (on top of fencing).
    await this.authorizeOrchestratorControl(auth);
    // Idempotent: a release already completed is a no-op (blueprint §17.3).
    if (record.status === "terminated") {
      return { agentId: request.agentId, releasedAt: this.deps.clock.now(), mode };
    }

    if (mode === "graceful") {
      return this.gracefulRelease(record, request);
    }
    // Immediate/forced: close pane without artifact attestation (attest stays on graceful).
    return this.terminate(record, request, mode);
  }

  /**
   * M5-1 graceful release (blueprint §17.3 / §25):
   *   mark draining -> reject new tasks -> finish active run -> settle change-set (M3-6)
   *   -> publish result/artifacts (M4-3) -> wait for settled -> shutdown Pi
   *   -> close pane -> release/preserve workspace -> mark terminated.
   * Structured lifecycle events are emitted at each step (§22 observability).
   */
  private async gracefulRelease(
    record: AgentRecord,
    request: ReleaseRequest,
  ): Promise<ReleaseReceipt> {
    const { agentId, projectId } = record;

    // 1) Mark draining. Guard against illegal transitions via the state machine.
    const current = await this.deps.registry.get(agentId);
    if (!current) {
      return { agentId, releasedAt: this.deps.clock.now(), mode: "graceful" };
    }
    // A connected-but-idle (ready/connecting) agent has no in-flight work to
    // settle; terminate it directly (M1/M1.5 one-shot agents stay ready until
    // an explicit release and never self-settle). Check this before canDrain,
    // since canDrain also treats `ready` as drainable.
    if (current.status === "ready" || current.status === "connecting") {
      return this.terminate(current, request, "graceful");
    }
    if (canDrain(current.status)) {
      await this.deps.registry.updateStatus(agentId, "draining");
      this.deps.audit.record(
        this.makeEvent(projectId, agentId, EventType.AgentDraining, {
          reason: request.reason ?? "completed",
          from: current.status,
        }),
      );
      // M6R-5 (AC-3): the active run is now settling.
      if (current.activeRunId) {
        this.deps.audit.record(
          this.makeEvent(projectId, agentId, EventType.RunSettling, {
            runId: current.activeRunId,
            taskId: current.activeTaskId,
          }),
        );
      }
    } else if (current.status === "settled" || current.status === "idle") {
      // Already settled: skip straight to termination.
      return this.terminate(current, request, "graceful");
    } else if (current.status === "terminated") {
      // Idempotent: already released.
      return { agentId, releasedAt: this.deps.clock.now(), mode: "graceful" };
    } else {
      // Non-drainable (starting/connecting/ready/allocating/disconnected/failed):
      // graceful draining is not possible, degrade to forced termination.
      await this.terminate(current, { ...request, mode: "forced" }, "forced");
      throw new AgentNotSettledError(agentId);
    }

    // 2) Wait for the agent to finish its active run and report settled.
    const settled = await this.waitForSettled(agentId, this.deps.gracefulReleaseTimeoutMs ?? 5000);

    // 3) Failure-injection path: agent died (disconnected/terminated) or never
    // settled within the timeout. Fall through to the forced release flow so
    // the pane is closed and the workspace reclaimed (M5-2 sequencing).
    if (!settled) {
      const rec = await this.deps.registry.get(agentId);
      this.deps.audit.record(
        this.makeEvent(projectId, agentId, EventType.ReleaseFailed, {
          reason: "agent did not settle within timeout",
          status: rec?.status ?? "unknown",
        }),
      );
      // Degrade to forced termination but surface the failure to the caller.
      if (rec?.activeRunId) {
        await this.persistRunResult({
          projectId,
          runId: rec.activeRunId,
          agentId: rec.agentId,
          taskId: rec.activeTaskId,
          outcome: "failed",
          summary: "agent did not settle within timeout; run aborted",
          artifactIds: await this.artifactIdsForRun(rec.activeRunId),
        });
      }
      await this.terminate(rec ?? record, { ...request, mode: "forced" }, "forced");
      throw new AgentNotSettledError(agentId);
    }

    this.deps.audit.record(this.makeEvent(projectId, agentId, EventType.AgentSettled, {}));
    // M6R-5 (AC-3): the active run has settled (distinct from a completed result).
    if (record.activeRunId) {
      this.deps.audit.record(
        this.makeEvent(projectId, agentId, EventType.RunSettled, {
          runId: record.activeRunId,
          taskId: record.activeTaskId,
        }),
      );
    }

    // 4) Settle the git change-set (M3-6): collect diff between base and head.
    if (record.workspaceId) {
      try {
        await this.deps.workspaces.collectChangeSet(record.workspaceId);
      } catch {
        // A workspace without a base commit (read-only/scratch) cannot diff;
        // this is not fatal for a graceful release.
      }
    }

    // 5) Publish the structured result (M4-3): verify deliverables on disk and
    // attest; never declare completion on a silent empty delivery. On success
    // persist a completed RunResult (the run-completion invariant: the run is
    // completed only after a valid structured result is persisted). A failed
    // attestation (silent/empty delivery) does NOT abort the release — it falls
    // through to the AC-3 synthesis below, which records a `partial` result so
    // the run-completion invariant (WB-0037) still holds and partial output is
    // preserved (M4-4).
    let published = false;
    if (record.activeTaskId) {
      let verified = false;
      try {
        verified = await this.verifyAndAttest(projectId, agentId, record.activeTaskId);
      } catch {
        // Attestation failed (M4-3): do not declare completion. The AC-3 block
        // below synthesizes a `partial` result instead.
        verified = false;
      }
      if (verified && record.activeRunId) {
        await this.persistRunResult({
          projectId,
          runId: record.activeRunId,
          agentId,
          taskId: record.activeTaskId,
          outcome: "completed",
          summary: `task ${record.activeTaskId} completed and attested`,
          artifactIds: await this.artifactIdsForRun(record.activeRunId),
        });
        published = true;
        // M7-3 (WB-0048): a successfully attested graceful release is the
        // task's final terminal transition -> emit `task.terminal`.
        await this.recordTaskTerminal({
          taskId: record.activeTaskId,
          terminalStatus: "completed",
          outcome: "completed",
          summary: `task ${record.activeTaskId} completed and attested`,
          finalRunId: record.activeRunId,
        });
      }
    }

    // 5b) M6R-4 (AC-3): the agent settled but produced no published result. The
    // run-completion invariant (WB-0037) still holds — we synthesize a result
    // before termination so the run is never left result-less. The outcome is
    // `partial` (work interrupted / silent settle, output preserved per M4-4)
    // rather than `completed`, and any partial artifacts are carried so the
    // output stays discoverable after a broker restart.
    if (!published && record.activeRunId) {
      const existing = await this.getRunResult(record.activeRunId);
      if (!existing) {
        await this.persistRunResult({
          projectId,
          runId: record.activeRunId,
          agentId,
          taskId: record.activeTaskId,
          outcome: "partial",
          summary: "agent settled without publishing a result; partial output preserved",
          artifactIds: await this.artifactIdsForRun(record.activeRunId),
        });
      }
    }
    this.deps.audit.record(
      this.makeEvent(projectId, agentId, EventType.ReleaseResultPublished, {
        taskId: record.activeTaskId,
        runId: record.activeRunId,
      }),
    );

    // 6) Shutdown Pi, close pane, release/preserve workspace, mark terminated.
    return this.terminate(record, request, "graceful");
  }

  /**
   * Terminate an agent: shutdown the Pi runtime, close its cmux pane, label
   * the run's artifacts partial (unless completing successfully), release or
   * preserve the workspace, then mark terminated and emit lifecycle events.
   */
  private async terminate(
    record: AgentRecord,
    request: ReleaseRequest,
    mode: ReleaseMode,
  ): Promise<ReleaseReceipt> {
    const { agentId, projectId } = record;
    let diagnostics: Record<string, unknown> | undefined;
    // Forced release (M5-2, blueprint §25): abort the active runtime immediately
    // with a kill signal and close the cmux pane — no graceful settle. The
    // partial artifact, dirty workspace, and logs are preserved per the M4-4
    // retention contract (never auto-deleted; only explicit cleanArtifacts).
    // If the runtime/session is already gone the run is `lost` rather than
    // `aborted`; both are terminal, non-success outcomes that keep the partial
    // output discoverable.
    let runOutcome: "aborted" | "lost" | undefined;
    if (mode === "forced") {
      diagnostics = {
        agentId: record.agentId,
        status: record.status,
        sessionId: record.sessionId,
        surfaceId: record.surfaceId,
        workspaceId: record.workspaceId,
        capturedAt: this.deps.clock.now(),
      };
      if (record.sessionId) {
        await this.deps.runtime.abort(record.sessionId);
        runOutcome = "aborted";
      } else {
        runOutcome = "lost";
      }
      // M6R-5 (AC-3): the runtime failed (forced abort / process gone).
      this.deps.audit.record(
        this.makeEvent(projectId, agentId, EventType.RuntimeFailed, {
          runId: record.activeRunId,
          taskId: record.activeTaskId,
          reason: runOutcome,
        }),
      );
      // M5.x: persist a result for the aborted run BEFORE marking it terminal,
      // so the run-completion invariant (no result after terminal) still holds.
      // The run was killed, so the outcome is partial (work interrupted, output
      // preserved per M4-4) or failed (lost), and the preserved artifact ids are
      // carried so the partial output stays discoverable.
      if (record.activeRunId) {
        const outcome: RunOutcome = runOutcome === "lost" ? "failed" : "partial";
        await this.persistRunResult({
          projectId,
          runId: record.activeRunId,
          agentId,
          taskId: record.activeTaskId,
          outcome,
          summary:
            runOutcome === "lost"
              ? "run lost: agent/runtime gone, no result produced"
              : "run aborted: agent terminated before completing",
          artifactIds: await this.artifactIdsForRun(record.activeRunId),
        });
        // M7-3 (WB-0048): a forced abort/lost is the task's final terminal
        // transition -> emit `task.terminal` (failed). The event references the
        // just-persisted result; retries that would reschedule a new run do NOT
        // reach this path (they stay in-flight and never emit here).
        if (record.activeTaskId) {
          await this.recordTaskTerminal({
            taskId: record.activeTaskId,
            terminalStatus: "failed",
            outcome,
            summary:
              runOutcome === "lost"
                ? "run lost: agent/runtime gone, no result produced"
                : "run aborted: agent terminated before completing",
            finalRunId: record.activeRunId,
          });
        }
      }
      if (record.surfaceId) await this.deps.surfaces.close(record.surfaceId);
      if (record.activeRunId) {
        await this.deps.registry.updateRunStatus(record.agentId, runOutcome);
      }
    } else {
      if (record.sessionId) await this.deps.runtime.shutdown(record.sessionId);
      if (record.surfaceId) await this.deps.surfaces.close(record.surfaceId);
    }
    if (record.surfaceId) {
      const key = String(projectId);
      if (this.lastSpecialistSurfaceByProject.get(key) === record.surfaceId) {
        this.lastSpecialistSurfaceByProject.delete(key);
      }
    }
    this.deps.audit.record(
      this.makeEvent(projectId, agentId, EventType.ReleasePaneClosed, {
        surfaceId: record.surfaceId,
      }),
    );
    // A run ended without succeeding: its artifacts are partial and must stay
    // discoverable. Forced release (M5 kill sequencing) must not delete them.
    if (record.activeRunId && mode !== "graceful") {
      await this.deps.artifacts.markPartial({ runId: record.activeRunId });
    }
    // Default: preserve the worktree (dirty/partial work stays discoverable) unless
    // the release request explicitly opts out (preserveWorkspace === false).
    if (record.workspaceId) {
      if (request.preserveWorkspace === false) {
        await this.deps.workspaces.releaseWorkspace(record.workspaceId);
      } else {
        await this.deps.workspaces.preserveWorkspace(record.workspaceId);
      }
    }
    await this.deps.registry.updateStatus(agentId, "terminated");

    // Structured lifecycle events. Every release — graceful, immediate, or
    // forced — emits ReleaseCompleted so the release lifecycle is always
    // observable as finished. Forced release (M5-2) additionally emits a
    // dedicated `agent.force-released` event with a diagnostics snapshot
    // (§28 instruction 8: preserve partial outputs/logs for post-mortem) so the
    // abort is observable and never silently loses work. The graceful-release
    // fall-through to forced termination (agent dies mid-drain / never settles)
    // therefore closes the pane AND records ReleaseCompleted. Graceful/immediate
    // emit ReleaseCompleted alone.
    if (mode === "forced" && diagnostics) {
      this.deps.audit.record(
        this.makeEvent(record.projectId, request.agentId, "agent.force-released", {
          reason: request.reason ?? "forced",
          runOutcome,
          diagnostics,
        }),
      );
    }
    this.deps.audit.record(
      this.makeEvent(projectId, agentId, EventType.ReleaseCompleted, {
        reason: request.reason ?? "completed",
        mode,
      }),
    );
    const receipt: ReleaseReceipt = {
      agentId,
      releasedAt: this.deps.clock.now(),
      mode,
    };
    if (diagnostics) receipt.diagnostics = diagnostics;
    return receipt;
  }

  /**
   * M5-7 / blueprint §8.6: a privileged reconciliation pass (agents, surfaces,
   * workspaces, tasks). Like every privileged command it must carry and
   * validate the current fencing token; a stale orchestrator's reconcile is
   * rejected after a lease takeover.
   *
   * Runs the dedicated {@link ReconcilerImpl} over all four domains and merges
   * the structured reports (all seven §8.6 conditions) into a single report.
   * Reconcile actions are safe and idempotent (flag + gentle reconcile; never
   * silently delete retained workspaces/artifacts — M4-4).
   */
  async reconcile(auth: OrchestratorAuth): Promise<ReconciliationReport> {
    this.requireOrchestratorKind(auth);
    await this.requireFencing(auth);
    // WB-0033 (§21): bind the orchestrator principal to a registered
    // orchestrator-role agent in the project (on top of fencing).
    await this.authorizeOrchestratorControl(auth);
    const reconciler: ReconcilerPort = new ReconcilerImpl({
      projectId: auth.projectId,
      registry: this.deps.registry,
      tasks: this.deps.taskManager,
      workspaces: this.deps.workspaces,
      surfaces: this.deps.surfaces,
      runtime: this.deps.runtime,
      lease: this.deps.lease,
      clock: this.deps.clock,
      ids: this.deps.ids,
      audit: this.deps.audit,
      ...(this.deps.reconcileIdentityExpiryMs !== undefined
        ? { identityExpiryMs: this.deps.reconcileIdentityExpiryMs }
        : {}),
    });
    const [agents, surfaces, workspaces, tasks] = await Promise.all([
      reconciler.reconcileAgents(),
      reconciler.reconcileSurfaces(),
      reconciler.reconcileWorkspaces(),
      reconciler.reconcileTasks(),
    ]);
    const report: ReconciliationReport = {
      reconciledAt: agents.reconciledAt,
      projectId: agents.projectId,
      agentsWithNoConnection: agents.agentsWithNoConnection,
      connectionsWithExpiredIdentity: agents.connectionsWithExpiredIdentity,
      closedSurfaces: surfaces.closedSurfaces,
      orphanProcesses: surfaces.orphanProcesses,
      orphanSurfaces: surfaces.orphanSurfaces,
      tasksWithoutAgent: tasks.tasksWithoutAgent,
      staleLeases: tasks.staleLeases,
      unusedWorktrees: workspaces.unusedWorktrees,
    };
    await this.deps.audit.record(
      this.makeEvent(auth.projectId, auth.holderAgentId, "orchestrator.reconcile", {
        agentsWithNoConnection: report.agentsWithNoConnection.length,
        connectionsWithExpiredIdentity: report.connectionsWithExpiredIdentity.length,
        closedSurfaces: report.closedSurfaces.length,
        orphanProcesses: report.orphanProcesses.length,
        orphanSurfaces: report.orphanSurfaces.length,
        tasksWithoutAgent: report.tasksWithoutAgent.length,
        staleLeases: report.staleLeases.length,
        unusedWorktrees: report.unusedWorktrees.length,
      }),
    );
    return report;
  }

  /**
   * M5-4 (blueprint §20.3) broker restart recovery. Runs once on (re)start after
   * the durable state has been loaded from SQLite (M1), the orchestrator lease
   * has been re-acquired, and the socket has been reopened by the broker server.
   *
   * Steps (§20.3):
   *   1-2. durable state is already loaded into the injected repos; mark every
   *        still-live connection (pre-restart) `disconnected` — its socket died
   *        with the old broker process.
   *   3. leases are retained to expiry by the lease service (the re-acquired
   *        lease is not force-released here).
   *   4. socket reopen is the broker server's job (handled by the caller).
   *   5. wait up to `reconnectWaitMs` for agents to re-establish a connection
   *        via the M5-3 reconnect handshake.
   *   6. reconcile cmux surfaces/processes (present vs missing) for the live
   *        agents' panes.
   *   7. after the reconnect window, agents still `disconnected` with an active
   *        run are marked `lost`; their tasks are `orphaned`.
   *   8. workspaces + artifacts are preserved (never reclaimed) so partial/dirty
   *        work stays discoverable for post-mortem / controlled retry (M5-6).
   *   9. controlled retry/release is left to the orchestrator (requestSpawn /
   *        requestRelease); recovery only fences duplicate orchestrators and
   *        stabilizes durable state.
   *
   * This is a privileged command: it must carry the current fencing token
   * (M5-7 §20.4). A stale orchestrator's recovery (e.g. a second instance that
   * did not take over the lease) is rejected by {@link requireFencing}, so a
   * restarted broker never spawns a second authoritative orchestrator.
   */
  async recover(auth: OrchestratorAuth, request: RecoverRequest): Promise<RecoveryReport> {
    this.requireOrchestratorKind(auth);
    await this.requireFencing(auth);
    // WB-0033 (§21): bind the orchestrator principal to a registered
    // orchestrator-role agent in the project (on top of fencing).
    await this.authorizeOrchestratorControl(auth);
    const projectId = request.projectId;
    const now = this.deps.clock.now();

    // Step 1-2: load durable state and mark every still-live connection disconnected.
    const agents = await this.deps.registry.list({ projectId });
    const disconnectedAgentIds: AgentId[] = [];
    const expectedSurfaces: SurfaceId[] = [];
    for (const record of agents) {
      if (AGENT_LIVE_STATUSES.includes(record.status)) {
        // The old connection's socket died with the previous broker process;
        // mark the agent disconnected so it must reconnect (M5-3) to resume.
        await this.deps.registry.updateStatus(record.agentId, "disconnected");
        disconnectedAgentIds.push(record.agentId);
      }
      if (record.surfaceId) expectedSurfaces.push(record.surfaceId);
    }

    // Step 6: reconcile cmux surfaces/processes against what is actually live.
    const reconciliation = await this.deps.surfaces.reconcile(projectId, expectedSurfaces);

    // Step 5: wait for reconnecting agents (M5-3 handshake) before reconciling
    // unrecovered runs. A zero wait reconciles immediately (tests / no agents).
    const waitMs = request.reconnectWaitMs ?? 0;
    if (waitMs > 0) {
      await this.waitForReconnect(projectId, waitMs);
    }

    // Step 7-8: any agent still disconnected with an active, non-terminal run is
    // unrecoverable for now — mark the run `lost` and its task `orphaned`, while
    // preserving the workspace + artifacts so the work stays discoverable.
    const lostRunIds: RunId[] = [];
    const orphanedTaskIds: TaskId[] = [];
    const preservedWorkspaceIds: WorkspaceId[] = [];
    const stillDisconnected = await this.deps.registry.list({ projectId, status: "disconnected" });
    for (const record of stillDisconnected) {
      if (!record.activeRunId) continue;
      // Only orphan runs that were in flight (not already a success/failure).
      const runStatus = await this.runStatusOf(record.agentId);
      if (runStatus === "succeeded" || runStatus === "failed") continue;
      await this.deps.registry.updateRunStatus(record.agentId, "lost");
      lostRunIds.push(record.activeRunId);
      await this.deps.audit.record(
        this.makeEvent(projectId, record.agentId, EventType.RunLost, {
          runId: record.activeRunId,
          taskId: record.activeTaskId,
        }),
      );
      if (record.activeTaskId) {
        const task = await this.deps.taskManager.get(record.activeTaskId);
        if (task && task.status !== "orphaned" && task.status !== "completed") {
          await this.deps.taskManager.save({
            ...task,
            status: "orphaned",
            updatedAt: now,
          });
          orphanedTaskIds.push(record.activeTaskId);
          await this.deps.audit.record(
            this.makeEvent(projectId, record.agentId, EventType.TaskOrphaned, {
              taskId: record.activeTaskId,
              runId: record.activeRunId,
            }),
          );
        }
      }
      // Step 8: preserve the workspace (and thus the artifacts on disk) rather
      // than reclaiming it, so partial/dirty output stays discoverable. Best-effort:
      // a workspace whose record is already gone must not block recovery.
      if (record.workspaceId) {
        try {
          await this.deps.workspaces.preserveWorkspace(record.workspaceId);
          preservedWorkspaceIds.push(record.workspaceId);
        } catch {
          // Workspace record missing (e.g. already reclaimed) — keep recovering.
        }
      }
    }

    const report: RecoveryReport = {
      recoveredAt: now,
      projectId,
      disconnectedAgentIds,
      lostRunIds,
      orphanedTaskIds,
      missingSurfaceIds: reconciliation.missing,
      preservedWorkspaceIds,
      leaseHeld: true,
      fencingToken: auth.fencingToken,
    };
    await this.deps.audit.record(
      this.makeEvent(projectId, auth.holderAgentId, EventType.BrokerRestarted, {
        disconnectedAgents: disconnectedAgentIds.length,
        lostRuns: lostRunIds.length,
        orphanedTasks: orphanedTaskIds.length,
        missingSurfaces: reconciliation.missing.length,
        fencingToken: auth.fencingToken,
      }),
    );
    return report;
  }

  /**
   * M5-6 (blueprint §24) task retry after lost runs — the controlled retry half
   * of M5-4's step 9 ('allow controlled retry or release'). This is a privileged
   * command and must carry the current fencing token (M5-7 §20.4); a stale
   * orchestrator's retry pass is rejected after a lease takeover.
   *
   * It scans the project for `orphaned` tasks (the M5-4 lost-run outcome) and,
   * for each within its §18 budget, re-queues it as a NEW run while reusing any
   * valid prior artifacts (M4-2) and preserving partial outputs (M4-4). The
   * retry emits structured events (§22) for every transition.
   */
  async retryOrphanedTasks(
    auth: OrchestratorAuth,
    request: RetryOrphanedRequest,
  ): Promise<RetryReport> {
    this.requireOrchestratorKind(auth);
    await this.requireFencing(auth);
    // WB-0033 (§21): bind the orchestrator principal to a registered
    // orchestrator-role agent in the project (on top of fencing).
    await this.authorizeOrchestratorControl(auth);
    const expectedArtifacts = new Map(
      (request.expectedArtifacts ?? []).map((e) => [
        e.taskId,
        e.types.map((t) => ({
          artifactId: parseArtifactId(`${e.taskId}:${t}`),
          type: t as ArtifactType,
        })),
      ]),
    );
    const taskRetry = this.deps.taskRetry!;
    const inner = await taskRetry.retryOrphanedTasks(
      request.projectId,
      this.buildRetryOptions(request, expectedArtifacts),
    );
    const toOutcome = (r: {
      taskId: TaskId;
      retried: boolean;
      exhausted: boolean;
      skipped: boolean;
      reusedArtifactTypes: ArtifactType[];
      missingArtifactTypes: ArtifactType[];
      newRunId?: RunId;
      attempt?: number;
    }): RetryOutcome => {
      const outcome: RetryOutcome = {
        taskId: r.taskId,
        retried: r.retried,
        exhausted: r.exhausted,
        skipped: r.skipped,
        reusedArtifactTypes: r.reusedArtifactTypes,
        missingArtifactTypes: r.missingArtifactTypes,
      };
      // exactOptionalPropertyTypes: only set optional fields when present.
      if (r.newRunId !== undefined) outcome.newRunId = r.newRunId;
      if (r.attempt !== undefined) outcome.attempt = r.attempt;
      return outcome;
    };
    return {
      projectId: request.projectId,
      scheduled: inner.scheduled.map(toOutcome),
      exhausted: inner.exhausted.map(toOutcome),
      skipped: inner.skipped.map(toOutcome),
    };
  }

  /**
   * Build the orchestrator-layer retry options from the wire request, honouring
   * `exactOptionalPropertyTypes` (no `undefined` in optional slots).
   */
  private buildRetryOptions(
    request: RetryOrphanedRequest,
    expectedArtifacts: Map<TaskId, ExpectedArtifact[]>,
  ): RetryOrphanedOptions {
    const options: RetryOrphanedOptions = { expectedArtifacts };
    if (request.maxRetries !== undefined) {
      options.budget = { maxRetries: request.maxRetries };
    }
    if (request.assignTo !== undefined) {
      options.assignTo = request.assignTo;
    }
    return options;
  }

  /**
   * Poll until `deadlineMs` for agents to leave the `disconnected` state (i.e.
   * they reconnected via the M5-3 handshake). Returns early once no agent is
   * still disconnected, so recovery does not wait the full window when every
   * agent has already rejoined.
   */
  private async waitForReconnect(projectId: ProjectId, deadlineMs: number): Promise<void> {
    const deadline = Date.now() + deadlineMs;
    while (Date.now() < deadline) {
      const disconnected = await this.deps.registry.list({ projectId, status: "disconnected" });
      if (disconnected.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** Read the current run-status outcome recorded on an agent's active run. */
  private async runStatusOf(agentId: AgentId): Promise<RunStatus | null> {
    const record = await this.deps.registry.get(agentId);
    return record?.runStatus ?? null;
  }

  /**
   * When a send targets an idle persistent agent whose current run already has
   * a published result, mint a fresh activeRunId so a follow-up publish can
   * succeed (one-result-per-run invariant).
   */
  private async maybeMintFollowUpRun(recipient: AgentRecord): Promise<void> {
    if (
      !recipient.activeRunId ||
      !this.deps.runResults ||
      recipient.status !== "idle" ||
      !recipient.persistent
    ) {
      return;
    }
    const existingResult = await this.deps.runResults.getByRunId(recipient.activeRunId);
    if (
      !shouldMintFollowUpRun({
        status: recipient.status,
        persistent: recipient.persistent,
        activeRunId: recipient.activeRunId,
        existingResult,
      })
    ) {
      return;
    }
    const newRunId = mintRunId((prefix) => this.deps.ids.generate(prefix));
    await this.deps.registry.setActiveRunId(recipient.agentId, newRunId);
    this.deps.audit.record(
      this.makeEvent(recipient.projectId, recipient.agentId, EventType.RunStarted, {
        runId: newRunId,
        taskId: recipient.activeTaskId,
      }),
    );
  }

  /** Validate the agent-supplied outcome against the generic core enum (AC-5). */
  private validateOutcome(outcome: RunOutcome): RunOutcome {
    if (!RUN_OUTCOMES.has(outcome)) {
      throw new InvalidRunResultError(`outcome '${outcome}' is not a valid generic outcome`);
    }
    return outcome;
  }

  private async waitForSettled(agentId: AgentId, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rec = await this.deps.registry.get(agentId);
      if (!rec) return false;
      if (rec.status === "settled" || rec.status === "idle") return true;
      if (rec.status === "draining") {
        // Still draining: keep waiting for the agent to finish and settle.
        await new Promise((resolve) => setTimeout(resolve, 20));
        continue;
      }
      if (TERMINAL_STATUSES.has(rec.status)) return false;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  }

  private deriveAgentId(projectId: ProjectId, persona: PersonaId, idempotencyKey: string): AgentId {
    const suffix = shortHash(idempotencyKey).slice(0, 8);
    return parseAgentId(`${projectId}:${persona}:${suffix}`);
  }

  /**
   * M4-3: verify the agent's task deliverables exist on disk and are non-empty,
   * then emit an immutable attestation audit event. Throws
   * {@link ArtifactVerificationError} (blocking release / task completion) when
   * verification fails, and marks the task failed.
   */
  private async verifyAndAttest(
    projectId: ProjectId,
    agentId: AgentId,
    taskId: TaskId,
  ): Promise<boolean> {
    const result = await verifyArtifacts(this.deps.artifacts, taskId);
    if (!result.ok) {
      const reason =
        result.missing.length > 0 && result.empty.length > 0
          ? "deliverables missing or empty on disk"
          : result.missing.length > 0
            ? "expected deliverables missing on disk"
            : "expected deliverables are empty (0 bytes) on disk";
      this.deps.audit.record(
        this.makeEvent(projectId, agentId, EventType.ArtifactVerificationFailed, {
          taskId,
          reason,
          missing: result.missing,
          empty: result.empty,
        }),
      );
      await this.failTask(taskId);
      throw new ArtifactVerificationError(taskId, reason, {
        missing: result.missing,
        empty: result.empty,
      });
    }
    this.deps.audit.record(
      this.makeEvent(projectId, agentId, EventType.ArtifactAttestation, { taskId }),
    );
    // M6R-5 (AC-3): an artifact was published/attested for the task's run.
    const rec = await this.deps.registry.get(agentId);
    if (rec?.activeRunId) {
      this.deps.audit.record(
        this.makeEvent(projectId, agentId, EventType.ArtifactPublished, {
          runId: rec.activeRunId,
          taskId,
        }),
      );
    }
    return true;
  }

  /**
   * M5.x: collect the artifact ids recorded for a run (for inclusion in a
   * published RunResult). Returns [] when the run produced no artifacts.
   */
  private async artifactIdsForRun(runId: RunId): Promise<string[]> {
    const manifest = await this.deps.artifacts.getManifest({ runId });
    return manifest.map((a) => a.artifactId);
  }

  /**
   * M5.x: persist a run's structured result, enforcing the run-completion
   * invariant — a run that is already terminal may not publish a new result.
   * Idempotent re-publication (same payload) is a no-op; a differing payload
   * for an already-published run is rejected by the repository.
   */
  private async persistRunResult(params: {
    projectId: ProjectId;
    runId: RunId;
    agentId: AgentId;
    taskId: TaskId | null;
    outcome: RunOutcome;
    summary: string;
    artifactIds: string[];
    warnings?: string[];
    nextActions?: string[];
    data?: Record<string, unknown>;
  }): Promise<RunResult> {
    // Pre-M5.x call sites that construct the Broker without a runResults store
    // simply skip persistence (the rest of the release lifecycle is unchanged).
    if (!this.deps.runResults) {
      return {
        runId: params.runId,
        taskId: params.taskId ?? (parseTaskId("none") as TaskId),
        agentId: params.agentId,
        outcome: params.outcome,
        summary: params.summary,
        artifactIds: params.artifactIds,
        warnings: params.warnings ?? [],
        nextActions: params.nextActions ?? [],
        completedAt: this.deps.clock.now(),
      };
    }
    const status = await this.runStatusOf(params.agentId);
    if (status && TERMINAL_RUN_STATUSES.has(status)) {
      throw new ConflictingRunResultError(
        params.runId,
        `run is already terminal (${status}); no further result may be published`,
      );
    }
    const existing = await this.deps.runResults.getByRunId(params.runId);
    const result: RunResult = {
      runId: params.runId,
      taskId: params.taskId ?? (parseTaskId("none") as TaskId),
      agentId: params.agentId,
      outcome: params.outcome,
      summary: params.summary,
      artifactIds: params.artifactIds,
      warnings: params.warnings ?? [],
      nextActions: params.nextActions ?? [],
      ...(params.data !== undefined ? { data: params.data } : {}),
      completedAt: this.deps.clock.now(),
    };
    await this.deps.runResults.save(result);
    this.deps.audit.record(
      this.makeEvent(params.projectId, params.agentId, EventType.ReleaseResultPublished, {
        runId: params.runId,
        taskId: params.taskId,
        outcome: params.outcome,
      }),
    );
    // M6R-5 (AC-3): a run reaching a terminal outcome emits a run-lifecycle event.
    const terminalType =
      params.outcome === "failed"
        ? EventType.RunFailed
        : params.outcome === "completed"
          ? EventType.RunCompleted
          : null;
    if (terminalType) {
      this.deps.audit.record(
        this.makeEvent(params.projectId, params.agentId, terminalType, {
          runId: params.runId,
          taskId: params.taskId,
          outcome: params.outcome,
        }),
      );
    }
    // First successful persist → push result notify to the project orchestrator.
    if (!existing) {
      await this.deliverRunResultNotify(params.projectId, result);
    }
    return result;
  }

  /**
   * Auto-notify the project orchestrator when a run result is first published.
   * Best-effort: publish succeeds even if notify delivery fails.
   */
  private async deliverRunResultNotify(projectId: ProjectId, result: RunResult): Promise<void> {
    const key = String(result.runId);
    if (this.notifiedRunIds.has(key)) return;
    const to = orchestratorAgentId(projectId);
    // Ensure the project orchestrator is a known recipient so MessageBroker
    // will persist (authenticate normally registers it; cover the edge where
    // publish races ahead of orch auth).
    if (!(await this.deps.registry.get(to))) {
      await this.register({
        projectId,
        agentId: to,
        persona: parsePersonaId("orchestrator"),
        role: "orchestrator",
        status: "ready",
      });
    }
    const textLines = [
      `[Run result from ${result.agentId}]`,
      `outcome: ${result.outcome}`,
      `summary: ${result.summary}`,
      `taskId: ${result.taskId}`,
      `runId: ${result.runId}`,
    ];
    const metadata: Record<string, unknown> = {
      kind: "run_result_notify",
      outcome: result.outcome,
      summary: result.summary,
      taskId: String(result.taskId),
      runId: String(result.runId),
      agentId: String(result.agentId),
    };
    if (result.artifactIds.length > 0) {
      textLines.push(`artifactIds: ${JSON.stringify(result.artifactIds)}`);
      metadata.artifactIds = result.artifactIds;
    }
    if (result.data !== undefined) {
      textLines.push(`data: ${JSON.stringify(result.data)}`);
      metadata.data = result.data;
    }
    const message: AgentMessage = {
      schemaVersion: 1,
      messageId: parseMessageId(this.deps.ids.generate("msg")),
      idempotencyKey: `run-result-notify-${result.runId}`,
      correlationId: `run-result:${result.runId}`,
      projectId,
      taskId: result.taskId,
      runId: result.runId,
      from: result.agentId,
      to,
      type: "progress",
      requestedDelivery: "followUp",
      urgency: "normal",
      expectsReply: false,
      body: {
        text: textLines.join("\n"),
        metadata,
      },
      createdAt: this.deps.clock.now(),
    };
    try {
      const receipt = await this.deps.broker.send(message);
      if (receipt.status === "rejected") {
        console.error(
          `[broker] run_result_notify persist rejected to=${to} reason=${receipt.reason ?? "unknown"}`,
        );
        return;
      }
      // Live push (or no-op if orchestrator offline — mailbox flush on reconnect).
      this.deliverySink?.(message);
      this.notifiedRunIds.add(key);
    } catch (error) {
      console.error("[broker] run_result_notify delivery failed:", String(error));
    }
  }

  /**
   * M7-3 (WB-0048): mark a task as failed (M4-3) and emit the single task-level
   * terminal event. A silent/empty delivery must not be reported as success, so
   * `failed` is a genuine terminal transition. The event references (does not
   * copy) the persisted run result via `finalRunId`, mirroring `RunResult`.
   */
  private async failTask(taskId: TaskId): Promise<void> {
    const task = await this.deps.taskManager.get(taskId);
    if (!task) return;
    if (task.status === "completed" || task.status === "failed") return;
    await this.recordTaskTerminal({
      taskId,
      terminalStatus: "failed",
      outcome: "failed",
      summary: "task failed (deliverable verification failed or no successful result)",
    });
  }

  /**
   * M7-3 (WB-0048): single task-level terminal-transition path. Atomically
   * records the task's final terminal status AND emits `EventType.TaskTerminal`
   * (delivered through the M6R-5 subscription boundary). The event REFERENCES
   * the persisted final result (via `finalRunId`) rather than copying it;
   * subscribers retrieve result details through the public broker API.
   *
   * It fires only on the final terminal transition. The logical transition is
   * idempotent per task: once a task is already terminal this is a no-op, so a
   * broker restart that replays the release flow cannot create a second logical
   * terminal event (consumers still dedupe on eventId/sequence at the boundary).
   */
  private async recordTaskTerminal(params: {
    taskId: TaskId;
    terminalStatus: "completed" | "failed" | "cancelled";
    outcome: "completed" | "partial" | "failed";
    summary: string;
    finalRunId?: RunId;
  }): Promise<void> {
    const task = await this.deps.taskManager.get(params.taskId);
    if (!task) return;
    // Idempotency: a task that already reached a terminal status must not emit
    // a second logical terminal transition (broker restart safety).
    if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
      return;
    }
    const updated: TaskRecord = {
      ...task,
      status: params.terminalStatus,
      updatedAt: this.deps.clock.now(),
    };
    await this.deps.taskManager.save(updated);
    const results = this.deps.runResults
      ? await this.deps.runResults.listByTaskId(params.taskId)
      : [];
    const finalResult =
      params.finalRunId !== undefined
        ? (results.find((r) => r.runId === params.finalRunId) ?? null)
        : results.length > 0
          ? results[results.length - 1]
          : null;
    const runIds = results.map((r) => r.runId);
    const spawn =
      (await this.deps.spawnRequests.findByTaskId(params.taskId)) ??
      (task.idempotencyKey ? await this.deps.spawnRequests.find(task.idempotencyKey) : null);
    this.deps.audit.record(
      this.makeEvent(
        task.projectId,
        task.assignedAgentId ?? (parseAgentId("none") as AgentId),
        EventType.TaskTerminal,
        {
          ...makeTaskTerminalPayload({
            taskId: params.taskId,
            terminalStatus: params.terminalStatus,
            outcome: params.outcome,
            summary: params.summary,
            artifactIds: finalResult ? (finalResult.artifactIds as ArtifactId[]) : [],
            runIds,
            ...(finalResult ? { finalRunId: finalResult.runId } : {}),
            ...(spawn?.externalReference
              ? { externalReference: spawn.externalReference }
              : {}),
          }),
          // `task.terminal` rides on the SystemEvent envelope; include the task's
          // project for envelope filtering parity with other events.
        },
      ),
    );
  }

  private makeEvent(
    projectId: ProjectId,
    agentId: AgentId,
    type: string,
    payload: Record<string, unknown>,
  ): SystemEvent {
    return {
      eventId: this.deps.ids.generate("evt"),
      sequence: 0,
      projectId,
      agentId,
      type,
      payload,
      occurredAt: this.deps.clock.now(),
    };
  }
}

function toSpawnReceipt(record: AgentRecord): SpawnReceipt {
  return {
    agentId: record.agentId,
    surfaceId: record.surfaceId ?? parseSurfaceId("none"),
    sessionId: record.sessionId ?? parseSessionId("none"),
    workspaceId: record.workspaceId ?? parseWorkspaceId("none"),
    status: record.status,
    taskId: record.activeTaskId,
    runId: record.activeRunId,
  };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Visible cmux tab title: `persona:suffix` from `project:persona:suffix`. */
function shortAgentPaneTitle(agentId: AgentId): string {
  const parts = String(agentId).split(":");
  if (parts.length >= 3) return parts.slice(1).join(":");
  return String(agentId);
}

/**
 * Project the full {@link PersonaDefinition} down to the minimal shape the
 * {@link AgentMessagingPolicy} needs. Returns a safe default when the persona is
 * unknown so the policy can deny (deny-wins) rather than crash.
 */
function toPolicyPersona(persona: PersonaDefinition | null): PersonaDefinitionLike {
  if (!persona) {
    return { id: parsePersonaId("unknown"), role: "specialist" };
  }
  const projected: PersonaDefinitionLike = { id: persona.id, role: persona.role };
  if (persona.communication) projected.communication = persona.communication;
  return projected;
}

/**
 * Project an {@link AgentRecord} down to the minimal shape the
 * {@link ControlPlanePolicy} needs to validate a principal's identity binding.
 */
function toControlPlaneRecord(record: AgentRecord): ControlPlaneAgentRecord {
  return {
    agentId: record.agentId,
    projectId: record.projectId,
    role: record.role,
    connectionId: record.connectionId,
    supersededConnectionIds: record.supersededConnectionIds,
  };
}
