import type { AgentRecord, AgentView } from "@contracts/agents";
import type { AgentId, InstanceId, PersonaId, ProjectId, TaskId } from "@contracts/ids";
import { orchestratorAgentId, parsePersonaId } from "@contracts/ids";
import type { OrchestratorLease } from "@contracts/leases";
import type { MessageReceipt } from "@contracts/messages";
import { parseAgentMessage } from "@contracts/messages";
import type { AgentRegistry } from "@contracts/ports/agent-registry";
import type { MessageBroker } from "@contracts/ports/message-broker";
import type { PersonaStore } from "@contracts/ports/persona-store";
import type { AuditLogger } from "@contracts/ports/audit-logger";
import type { Clock } from "@contracts/ports/clock";
import type { IdGenerator } from "@contracts/ports/id-generator";
import { PersonaNotFoundError } from "@contracts/errors";
import type { SystemEvent } from "@contracts/events";
import { EventType } from "@contracts/events";
import type { OrchestratorLeaseService } from "./orchestrator-lease-service";
import type { ArtifactReuseDecider, ExpectedArtifact } from "./artifact-reuse-decider";
import type {
  RetryBudget,
  RetryOrphanedOptions,
  RetryReport,
  TaskRetryService,
} from "./task-retry-service";

export interface RegisterSpecialistInput {
  projectId: ProjectId;
  agentId: AgentId;
  persona: PersonaId;
}

export class OrchestratorService {
  constructor(
    private readonly registry: AgentRegistry,
    private readonly leases: OrchestratorLeaseService,
    private readonly broker: MessageBroker,
    private readonly personas: PersonaStore,
    private readonly audit: AuditLogger,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly reuse: ArtifactReuseDecider,
    private readonly retries: TaskRetryService,
  ) {}

  async registerOrchestrator(projectId: ProjectId): Promise<AgentRecord> {
    const agentId = orchestratorAgentId(projectId);
    const existing = await this.registry.get(agentId);
    if (existing) return existing;
    const now = this.clock.now();
    const record: AgentRecord = {
      agentId,
      projectId,
      persona: parsePersonaId("orchestrator"),
      role: "orchestrator",
      status: "ready",
      connectionId: null,
      sessionId: null,
      surfaceId: null,
      workspaceId: null,
      activeTaskId: null,
      activeRunId: null,
      persistent: false,
      reconnectCredential: null,
      supersededConnectionIds: [],
      createdAt: now,
      updatedAt: now,
    };
    await this.registry.register(record);
    await this.audit.record(
      this.makeEvent(projectId, agentId, EventType.AgentRegistered, { role: "orchestrator" }),
    );
    return record;
  }

  async acquireOrchestratorLease(
    projectId: ProjectId,
    holderAgentId: AgentId,
    holderInstanceId: InstanceId,
  ): Promise<OrchestratorLease> {
    return this.leases.acquireOrchestrator(projectId, holderAgentId, holderInstanceId);
  }

  async registerSpecialist(input: RegisterSpecialistInput): Promise<AgentRecord> {
    const persona = await this.personas.get(input.persona);
    if (!persona) {
      throw new PersonaNotFoundError(input.persona);
    }
    const now = this.clock.now();
    const record: AgentRecord = {
      agentId: input.agentId,
      projectId: input.projectId,
      persona: input.persona,
      role: "specialist",
      status: "allocated",
      connectionId: null,
      sessionId: null,
      surfaceId: null,
      workspaceId: null,
      activeTaskId: null,
      activeRunId: null,
      persistent: false,
      reconnectCredential: null,
      supersededConnectionIds: [],
      createdAt: now,
      updatedAt: now,
    };
    await this.registry.register(record);
    await this.audit.record(
      this.makeEvent(input.projectId, input.agentId, EventType.AgentRegistered, {
        role: "specialist",
        persona: input.persona,
      }),
    );
    return record;
  }

  async listAgents(projectId: ProjectId): Promise<AgentView[]> {
    const records = await this.registry.list({ projectId });
    return records.map(toAgentView);
  }

  /**
   * M4-2 re-run path: decides which of a task's expected artifacts can be reused
   * from a prior run (valid manifest + on-disk file) versus which must be
   * regenerated. The decision reads only the manifest (type + hash), never wall-clock.
   */
  async planReuse(taskId: TaskId, expected: ExpectedArtifact[]) {
    return this.reuse.planReuse(taskId, expected);
  }

  /** True when every expected artifact type is already present with a content hash. */
  async canReuse(taskId: TaskId, expected: ExpectedArtifact[]): Promise<boolean> {
    return this.reuse.canReuse(taskId, expected);
  }

  /**
   * M5-6 (blueprint §24) task retry after lost runs. Scans the project for
   * `orphaned` tasks (the M5-4 lost-run outcome) and retries each as a new run
   * within its §18 budget, reusing valid prior artifacts via M4-2 and preserving
   * partial outputs (M4-4). Delegates to the injected {@link TaskRetryService}.
   */
  retryOrphanedTasks(
    projectId: ProjectId,
    options?: RetryOrphanedOptions,
  ): Promise<RetryReport> {
    return this.retries.retryOrphanedTasks(projectId, options);
  }

  /** The §18 retry budget currently applied to orphaned-task retries. */
  defaultRetryBudget(): RetryBudget {
    return { maxRetries: 3 };
  }

  async sendMessage(raw: unknown): Promise<MessageReceipt> {
    const message = parseAgentMessage(raw);
    return this.broker.send(message);
  }

  private makeEvent(
    projectId: ProjectId,
    agentId: AgentId,
    type: string,
    payload: Record<string, unknown>,
  ): SystemEvent {
    const event: SystemEvent = {
      eventId: this.ids.generate("evt"),
      sequence: 0,
      projectId,
      type,
      payload,
      occurredAt: this.clock.now(),
    };
    event.agentId = agentId;
    return event;
  }
}

function toAgentView(record: AgentRecord): AgentView {
  const view: AgentView = {
    agentId: record.agentId,
    persona: record.persona,
    role: record.role,
    status: record.status,
    connected: record.connectionId !== null,
  };
  if (record.activeTaskId !== null) view.activeTaskId = record.activeTaskId;
  if (record.activeRunId !== null) view.activeRunId = record.activeRunId;
  if (record.surfaceId !== null) view.surfaceId = record.surfaceId;
  if (record.workspaceId !== null) view.workspaceId = record.workspaceId;
  if (record.standingInstructions) view.standingInstructions = record.standingInstructions;
  return view;
}
