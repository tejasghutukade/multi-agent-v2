import { describe, it, expect } from "vitest";

import type { MessageBroker } from "@contracts/ports/message-broker";
import type { AgentRegistry } from "@contracts/ports/agent-registry";
import type { PersonaStore } from "@contracts/ports/persona-store";
import type { WorkspaceManager } from "@contracts/ports/workspace-manager";
import type { GitBackend } from "@contracts/ports/git-backend";
import type { SurfaceManager } from "@contracts/ports/surface-manager";
import type { PiRuntimeAdapter } from "@contracts/ports/pi-runtime-adapter";
import type { AgentRecord } from "@contracts/agents";
import type { AgentMessage } from "@contracts/messages";
import type { WorkspaceMode } from "@contracts/ports/workspace-manager";
import { projectWorktreeRoot } from "../application/workspace-paths";
import {
  parseAgentId,
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseTaskId,
  parseWorkspaceId,
} from "@contracts/ids";

function recipientRecord(agentId: string): AgentRecord {
  return {
    agentId: parseAgentId(agentId),
    projectId: parseProjectId("proj"),
    persona: parsePersonaId("reviewer"),
    role: "specialist",
    status: "idle",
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

function buildMessage(toId: string, messageId = "m1"): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(messageId),
    idempotencyKey: `idem-${messageId}`,
    correlationId: "c1",
    projectId: parseProjectId("proj"),
    from: parseAgentId("proj:o"),
    to: parseAgentId(toId),
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text: "hi" },
    createdAt: "2024-01-01T00:00:00.000Z",
  };
}

export interface BrokerFixture {
  broker: MessageBroker;
  registry: AgentRegistry;
}

export function describeMessageBrokerContract(create: () => BrokerFixture): void {
  describe("MessageBroker contract", () => {
    it("delivers a message to a registered recipient", async () => {
      const { broker, registry } = create();
      await registry.register(recipientRecord("proj:s"));
      const receipt = await broker.send(buildMessage("proj:s"));
      expect(receipt.status).toBe("delivered");
      expect(receipt.recipientStatus).toBe("idle");
      expect(receipt.normalizedDelivery).toBe("nextTurn");
    });

    it("rejects delivery to an unknown recipient", async () => {
      const { broker } = create();
      const receipt = await broker.send(buildMessage("proj:ghost"));
      expect(receipt.status).toBe("rejected");
      expect(receipt.reason).toBe("unknown recipient");
    });

    it("detects duplicate idempotency keys", async () => {
      const { broker, registry } = create();
      await registry.register(recipientRecord("proj:s"));
      const first = await broker.send(buildMessage("proj:s", "m1"));
      const second = await broker.send(buildMessage("proj:s", "m1"));
      expect(first.status).toBe("delivered");
      expect(second.status).toBe("duplicate");
    });

    it("acknowledges a delivered message idempotently", async () => {
      const { broker, registry } = create();
      await registry.register(recipientRecord("proj:s"));
      const receipt = await broker.send(buildMessage("proj:s", "m1"));
      await broker.acknowledge(receipt.messageId);
      await broker.acknowledge(receipt.messageId);
    });
  });
}

export function describePersonaStoreContract(create: () => PersonaStore): void {
  describe("PersonaStore contract", () => {
    it("gets a seeded persona", async () => {
      const store = create();
      const found = await store.get(parsePersonaId("reviewer"));
      expect(found?.id).toBe(parsePersonaId("reviewer"));
    });

    it("lists personas", async () => {
      const store = create();
      expect((await store.list()).length).toBeGreaterThan(0);
    });

    it("returns null for an unknown persona", async () => {
      const store = create();
      expect(await store.get(parsePersonaId("ghost"))).toBeNull();
    });
  });
}

export { describeArtifactStoreContract } from "./artifact-store-contracts";

