import { describe, it, expect } from "vitest";
import { Broker } from "./broker";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { InMemoryLeaseRepository } from "../infrastructure/in-memory/in-memory-lease-repository";
import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { createTestTaskManager } from "../test-support/test-task-manager";
import { InMemoryPersonaStore } from "../infrastructure/in-memory/in-memory-persona-store";
import { InMemoryProjectRepository } from "../infrastructure/in-memory/in-memory-project-repository";
import { InMemorySpawnRequestRepository } from "../infrastructure/in-memory/in-memory-spawn-request-repository";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import {
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseAgentId,
  orchestratorAgentId,
  type ProjectId,
} from "@contracts/ids";
import { SpawnFailedError } from "@contracts/errors";
import type {
  AttachRequest,
  WorkspaceManager,
  WorkspaceRequest,
  WorkspaceHandle,
  WorkspacePatch,
} from "@contracts/ports/workspace-manager";
import type {
  SurfaceManager,
  CreateSurfaceRequest,
  SurfaceHandle,
  SurfaceReconciliation,
} from "@contracts/ports/surface-manager";
import type {
  PiRuntimeAdapter,
  ResolvedLaunchConfig,
  RuntimeDelivery,
  RuntimeHandle,
  Unsubscribe,
} from "@contracts/ports/pi-runtime-adapter";
import type { MessageBroker } from "@contracts/ports/message-broker";
import type { AgentMessage, MessageReceipt, StoredMessage } from "@contracts/messages";
import type { WorkspaceId, SurfaceId, SessionId, MessageId } from "@contracts/ids";

class CountingWorkspaceManager implements WorkspaceManager {
  allocated: string[] = [];
  released: string[] = [];
  constructor(private readonly failAt: string | null) {}
  async allocate(input: WorkspaceRequest): Promise<WorkspaceHandle> {
    if (this.failAt === "workspace") throw new Error("workspace boom");
    const id = `ws-${this.allocated.length}`;
    this.allocated.push(id);
    return {
      workspaceId: id as WorkspaceId,
      mode: input.mode,
      path: `/w/${id}`,
      status: "ready",
      projectId: input.projectId,
      agentId: input.agentId,
    };
  }
  async update(id: WorkspaceId, _patch: WorkspacePatch): Promise<WorkspaceHandle> {
    return {
      workspaceId: id,
      mode: "shared-readonly",
      path: `/w/${id as string}`,
      status: "ready",
      projectId: "proj",
      agentId: parseAgentId("agent"),
    };
  }
  async release(id: WorkspaceId): Promise<void> {
    this.released.push(id as string);
  }
  async collectChangeSet(id: WorkspaceId): Promise<WorkspaceHandle> {
    return {
      workspaceId: id,
      mode: "shared-readonly",
      path: `/w/${id as string}`,
      status: "ready",
      projectId: "proj",
      agentId: parseAgentId("agent"),
    };
  }
  async preserveWorkspace(id: WorkspaceId): Promise<WorkspaceHandle> {
    return {
      workspaceId: id,
      mode: "shared-readonly",
      path: `/w/${id as string}`,
      status: "preserved",
      projectId: "proj",
      agentId: parseAgentId("agent"),
    };
  }
  async releaseWorkspace(id: WorkspaceId): Promise<void> {
    this.released.push(id as string);
  }
  async attach(_input: AttachRequest): Promise<WorkspaceHandle> {
    throw new Error("attach not implemented in CountingWorkspaceManager");
  }
  async list(_projectId: ProjectId): Promise<WorkspaceHandle[]> {
    return [];
  }
  async reconcileMissingPaths(_projectId: ProjectId): Promise<WorkspaceId[]> {
    return [];
  }
}

class CountingSurfaceManager implements SurfaceManager {
  created: string[] = [];
  closed: string[] = [];
  constructor(private readonly failAt: string | null) {}
  async create(input: CreateSurfaceRequest): Promise<SurfaceHandle> {
    if (this.failAt === "surface") throw new Error("surface boom");
    const id = `surf-${this.created.length}`;
    this.created.push(id);
    return { surfaceId: id as SurfaceId, title: input.title };
  }
  async close(id: SurfaceId): Promise<void> {
    this.closed.push(id as string);
  }
  async rename(_id: SurfaceId, _title: string): Promise<void> {}
  async exists(): Promise<boolean> {
    return true;
  }
  async list(): Promise<SurfaceHandle[]> {
    return [];
  }
  async reconcile(_projectId: ProjectId, expected: SurfaceId[]): Promise<SurfaceReconciliation> {
    return { present: expected, missing: [] };
  }
  async sendInput(): Promise<void> {}
  async sendKey(): Promise<void> {}
  async runCommand(): Promise<void> {}
}

class CountingPiRuntime implements PiRuntimeAdapter {
  launched: string[] = [];
  shutdowns: string[] = [];
  aborts: string[] = [];
  constructor(private readonly failAt: string | null) {}
  async launch(_input: ResolvedLaunchConfig): Promise<RuntimeHandle> {
    if (this.failAt === "runtime") throw new Error("runtime boom");
    const id = `sess-${this.launched.length}`;
    this.launched.push(id);
    return { sessionId: id as SessionId };
  }
  async deliver(_input: RuntimeDelivery): Promise<void> {}
  async shutdown(id: SessionId): Promise<void> {
    this.shutdowns.push(id as string);
  }
  async abort(id: SessionId): Promise<void> {
    this.aborts.push(id as string);
  }
  async listSessions(): Promise<SessionId[]> {
    return this.launched.map((id) => id as SessionId);
  }
  subscribe(): Unsubscribe {
    return () => undefined;
  }
}

