import { afterEach, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  orchestratorAgentId,
  parseAgentId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseSessionId,
  type AgentId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type { JsonRpcRequest } from "@broker/broker-transport-unix";
import {
  createBrokerCompositionRoot,
  createBrokerServer,
} from "@broker-core/composition/composition-root";
import { withLiveTerminalBackend } from "../test-support/live-terminal-backend";
import { SocketBrokerClient } from "@broker-core/application/broker-client";

/**
 * M3-7 e2e acceptance (blueprint §25 Workspace isolation): proves the M3
 * workspace-isolation criteria end-to-end against a REAL git repo + a REAL
 * child process. Two writers off the same base branch get distinct, non-shared
 * writable worktrees with recorded base commits; change-sets reflect agent
 * edits; preserve keeps the worktree while release removes it; exceeding the
 * writer concurrency cap is rejected. The deterministic fake-git mirror lives
 * in m3-workspace-isolation-fastpath.test.ts.
 */

const PROJECT_ID = parseProjectId("m3e");
const ORCHESTRATOR_ID = orchestratorAgentId(PROJECT_ID);
const INSTANCE_ID = parseInstanceId("m3e-instance");
const BASE_BRANCH = "main";

const writerPersona: PersonaDefinition = {
  id: parsePersonaId("writer"),
  version: "1",
  name: "Writer",
  role: "specialist",
  description: "Writes code in an isolated worktree",
  writer: true,
  workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
};

function gitCommit(cwd: string, message: string): void {
  execSync(
    `git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m '${message}'`,
    {
      cwd,
    },
  );
}

const RUN_LIVE_CMUX_TESTS = !!process.env.RUN_LIVE_CMUX_TESTS; // opt-in: these spawn many real cmux panes
(RUN_LIVE_CMUX_TESTS ? describe : describe.skip)("M3 — workspace isolation e2e (real child process + real git repo)", () => {
  let cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanup.reverse()) {
      try {
        await fn();
      } catch {
        // best-effort teardown
      }
    }
    cleanup = [];
  });

  async function setup(opts: { maxWriterWorktrees?: number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "m3e2e-"));
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir);
    execSync(`git init -q && git checkout -q -b ${BASE_BRANCH}`, { cwd: repoDir });
    writeFileSync(join(repoDir, "seed.txt"), "seed");
    gitCommit(repoDir, "seed");
    const baseCommit = execSync("git rev-parse HEAD", { cwd: repoDir }).toString().trim();

    const socketPath = join(dir, "broker.sock");
    const dbPath = join(dir, "broker.db");
    const workspaceBaseDir = join(dir, "worktrees");
    mkdirSync(workspaceBaseDir);

    const root = createBrokerCompositionRoot(withLiveTerminalBackend({
      dbPath,
      live: true,
      socketPath,
      personaSeed: [writerPersona],
      projectSeed: [{ projectId: PROJECT_ID, repoRoot: repoDir, baseBranch: BASE_BRANCH }],
      workspaceBaseDir,
      allowWriterAgents: true,
      heartbeatTimeoutMs: 3000,
      ...(opts.maxWriterWorktrees !== undefined
        ? { maxWriterWorktrees: opts.maxWriterWorktrees }
        : {}),
    }));
    const server = createBrokerServer(root.brokerClient, socketPath, root);
    await server.start();
    cleanup.push(() => server.stop());
    cleanup.push(() => root.heartbeatMonitor.stop());

    const orch = new SocketBrokerClient(socketPath);
    await orch.connect();
    cleanup.push(() => orch.close());

    const lease = await root.leaseService.acquireOrchestrator(
      PROJECT_ID,
      ORCHESTRATOR_ID,
      INSTANCE_ID,
    );
    const auth = {
      projectId: PROJECT_ID,
      holderAgentId: ORCHESTRATOR_ID,
      holderInstanceId: INSTANCE_ID,
      fencingToken: lease.fencingToken,
    };
    await orch.authenticate(auth);
    orch.onNotification((_req: JsonRpcRequest) => undefined);

    const spawned: AgentId[] = [];
    const track = (agentId: AgentId) => {
      spawned.push(agentId);
      cleanup.push(() =>
        root.runtime.shutdown(parseSessionId(`conn-${agentId}`)).catch(() => undefined),
      );
    };

    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return { root, orch, auth, baseCommit, repoDir, workspaceBaseDir, track };
  }

  it("gives two writers off the same base distinct, non-shared writable worktrees with recorded base commits (AC-1)", async () => {
    const { root, orch, auth, baseCommit, track } = await setup();

    const a = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("writer"),
      idempotencyKey: "sp-a",
    });
    const c = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("writer"),
      idempotencyKey: "sp-b",
    });
    track(parseAgentId(a.agentId));
    track(parseAgentId(c.agentId));

    const ha = await root.workspaceManager.collectChangeSet(a.workspaceId);
    const hc = await root.workspaceManager.collectChangeSet(c.workspaceId);
    expect(ha.workspaceId).not.toBe(hc.workspaceId);
    expect(ha.path).not.toBe(hc.path);
    expect(ha.agentId).not.toBe(hc.agentId);
    expect(existsSync(ha.path)).toBe(true);
    expect(existsSync(hc.path)).toBe(true);
    expect(ha.baseCommit).toBe(baseCommit);
    expect(hc.baseCommit).toBe(baseCommit);
  }, 60000);

  it("collects the change-set between base commit and head after an agent edit (AC-2)", async () => {
    const { root, orch, auth, baseCommit, track } = await setup();

    const a = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("writer"),
      idempotencyKey: "sp-cs",
    });
    track(parseAgentId(a.agentId));
    const h = await root.workspaceManager.collectChangeSet(a.workspaceId);

    // Simulate the agent editing its isolated worktree.
    writeFileSync(join(h.path, "edited.txt"), "hello");
    gitCommit(h.path, "agent edit");

    const collected = await root.workspaceManager.collectChangeSet(a.workspaceId);
    expect(collected.baseCommit).toBe(baseCommit);
    expect(collected.changeSet?.added).toContain("edited.txt");
  }, 60000);

  it("preserves the worktree by default on release and removes it when preserveWorkspace is false (AC-3)", async () => {
    const { root, orch, auth, track } = await setup();

    const a = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("writer"),
      idempotencyKey: "sp-preserve",
    });
    track(parseAgentId(a.agentId));
    const ha = await root.workspaceManager.collectChangeSet(a.workspaceId);
    await orch.requestRelease(auth, { projectId: PROJECT_ID, agentId: a.agentId });
    expect(existsSync(ha.path)).toBe(true);

    const c = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("writer"),
      idempotencyKey: "sp-release",
    });
    track(parseAgentId(c.agentId));
    const hc = await root.workspaceManager.collectChangeSet(c.workspaceId);
    await orch.requestRelease(auth, {
      projectId: PROJECT_ID,
      agentId: c.agentId,
      preserveWorkspace: false,
    });
    expect(existsSync(hc.path)).toBe(false);
  }, 60000);

  it("rejects allocation beyond the writer concurrency cap (AC-4)", async () => {
    const { orch, auth, track } = await setup({ maxWriterWorktrees: 2 });

    const a = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("writer"),
      idempotencyKey: "cap-a",
    });
    const c = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("writer"),
      idempotencyKey: "cap-b",
    });
    track(parseAgentId(a.agentId));
    track(parseAgentId(c.agentId));

    await expect(
      orch.requestSpawn(auth, {
        projectId: PROJECT_ID,
        persona: parsePersonaId("writer"),
        idempotencyKey: "cap-c",
      }),
    ).rejects.toThrow(/exceeded/i);
  }, 60000);
});
