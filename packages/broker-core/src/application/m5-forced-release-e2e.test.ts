import { afterEach, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  orchestratorAgentId,
  parseArtifactId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseTaskId,
  type AgentId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type { JsonRpcRequest } from "@broker/broker-transport-unix";
import {
  createBrokerCompositionRoot,
  createBrokerServer,
} from "@broker-core/composition/composition-root";
import { SocketBrokerClient } from "@broker-core/application/broker-client";

const PROJECT_ID = parseProjectId("m5p");
const ORCHESTRATOR_ID = orchestratorAgentId(PROJECT_ID);
const INSTANCE_ID = parseInstanceId("m5p-instance");
const BASE_BRANCH = "main";

const writerPersona: PersonaDefinition = {
  id: parsePersonaId("writer"),
  version: "1",
  name: "Writer",
  role: "specialist",
  description: "Writes artifacts into the per-project artifact dir",
  writer: true,
  workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
  communication: {
    canSpawn: false,
    canMessageAgents: true,
    canMessageOrchestrator: false,
    canMessageHuman: false,
  },
};

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
}

function mkdirSafe(p: string): void {
  execSync(`mkdir -p "${p}"`);
}

function gitCommit(cwd: string, message: string): void {
  execSync(`git add -A && git -c user.email=t@e.com -c user.name=t commit -q -m "${message}"`, {
    cwd,
  });
}

/**
 * M5-2 forced-release e2e (blueprint §25): end-to-end against the REAL git
 * workspace manager (a real worktree on disk). A forced-release request must
 * preserve the partial artifact and the dirty workspace per the M4-4 retention
 * contract — the worktree is NOT deleted, partial artifacts stay discoverable,
 * the run is marked `aborted`, and a structured `agent.force-released` event is
 * emitted. (The kill-signal abort of the live runtime is covered by the
 * fast-path m5-forced-release.test.ts against FakePiRuntimeAdapter; here we
 * exercise the real-git preservation path, which is environment-stable.)
 */
describe("M5-2 — forced release e2e (real git worktree preservation)", () => {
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

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), "m5fr-e2e-"));
    const repoDir = join(dir, "repo");
    mkdirSafe(repoDir);
    execSync(`git init -q && git checkout -q -b ${BASE_BRANCH}`, { cwd: repoDir });
    writeFileSync(join(repoDir, "seed.txt"), "seed");
    gitCommit(repoDir, "seed");

    const socketPath = join(dir, "broker.sock");
    const dbPath = join(dir, "broker.db");
    const workspaceBaseDir = join(dir, "worktrees");
    mkdirSafe(workspaceBaseDir);

    // `live: false` → real sqlite + real git WorkspaceManager, but SafePiCli
    // (no real child process) so the test is environment-stable. The kill-signal
    // abort path is proven separately in the fast-path suite.
    const root = createBrokerCompositionRoot({
      dbPath,
      live: false,
      socketPath,
      personaSeed: [writerPersona],
      projectSeed: [{ projectId: PROJECT_ID, repoRoot: repoDir, baseBranch: BASE_BRANCH }],
      workspaceBaseDir,
      allowWriterAgents: true,
      heartbeatTimeoutMs: 3000,
    });
    const server = createBrokerServer(root.brokerClient, socketPath, root);
    await server.start();
    cleanup.push(() => server.stop());
    cleanup.push(() => root.heartbeatMonitor.stop());

    const orch = new SocketBrokerClient(socketPath);
    await orch.connect();
    cleanup.push(() => orch.close());

    const lease = await root.leaseService.acquireOrchestrator(PROJECT_ID, ORCHESTRATOR_ID, INSTANCE_ID);
    const auth = {
      projectId: PROJECT_ID,
      holderAgentId: ORCHESTRATOR_ID,
      holderInstanceId: INSTANCE_ID,
      fencingToken: lease.fencingToken,
    };
    await orch.authenticate(auth);
    orch.onNotification((_req: JsonRpcRequest) => undefined);

    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const artifactRoot = (await root.projectRepository.artifactRoot(PROJECT_ID))!;
    mkdirSafe(artifactRoot);

    return { root, orch, auth, artifactRoot, workspaceBaseDir, repoDir };
  }

  it("forced release preserves the dirty worktree + partial artifacts on real git (AC-1/AC-2)", async () => {
    const { root, orch, auth, artifactRoot, repoDir } = await setup();

    const taskId = parseTaskId("m5fr-e2e-1");
    await root.taskRepository.save({
      taskId,
      projectId: PROJECT_ID,
      title: "deliver report",
      status: "running",
      assignedAgentId: null,
      createdAt: root.clock.now(),
      updatedAt: root.clock.now(),
    });

    const spawn = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("writer"),
      idempotencyKey: "m5fr-sp-1",
      taskId,
      workspaceMode: "git-worktree",
      // The agent is mid-run: forced release must mark this run aborted.
      activeRunId: parseRunId("m5fr-run-1"),
    });
    const agentId = spawn.agentId as AgentId;
    await waitFor(async () => (await root.registry.get(agentId))?.workspaceId !== null, 15000);

    const rec = await root.registry.get(agentId);
    const workspaceId = rec?.workspaceId;
    expect(workspaceId).toBeTruthy();

    // A REAL git worktree now exists on disk for this agent.
    const worktreeDir = join(repoDir, ".worktrees", String(workspaceId));
    expect(existsSync(worktreeDir)).toBe(true);

    // The agent writes a partial deliverable + a dirty (unsaved) workspace edit.
    const reportPath = join(artifactRoot, "draft.md");
    writeFileSync(reportPath, "in progress partial work");
    writeFileSync(join(worktreeDir, "dirty.md"), "dirty unsaved edit");

    await root.artifactStore.create({
      artifactId: parseArtifactId("m5fr-a1"),
      projectId: PROJECT_ID,
      taskId,
      producerAgentId: agentId,
      type: "report",
    });
    await root.artifactStore.recordArtifact({
      artifactId: parseArtifactId("m5fr-a1"),
      path: reportPath,
      size: statSync(reportPath).size,
      hash: "deadbeef",
      runId: parseRunId("m5fr-run-1"),
    });

    // Forced release (M5-2): abort the runtime + close pane, preserve the rest.
    const receipt = await orch.requestRelease(auth, {
      projectId: PROJECT_ID,
      agentId,
      mode: "forced",
    });
    expect(receipt.mode).toBe("forced");

    await waitFor(
      async () => (await root.registry.get(agentId))?.status === "terminated",
      15000,
    );

    // 1) The run is marked aborted and the agent terminated.
    const after = await root.registry.get(agentId);
    expect(after?.status).toBe("terminated");
    expect(after?.runStatus).toBe("aborted");

    // 2) Partial artifact remains discoverable (M4-4 retention — never auto-deleted).
    expect(existsSync(reportPath)).toBe(true);
    const manifest = await root.artifactStore.getManifest({ taskId });
    expect(manifest).toHaveLength(1);
    expect(manifest[0]?.status).toBe("partial");

    // 3) The DIRTY worktree is preserved on real git (M4-4: only explicit cleanArtifacts removes).
    expect(existsSync(worktreeDir)).toBe(true);
    expect(existsSync(join(worktreeDir, "dirty.md"))).toBe(true);

    // 4) A structured `agent.force-released` lifecycle event was emitted.
    const events = root.audit.recorded();
    expect(events.some((e) => e.type === "agent.force-released")).toBe(true);
  }, 60000);
});