class FailingMessageBroker implements MessageBroker {
  constructor(private readonly failAt: string | null) {}
  async send(_message: AgentMessage): Promise<MessageReceipt> {
    if (this.failAt === "initial-task") throw new Error("delivery boom");
    return { messageId: "m" as MessageId, status: "delivered" };
  }
  async acknowledge(): Promise<void> {}
  async findById(_messageId: MessageId): Promise<StoredMessage | null> {
    return null;
  }
}

class FailingRegistry extends InMemoryAgentRegistry {
  constructor(
    clock: FakeClock,
    private readonly failAt: string | null,
  ) {
    super(clock);
  }
  override async register(
    record: Parameters<InMemoryAgentRegistry["register"]>[0],
  ): ReturnType<InMemoryAgentRegistry["register"]> {
    if (this.failAt === "registration") throw new Error("registration boom");
    return super.register(record);
  }
}

function build(failAt: string | null) {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new FailingRegistry(clock, failAt);
  const { taskManager } = createTestTaskManager();
  const broker = new FailingMessageBroker(failAt);
  const messageRepository = new InMemoryMessageRepository();
  const runtime = new CountingPiRuntime(failAt);
  const surfaces = new CountingSurfaceManager(failAt);
  const workspaces = new CountingWorkspaceManager(failAt);
  const personas = new InMemoryPersonaStore();
  personas.seed({
    id: parsePersonaId("reviewer"),
    version: "1",
    name: "Reviewer",
    role: "specialist",
    description: "Reviews",
    communication: {
      canSpawn: false,
      canMessageAgents: true,
      canMessageOrchestrator: false,
      canMessageHuman: false,
    },
  });
  const spawnRequests = new InMemorySpawnRequestRepository();
  const leaseRepo = new InMemoryLeaseRepository();
  const lease = new OrchestratorLeaseService(leaseRepo, clock, ids, audit);
  const client = new Broker({
    registry,
    broker,
    messages: messageRepository,
    taskManager,
    runtime,
    surfaces,
    workspaces,
    personas,
    spawnRequests,
    projects: new InMemoryProjectRepository([]),
    artifacts: new InMemoryArtifactStore(clock),
    audit,
    clock,
    ids,
    lease,
    brokerSocketPath: "",
  });
  const projectId = parseProjectId("p");
  const orchId = orchestratorAgentId(projectId);
  const instanceId = parseInstanceId("inst-1");
  return {
    clock,
    ids,
    audit,
    registry,
    runtime,
    surfaces,
    workspaces,
    lease,
    client,
    projectId,
    orchId,
    instanceId,
  };
}

const PHASES = ["workspace", "surface", "runtime", "registration", "initial-task"] as const;

describe("Compensated spawn workflow (M1.6 #10)", () => {
  for (const failAt of PHASES) {
    it(`undoes prior steps when spawn fails at '${failAt}'`, async () => {
      const {
        lease,
        client,
        projectId,
        orchId,
        instanceId,
        runtime,
        surfaces,
        workspaces,
        registry,
      } = build(failAt);
      const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
      const auth = {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: instanceId,
        fencingToken: held.fencingToken,
      };

      await expect(
        client.requestSpawn(auth, {
          projectId,
          persona: parsePersonaId("reviewer"),
          idempotencyKey: `spawn-${failAt}`,
          initialTask: { title: "t", description: "d" },
        }),
      ).rejects.toBeInstanceOf(SpawnFailedError);

      // Whatever was created before the failing phase must be cleaned up.
      if (failAt === "workspace") {
        expect(workspaces.allocated).toHaveLength(0);
      }
      if (failAt === "surface") {
        expect(workspaces.allocated).toHaveLength(1);
        expect(workspaces.released).toHaveLength(1);
        expect(surfaces.created).toHaveLength(0);
      }
      if (failAt === "runtime") {
        expect(surfaces.closed).toHaveLength(1);
        expect(workspaces.released).toHaveLength(1);
        // No session was launched, so there is nothing to shut down.
        expect(runtime.shutdowns).toHaveLength(0);
      }
      if (failAt === "registration" || failAt === "initial-task") {
        expect(surfaces.closed).toHaveLength(1);
        expect(workspaces.released).toHaveLength(1);
        expect(runtime.shutdowns).toHaveLength(1);
      }
      // A failed spawn must not leave a registered specialist behind.
      const remaining = await registry.list({ projectId, persona: parsePersonaId("reviewer") });
      expect(remaining).toHaveLength(0);
    });
  }

  it("completes cleanly when nothing fails", async () => {
    const { lease, client, projectId, orchId, instanceId, runtime, surfaces, workspaces } =
      build(null);
    const held = await lease.acquireOrchestrator(projectId, orchId, instanceId);
    const receipt = await client.requestSpawn(
      {
        projectId,
        holderAgentId: orchId,
        holderInstanceId: instanceId,
        fencingToken: held.fencingToken,
      },
      { projectId, persona: parsePersonaId("reviewer"), idempotencyKey: "spawn-ok" },
    );
    expect(receipt.agentId).toBeDefined();
    expect(workspaces.allocated).toHaveLength(1);
    expect(surfaces.created).toHaveLength(1);
    expect(runtime.launched).toHaveLength(1);
  });
});
