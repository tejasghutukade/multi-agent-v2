import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import {
  parseConnectionId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  orchestratorAgentId,
} from "@contracts/ids";
import type {
  BrokerClient,
  MessagePrincipal,
  PublishRunResultRequest,
} from "@contracts/ports/broker-client";
import type { AgentId } from "@contracts/ids";
import { parseArtifactId, parseRunId, parseTaskId } from "@contracts/ids";
import type { ProjectRepository } from "@contracts/ports/project-repository";
import type { PersonaDefinition } from "@contracts/persona";

import { InMemoryAgentRegistry } from "../infrastructure/in-memory/in-memory-agent-registry";
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { createTestTaskManager } from "../test-support/test-task-manager";
import { InMemoryMessageRepository } from "../infrastructure/in-memory/in-memory-message-repository";
import { InMemoryLeaseRepository } from "../infrastructure/in-memory/in-memory-lease-repository";
import { InMemoryPersonaStore } from "../infrastructure/in-memory/in-memory-persona-store";
import { FakeSurfaceManager } from "../infrastructure/in-memory/fake-surface-manager";
import { FakePiRuntimeAdapter } from "../infrastructure/in-memory/fake-pi-runtime-adapter";
import { InMemoryMessageBroker } from "../infrastructure/in-memory/in-memory-message-broker";
import { FakeClock } from "../infrastructure/in-memory/fake-clock";
import { DeterministicIdGenerator } from "../infrastructure/in-memory/deterministic-id-generator";
import { RecordingAuditLogger } from "../infrastructure/in-memory/recording-audit-logger";
import { InMemoryProjectRepository } from "../infrastructure/in-memory/in-memory-project-repository";
import { InMemoryWorkspaceManager } from "../infrastructure/in-memory/in-memory-workspace-manager";
import { FakeGitBackend } from "../test-support/fake-git-backend";
import { OrchestratorLeaseService } from "./orchestrator-lease-service";
import { InMemorySpawnRequestRepository } from "../infrastructure/in-memory/in-memory-spawn-request-repository";
import { InMemoryRunResultRepository } from "../infrastructure/in-memory/in-memory-run-result-repository";
import { Broker } from "./broker";

export const writerPersona: PersonaDefinition = {
  id: parsePersonaId("writer-p"),
  version: "1",
  name: "writer",
  role: "specialist",
  description: "writer",
  writer: true,
  workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
};

export interface Built {
  client: BrokerClient;
  runResults: InMemoryRunResultRepository;
  artifacts: InMemoryArtifactStore;
  registry: InMemoryAgentRegistry;
  taskManager: ReturnType<typeof createTestTaskManager>["taskManager"];
  audit: RecordingAuditLogger;
  projectId: ReturnType<typeof parseProjectId>;
  orchId: AgentId;
  instanceId: ReturnType<typeof parseInstanceId>;
  lease: OrchestratorLeaseService;
  auth: (token: number) => {
    projectId: ReturnType<typeof parseProjectId>;
    holderAgentId: AgentId;
    holderInstanceId: ReturnType<typeof parseInstanceId>;
    fencingToken: number;
  };
}

export function build(): Built {
  const clock = new FakeClock();
  const ids = new DeterministicIdGenerator();
  const audit = new RecordingAuditLogger();
  const registry = new InMemoryAgentRegistry(clock);
  const { taskManager } = createTestTaskManager();
  const messages = new InMemoryMessageRepository();
  const broker = new InMemoryMessageBroker(messages, registry, clock, ids, audit);
  const runtime = new FakePiRuntimeAdapter(ids);
  const surfaces = new FakeSurfaceManager(ids);
  const git = new FakeGitBackend();
  const workspaces = new InMemoryWorkspaceManager(ids, git, mkdtempSync(join(tmpdir(), "wt-rrp-")));
  const personas = new InMemoryPersonaStore();
  personas.seed(writerPersona);
  const spawnRequests = new InMemorySpawnRequestRepository();
  const lease = new OrchestratorLeaseService(new InMemoryLeaseRepository(), clock, ids, audit);
  const artifacts = new InMemoryArtifactStore(clock);
  const projects: ProjectRepository = new InMemoryProjectRepository([
    { projectId: parseProjectId("p"), repoRoot: "/repo/wb0041", baseBranch: "main" },
  ]);
  const runResults = new InMemoryRunResultRepository();
  const client = new Broker({
    registry,
    broker,
    messages,
    taskManager,
    runtime,
    surfaces,
    workspaces,
    personas,
    spawnRequests,
    projects,
    artifacts,
    runResults,
    audit,
    clock,
    ids,
    lease,
    brokerSocketPath: "",
    gracefulReleaseTimeoutMs: 4000,
  });
  const projectId = parseProjectId("p");
  const orchId = orchestratorAgentId(projectId);
  const instanceId = parseInstanceId("inst-1");
  return {
    client,
    runResults,
    artifacts,
    registry,
    taskManager,
    audit,
    projectId,
    orchId,
    instanceId,
    lease,
    auth: (token: number) => ({
      projectId,
      holderAgentId: orchId,
      holderInstanceId: instanceId,
      fencingToken: token,
    }),
  };
}

/** Register a working agent already bound to a task/run with one on-disk deliverable. */
export async function registerWorkingAgent(
  b: Built,
  agentId: AgentId,
  taskId: ReturnType<typeof parseTaskId>,
  runId: ReturnType<typeof parseRunId>,
  artifactId: ReturnType<typeof parseArtifactId>,
): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "art-rrp-"));
  const filePath = join(tmp, "result.txt");
  writeFileSync(filePath, "done");
  await b.artifacts.create({
    artifactId,
    projectId: b.projectId,
    taskId,
    producerAgentId: String(agentId),
    type: "file",
  });
  await b.artifacts.recordArtifact({ artifactId, path: filePath, size: 4, hash: "h", runId });
  await b.client.register({
    projectId: b.projectId,
    agentId,
    persona: parsePersonaId("writer-p"),
    role: "specialist",
    status: "working",
    activeTaskId: taskId,
    activeRunId: runId,
  });
}

export function agentPrincipal(
  agentId: AgentId,
  projectId: ReturnType<typeof parseProjectId>,
): MessagePrincipal {
  return { kind: "agent", agentId, projectId, connectionId: parseConnectionId("conn-pub") };
}

export function publishReq(
  principal: MessagePrincipal,
  over: Partial<PublishRunResultRequest> = {},
): PublishRunResultRequest {
  return {
    principal,
    outcome: "completed",
    summary: "agent produced a result",
    artifactIds: [],
    warnings: [],
    nextActions: [],
    ...over,
  };
}