export function describeWorkspaceManagerContract(create: () => WorkspaceManager): void {
  describe("WorkspaceManager contract", () => {
    const request = {
      projectId: parseProjectId("proj"),
      agentId: parseAgentId("proj:s"),
      taskId: parseTaskId("t1"),
      mode: "shared-writer" as const,
    };

    it("allocates and releases a workspace", async () => {
      const manager = create();
      const handle = await manager.allocate(request);
      expect(handle.workspaceId).toBeDefined();
      expect(handle.status).toBe("ready");
      await manager.release(handle.workspaceId);
    });

    it("round-trips base commit, head commit, status, and change-set", async () => {
      const manager = create();
      const handle = await manager.allocate(request);
      const changeSet = {
        baseCommit: "base123",
        headCommit: "head456",
        added: ["a.txt"],
        modified: ["m.txt"],
        deleted: ["d.txt"],
      };
      const updated = await manager.update(handle.workspaceId, {
        baseCommit: "base123",
        headCommit: "head456",
        status: "preserved",
        changeSet,
      });
      expect(updated.baseCommit).toBe("base123");
      expect(updated.headCommit).toBe("head456");
      expect(updated.status).toBe("preserved");
      expect(updated.changeSet).toEqual(changeSet);
      await manager.release(handle.workspaceId);
    });

    it("transitions status to released", async () => {
      const manager = create();
      const handle = await manager.allocate(request);
      const updated = await manager.update(handle.workspaceId, { status: "released" });
      expect(updated.status).toBe("released");
      await manager.release(handle.workspaceId);
    });

    // WB-0045 (M6R-8): attach to an existing preserved workspace.
    it("attaches to a preserved workspace (no new allocation) and reuses its mode", async () => {
      const manager = create();
      const handle = await manager.allocate(request);
      const preserved = await manager.preserveWorkspace(handle.workspaceId);
      expect(preserved.status).toBe("preserved");
      const before = await manager.list(request.projectId);
      const reused = await manager.attach({
        workspaceId: handle.workspaceId,
        agentId: parseAgentId("proj:attacher"),
        taskId: parseTaskId("t2"),
      });
      expect(reused.workspaceId).toBe(handle.workspaceId);
      expect(reused.mode).toBe(request.mode);
      expect(reused.path).toBe(handle.path);
      expect(reused.status).toBe("ready");
      // No new workspace was allocated; the only entry is the reused one.
      const after = await manager.list(request.projectId);
      expect(after.length).toBe(before.length);
      await manager.release(handle.workspaceId);
    });

    it("attaches a read-only (shared-readonly) preserved workspace", async () => {
      const manager = create();
      const ro = await manager.allocate({
        projectId: parseProjectId("proj"),
        agentId: parseAgentId("proj:s"),
        taskId: parseTaskId("t1"),
        mode: "shared-readonly" as WorkspaceMode,
      });
      await manager.preserveWorkspace(ro.workspaceId);
      const reused = await manager.attach({
        workspaceId: ro.workspaceId,
        agentId: parseAgentId("proj:reader"),
        taskId: parseTaskId("t2"),
      });
      expect(reused.mode).toBe("shared-readonly");
      expect(reused.path).toBe(ro.path);
      await manager.release(ro.workspaceId);
    });

    it("rejects attach to a non-preserved workspace", async () => {
      const manager = create();
      const handle = await manager.allocate(request);
      await expect(
        manager.attach({
          workspaceId: handle.workspaceId,
          agentId: parseAgentId("proj:attacher"),
          taskId: parseTaskId("t2"),
        }),
      ).rejects.toThrow(/preserved/);
      await manager.release(handle.workspaceId);
    });

    it("rejects attach to an unknown workspace", async () => {
      const manager = create();
      await expect(
        manager.attach({
          workspaceId: parseWorkspaceId("ws-unknown"),
          agentId: parseAgentId("proj:attacher"),
          taskId: parseTaskId("t2"),
        }),
      ).rejects.toThrow();
    });
  });
}

export interface GitAllocationProject {
  repoRoot: string;
  baseRef: string;
}

export function describeWorkspaceGitAllocation(
  create: () => WorkspaceManager,
  git: GitBackend,
  project: GitAllocationProject,
): void {
  describe("WorkspaceManager git allocation", () => {
    it("allocates a git-worktree and records the base commit", async () => {
      const manager = create();
      const handle = await manager.allocate({
        projectId: "p",
        agentId: parseAgentId("p:s"),
        taskId: parseTaskId("t1"),
        mode: "git-worktree",
        repoRoot: project.repoRoot,
        baseRef: project.baseRef,
      });
      expect(handle.baseCommit).toBeDefined();
      expect(handle.path).toContain(projectWorktreeRoot(project.repoRoot));
      expect(await git.head(handle.path)).toBe(handle.baseCommit);
      await manager.release(handle.workspaceId);
    });

    it("shared-readonly resolves the repo checkout without a writable worktree", async () => {
      const manager = create();
      const handle = await manager.allocate({
        projectId: "p",
        agentId: parseAgentId("p:s"),
        taskId: parseTaskId("t1"),
        mode: "shared-readonly",
        repoRoot: project.repoRoot,
      });
      expect(handle.path).toBe(project.repoRoot);
      await manager.release(handle.workspaceId);
    });
  });
}

