import { describe, it, expect } from "vitest";

import type { AgentRegistry } from "@contracts/ports/agent-registry";
import type { TaskRepository } from "@contracts/ports/task-repository";
import type { MessageRepository } from "@contracts/ports/message-repository";
import type { LeaseRepository } from "@contracts/ports/lease-repository";
import type { ProjectRepository } from "@contracts/ports/project-repository";
import type { AgentRecord } from "@contracts/agents";
import type { TaskRecord } from "@contracts/tasks";
import type { StoredMessage } from "@contracts/messages";
import type { AgentId } from "@contracts/ids";
import type { OrchestratorLease } from "@contracts/leases";
import {
  parseAgentId,
  parseConnectionId,
  parseInstanceId,
  parseLeaseId,
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseTaskId,
} from "@contracts/ids";
import {
  AgentAlreadyRegisteredError,
  AgentNotFoundError,
  InvalidStateTransitionError,
} from "@contracts/errors";

export function sampleAgent(agentId = "proj:a:1"): AgentRecord {
  return {
    agentId: parseAgentId(agentId),
    projectId: parseProjectId("proj"),
    persona: parsePersonaId("reviewer"),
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
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

export function sampleTask(taskId = "t1"): TaskRecord {
  return {
    taskId: parseTaskId(taskId),
    projectId: parseProjectId("proj"),
    title: "T",
    status: "created",
    assignedAgentId: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

export function sampleStored(messageId = "m1", senderAgentId?: AgentId): StoredMessage {
  return {
    message: {
      schemaVersion: 1,
      messageId: parseMessageId(messageId),
      idempotencyKey: `idem-${messageId}`,
      correlationId: "c1",
      projectId: parseProjectId("proj"),
      from: parseAgentId("proj:o"),
      to: parseAgentId("proj:s"),
      type: "instruction",
      requestedDelivery: "nextTurn",
      urgency: "normal",
      expectsReply: false,
      body: { text: "hi" },
      createdAt: "2024-01-01T00:00:00.000Z",
      ...(senderAgentId ? { senderAgentId } : {}),
    },
    status: "delivered",
    deliveredAt: "2024-01-01T00:00:00.000Z",
    acknowledgedAt: null,
  };
}

export function sampleLease(leaseId = "lease-1"): OrchestratorLease {
  return {
    leaseId: parseLeaseId(leaseId),
    projectId: parseProjectId("proj"),
    kind: "orchestrator",
    agentId: parseAgentId("proj:o"),
    instanceId: parseInstanceId("inst-1"),
    fencingToken: 1,
    expiresAt: "2030-01-01T00:00:00.000Z",
  };
}

export function describeAgentRegistryContract(create: () => AgentRegistry): void {
  describe("AgentRegistry contract", () => {
    it("registers and retrieves an agent", async () => {
      const registry = create();
      const agent = sampleAgent();
      await registry.register(agent);
      const found = await registry.get(agent.agentId);
      expect(found?.agentId).toBe(agent.agentId);
      expect(found?.status).toBe("allocated");
    });

    it("rejects duplicate registration", async () => {
      const registry = create();
      const agent = sampleAgent();
      await registry.register(agent);
      await expect(registry.register(agent)).rejects.toBeInstanceOf(AgentAlreadyRegisteredError);
    });

    it("updates status along a legal transition", async () => {
      const registry = create();
      const agent = sampleAgent();
      await registry.register(agent);
      await registry.updateStatus(agent.agentId, "starting");
      expect((await registry.get(agent.agentId))?.status).toBe("starting");
    });

    it("rejects an illegal status transition", async () => {
      const registry = create();
      const agent = sampleAgent();
      await registry.register(agent);
      await expect(registry.updateStatus(agent.agentId, "idle")).rejects.toBeInstanceOf(
        InvalidStateTransitionError,
      );
    });

    it("throws when updating an unknown agent", async () => {
      const registry = create();
      await expect(registry.updateStatus(parseAgentId("missing"), "idle")).rejects.toBeInstanceOf(
        AgentNotFoundError,
      );
    });

    it("lists agents filtered by project", async () => {
      const registry = create();
      await registry.register(sampleAgent("proj:a:1"));
      await registry.register(sampleAgent("proj:a:2"));
      const all = await registry.list({ projectId: parseProjectId("proj") });
      expect(all).toHaveLength(2);
    });

    it("records a heartbeat", async () => {
      const registry = create();
      const agent = sampleAgent();
      await registry.register(agent);
      await registry.heartbeat(agent.agentId, parseConnectionId("conn-1"));
      const found = await registry.get(agent.agentId);
      expect(found?.lastHeartbeatAt).toBeDefined();
      expect(found?.connectionId).toBe(parseConnectionId("conn-1"));
    });

    it("removes an agent", async () => {
      const registry = create();
      const agent = sampleAgent();
      await registry.register(agent);
      await registry.remove(agent.agentId);
      expect(await registry.get(agent.agentId)).toBeNull();
    });

    it("marks a run aborted/lost via updateRunStatus and preserves it on read (M5-2)", async () => {
      const registry = create();
      const agent = sampleAgent();
      await registry.register(agent);
      await registry.updateRunStatus(agent.agentId, "aborted");
      const found = await registry.get(agent.agentId);
      expect(found?.runStatus).toBe("aborted");
      // A later run outcome can overwrite (e.g. lost after abort reconciliation).
      await registry.updateRunStatus(agent.agentId, "lost");
      expect((await registry.get(agent.agentId))?.runStatus).toBe("lost");
    });

    it("throws when marking a run status for an unknown agent", async () => {
      const registry = create();
      await expect(registry.updateRunStatus(parseAgentId("missing"), "aborted")).rejects.toBeInstanceOf(
        AgentNotFoundError,
      );
    });
  });
}

export function describeTaskRepositoryContract(create: () => TaskRepository): void {
  describe("TaskRepository contract", () => {
    it("saves and retrieves a task", async () => {
      const repo = create();
      const task = sampleTask();
      await repo.save(task);
      expect((await repo.get(task.taskId))?.title).toBe("T");
    });

    it("returns null for a missing task", async () => {
      const repo = create();
      expect(await repo.get(parseTaskId("missing"))).toBeNull();
    });

    it("lists tasks by project", async () => {
      const repo = create();
      await repo.save(sampleTask("t1"));
      await repo.save(sampleTask("t2"));
      expect(await repo.list(parseProjectId("proj"))).toHaveLength(2);
    });
  });
}

export function describeMessageRepositoryContract(create: () => MessageRepository): void {
  describe("MessageRepository contract", () => {
    it("saves and finds a message by id", async () => {
      const repo = create();
      const stored = sampleStored();
      await repo.save(stored);
      expect((await repo.findById(stored.message.messageId))?.message.body.text).toBe("hi");
    });

    it("finds messages by recipient", async () => {
      const repo = create();
      await repo.save(sampleStored("m1"));
      await repo.save(sampleStored("m2"));
      expect(await repo.findByRecipient(parseAgentId("proj:s"))).toHaveLength(2);
    });

    it("tracks duplicate idempotency keys", async () => {
      const repo = create();
      expect(await repo.isDuplicateKey("k1")).toBe(false);
      await repo.recordKey("k1");
      expect(await repo.isDuplicateKey("k1")).toBe(true);
    });

    it("round-trips the asking specialist senderAgentId", async () => {
      const repo = create();
      const stored = sampleStored("m-routing", parseAgentId("proj:o"));
      await repo.save(stored);
      const found = await repo.findById(stored.message.messageId);
      expect(found?.message.senderAgentId).toBeDefined();
      expect(found?.message.senderAgentId).toBe(parseAgentId("proj:o"));
    });

    it("marks a message acknowledged", async () => {
      const repo = create();
      const stored = sampleStored();
      await repo.save(stored);
      await repo.markAcknowledged(stored.message.messageId, "2024-01-01T00:00:01.000Z");
      const found = await repo.findById(stored.message.messageId);
      expect(found?.status).toBe("acknowledged");
      expect(found?.acknowledgedAt).toBe("2024-01-01T00:00:01.000Z");
    });

    it("finds unacknowledged messages for a recipient", async () => {
      const repo = create();
      await repo.save(sampleStored("m1"));
      await repo.save(sampleStored("m2"));
      const acked = sampleStored("m3");
      await repo.save(acked);
      await repo.markAcknowledged(acked.message.messageId, "2024-01-01T00:00:01.000Z");

      const unacked = await repo.findUnacknowledged(parseAgentId("proj:s"));
      expect(unacked.map((s) => s.message.messageId)).toEqual([
        parseMessageId("m1"),
        parseMessageId("m2"),
      ]);
    });
  });
}

export function describeProjectRepositoryContract(create: () => ProjectRepository): void {
  describe("ProjectRepository contract", () => {
    it("registers and retrieves a project config by id", async () => {
      const repo = create();
      await repo.register({
        projectId: parseProjectId("proj"),
        repoRoot: "/repo/root",
        baseBranch: "develop",
      });
      const found = await repo.get(parseProjectId("proj"));
      expect(found?.repoRoot).toBe("/repo/root");
      expect(found?.baseBranch).toBe("develop");
    });

    it("applies the default base branch when unspecified", async () => {
      const repo = create();
      await repo.register({ projectId: parseProjectId("proj"), repoRoot: "/repo/root" });
      const found = await repo.get(parseProjectId("proj"));
      expect(found?.baseBranch).toBe("main");
    });

    it("returns null for an unknown project", async () => {
      const repo = create();
      expect(await repo.get(parseProjectId("missing"))).toBeNull();
    });

    describe("artifactRoot (M4-0)", () => {
      it("resolves <repoRoot>/.multi-agent/project-<id>/artifacts/ for a project", async () => {
        const repo = create();
        await repo.register({
          projectId: parseProjectId("proj"),
          repoRoot: "/repo/root",
          baseBranch: "develop",
        });
        const root = await repo.artifactRoot(parseProjectId("proj"));
        expect(root).toBe("/repo/root/.multi-agent/project-proj/artifacts");
      });

      it("is deterministic and idempotent for the same projectId", async () => {
        const repo = create();
        await repo.register({ projectId: parseProjectId("proj"), repoRoot: "/repo/root" });
        const a = await repo.artifactRoot(parseProjectId("proj"));
        const b = await repo.artifactRoot(parseProjectId("proj"));
        expect(a).toBe(b);
      });

      it("returns null for an unknown project", async () => {
        const repo = create();
        expect(await repo.artifactRoot(parseProjectId("missing"))).toBeNull();
      });
    });
  });
}

export function describeLeaseRepositoryContract(create: () => LeaseRepository): void {
  describe("LeaseRepository contract", () => {
    it("saves and finds a lease by id", async () => {
      const repo = create();
      const lease = sampleLease();
      await repo.save(lease);
      expect((await repo.findById(lease.leaseId))?.fencingToken).toBe(1);
    });

    it("finds the active lease by project and kind", async () => {
      const repo = create();
      await repo.save(sampleLease());
      const found = await repo.findActiveByProjectAndKind(parseProjectId("proj"), "orchestrator");
      expect(found?.projectId).toBe(parseProjectId("proj"));
      expect(found?.kind).toBe("orchestrator");
    });

    it("keeps orchestrator and stage_router slots independent", async () => {
      const repo = create();
      await repo.save(sampleLease("lease-orch"));
      await repo.save({
        ...sampleLease("lease-sr"),
        kind: "stage_router",
        agentId: parseAgentId("proj:stage-router"),
      });
      const orch = await repo.findActiveByProjectAndKind(parseProjectId("proj"), "orchestrator");
      const sr = await repo.findActiveByProjectAndKind(parseProjectId("proj"), "stage_router");
      expect(orch?.leaseId).toBe(parseLeaseId("lease-orch"));
      expect(sr?.leaseId).toBe(parseLeaseId("lease-sr"));
    });

    it("removes a lease", async () => {
      const repo = create();
      const lease = sampleLease();
      await repo.save(lease);
      await repo.remove(lease.leaseId);
      expect(await repo.findById(lease.leaseId)).toBeNull();
    });
  });
}