export function describeWorkspaceChangeSet(
  create: () => WorkspaceManager,
  project: GitAllocationProject,
  mutate: (worktreePath: string) => void | Promise<void>,
  worktreeExists: (worktreePath: string) => boolean | Promise<boolean>,
): void {
  describe("WorkspaceManager change-set collection + preserve/release", () => {
    async function allocateGitWorktree(manager: WorkspaceManager) {
      const handle = await manager.allocate({
        projectId: "p",
        agentId: parseAgentId("p:s"),
        taskId: parseTaskId("t1"),
        mode: "git-worktree",
        repoRoot: project.repoRoot,
        baseRef: project.baseRef,
      });
      expect(handle.path).toContain(projectWorktreeRoot(project.repoRoot));
      return handle;
    }

    it("collects the change-set between base commit and head and stores it", async () => {
      // Real-git backends spawn several `git` subprocesses (worktree add, add,
      // commit, rev-parse, diff). Under full-suite parallelism many test files
      // create real worktrees concurrently, so on a saturated machine the
      // cumulative git spawn latency can exceed vitest's 5s default. The work
      // is genuinely slower than the in-memory fast-path, not a hang, so give
      // this one test a realistic budget (root-cause: test-env contention, not
      // a code bug). GitCliBackend.runGit still bounds each call at 30s.
      const manager = create();
      const handle = await allocateGitWorktree(manager);
      await mutate(handle.path);
      const collected = await manager.collectChangeSet(handle.workspaceId);
      expect(collected.changeSet).toBeDefined();
      expect(collected.changeSet?.baseCommit).toBe(handle.baseCommit);
      expect(collected.changeSet?.added).toContain("added.txt");
      expect(collected.headCommit).toBe(collected.changeSet?.headCommit);
      await manager.releaseWorkspace(handle.workspaceId);
    }, 20_000);

    it("preserves a workspace (keeps the worktree, marks preserved)", async () => {
      const manager = create();
      const handle = await allocateGitWorktree(manager);
      const preserved = await manager.preserveWorkspace(handle.workspaceId);
      expect(preserved.status).toBe("preserved");
      expect(await worktreeExists(handle.path)).toBe(true);
      await manager.releaseWorkspace(handle.workspaceId);
    });

    it("releases a workspace (removes the worktree + record)", async () => {
      const manager = create();
      const handle = await allocateGitWorktree(manager);
      await manager.releaseWorkspace(handle.workspaceId);
      expect(await worktreeExists(handle.path)).toBe(false);
      await expect(manager.collectChangeSet(handle.workspaceId)).rejects.toThrow();
    });
  });
}

export function describeSurfaceManagerContract(create: () => SurfaceManager): void {
  describe("SurfaceManager contract", () => {
    it("creates, checks existence, lists, and closes a surface", async () => {
      const manager = create();
      const handle = await manager.create({
        projectId: parseProjectId("proj"),
        title: "Reviewer",
      });
      expect(await manager.exists(handle.surfaceId)).toBe(true);
      expect((await manager.list(parseProjectId("proj"))).length).toBeGreaterThan(0);
      await manager.close(handle.surfaceId);
      expect(await manager.exists(handle.surfaceId)).toBe(false);
    });
  });
}

export function describePiRuntimeAdapterContract(create: () => PiRuntimeAdapter): void {
  describe("PiRuntimeAdapter contract", () => {
    it("launches a session and delivers to it", async () => {
      const runtime = create();
      const handle = await runtime.launch({
        agentId: parseAgentId("proj:s"),
        personaId: parsePersonaId("reviewer"),
        projectId: parseProjectId("proj"),
      });
      await expect(
        runtime.deliver({
          sessionId: handle.sessionId,
          messageId: "m1",
          text: "hi",
          requestedMode: "nextTurn",
        }),
      ).resolves.toBeUndefined();
    });

    it("shuts down a session so delivery fails", async () => {
      const runtime = create();
      const handle = await runtime.launch({
        agentId: parseAgentId("proj:s"),
        personaId: parsePersonaId("reviewer"),
        projectId: parseProjectId("proj"),
      });
      await runtime.shutdown(handle.sessionId);
      await expect(
        runtime.deliver({
          sessionId: handle.sessionId,
          messageId: "m1",
          text: "hi",
          requestedMode: "nextTurn",
        }),
      ).rejects.toThrow();
    });

    it("returns an unsubscribe function from subscribe", async () => {
      const runtime = create();
      const unsubscribe = runtime.subscribe(() => {});
      expect(typeof unsubscribe).toBe("function");
      unsubscribe();
    });
  });
}
