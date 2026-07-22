import { afterEach, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sha256 } from "@contracts/hash";

import {
  orchestratorAgentId,
  parseAgentId,
  parseArtifactId,
  parseInstanceId,
  parsePersonaId,
  parseProjectId,
  parseSessionId,
  parseTaskId,
  type AgentId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type { JsonRpcRequest } from "@broker/broker-transport-unix";
import { verifyArtifacts } from "@broker-core/application/artifact-verification";
import {
  createBrokerCompositionRoot,
  createBrokerServer,
} from "@broker-core/composition/composition-root";
import { withLiveTerminalBackend } from "../test-support/live-terminal-backend";
import { SocketBrokerClient } from "@broker-core/application/broker-client";

/**
 * M4-6 e2e acceptance (blueprint §24/§25/§27/§28/§29): proves the M4 artifact
 * persistence + release criteria end-to-end against a REAL filesystem and a REAL
 * spawned writer agent. Covers AC-1 (artifacts persist under the per-project dir
 * and survive agent exit), AC-2 (manifest records path/size/hash), and AC-3
 * (completion verification blocks empty/missing deliveries). The deterministic
 * fake-git/fake-store fast path for AC-4/AC-5 lives in
 * m4-artifact-persistence-fastpath.test.ts.
 */

const PROJECT_ID = parseProjectId("m4e");
const ORCHESTRATOR_ID = orchestratorAgentId(PROJECT_ID);
const INSTANCE_ID = parseInstanceId("m4e-instance");
const BASE_BRANCH = "main";

const writerPersona: PersonaDefinition = {
  id: parsePersonaId("writer"),
  version: "1",
  name: "Writer",
  role: "specialist",
  description: "Writes artifacts into the per-project artifact dir",
  writer: true,
  workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
};

function gitCommit(cwd: string, message: string): void {
  execSync(
    `git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m '${message}'`,
    { cwd },
  );
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
}

const RUN_LIVE_CMUX_TESTS = !!process.env.RUN_LIVE_CMUX_TESTS; // opt-in: these spawn real cmux panes
(RUN_LIVE_CMUX_TESTS ? describe : describe.skip)("M4 — artifact persistence e2e (real child process + real filesystem)", () => {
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
    const dir = mkdtempSync(join(tmpdir(), "m4e2e-"));
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir);
    execSync(`git init -q && git checkout -q -b ${BASE_BRANCH}`, { cwd: repoDir });
    writeFileSync(join(repoDir, "seed.txt"), "seed");
    gitCommit(repoDir, "seed");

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

    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const artifactRoot = await root.projectRepository.artifactRoot(PROJECT_ID);
    mkdirSync(artifactRoot!, { recursive: true });

    const spawned: AgentId[] = [];
    const track = (agentId: AgentId) => {
      spawned.push(agentId);
      cleanup.push(() =>
        root.runtime.shutdown(parseSessionId(`conn-${agentId}`)).catch(() => undefined),
      );
    };

    return { root, orch, auth, repoDir, artifactRoot: artifactRoot!, track };
  }

  it("writer artifacts persist under the per-project artifact dir and survive agent exit (AC-1)", async () => {
    const { root, orch, auth, artifactRoot, track } = await setup();

    const taskId = parseTaskId("m4e-eta-1");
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
      idempotencyKey: "sp-eta-1",
      taskId,
      workspaceMode: "git-worktree",
    });
    track(parseAgentId(spawn.agentId));
    await waitFor(async () => (await root.registry.get(spawn.agentId))?.status === "ready", 20000);

    // Simulate the agent writing a deliverable into the per-project artifact dir.
    const reportPath = join(artifactRoot, "report.md");
    writeFileSync(reportPath, "# the deliverable");
    await root.artifactStore.create({
      artifactId: parseArtifactId("m4e-a1"),
      projectId: PROJECT_ID,
      taskId,
      producerAgentId: spawn.agentId,
      type: "report",
    });
    await root.artifactStore.recordArtifact({
      artifactId: parseArtifactId("m4e-a1"),
      path: reportPath,
      size: statSync(reportPath).size,
      hash: "deadbeef",
    });

    // The artifact lives under the per-project dir (M4-0 layout), not the workspace.
    expect(reportPath.startsWith(artifactRoot)).toBe(true);
    expect(existsSync(reportPath)).toBe(true);

    // Release the agent; the on-disk artifact must survive agent exit.
    await orch.requestRelease(auth, { projectId: PROJECT_ID, agentId: spawn.agentId });
    await waitFor(
      async () => (await root.registry.get(spawn.agentId))?.status === "terminated",
      15000,
    );
    expect(existsSync(reportPath)).toBe(true);
  }, 60000);

  it("the manifest records produced artifacts with path/size/hash (AC-2)", async () => {
    const { root } = await setup();

    const taskId = parseTaskId("m4e-eta-2");
    await root.taskRepository.save({
      taskId,
      projectId: PROJECT_ID,
      title: "deliver report",
      status: "running",
      assignedAgentId: null,
      createdAt: root.clock.now(),
      updatedAt: root.clock.now(),
    });

    const reportPath = join((await root.projectRepository.artifactRoot(PROJECT_ID))!, "report.md");
    writeFileSync(reportPath, "# the deliverable");
    const size = statSync(reportPath).size;
    await root.artifactStore.create({
      artifactId: parseArtifactId("m4e-a2"),
      projectId: PROJECT_ID,
      taskId,
      producerAgentId: parseAgentId(`${PROJECT_ID}:writer:sp`),
      type: "report",
    });
    const recorded = await root.artifactStore.recordArtifact({
      artifactId: parseArtifactId("m4e-a2"),
      path: reportPath,
      size,
      hash: "cafe",
    });

    expect(recorded.path).toBe(reportPath);
    expect(recorded.size).toBe(size);
    // The store records the real content hash (recomputed from disk), not the
    // caller-supplied hint — proving the manifest captures authentic path/size/hash.
    expect(recorded.hash).toBe(sha256(readFileSync(reportPath)));

    const manifest = await root.artifactStore.getManifest({ taskId });
    expect(manifest).toHaveLength(1);
    expect(manifest[0]?.path).toBe(reportPath);
    expect(manifest[0]?.size).toBe(size);
    expect(typeof manifest[0]?.hash).toBe("string");
    expect(manifest[0]?.status).toBe("complete");
  });

  it("completion verification detects empty/missing deliverables (AC-3); immediate release still closes", async () => {
    const { root, orch, auth, track } = await setup();

    const taskId = parseTaskId("m4e-eta-3");
    await root.taskRepository.save({
      taskId,
      projectId: PROJECT_ID,
      title: "deliver report",
      status: "running",
      assignedAgentId: parseAgentId(`${PROJECT_ID}:writer:sp`),
      createdAt: root.clock.now(),
      updatedAt: root.clock.now(),
    });
    await root.brokerClient.register({
      projectId: PROJECT_ID,
      agentId: parseAgentId(`${PROJECT_ID}:writer:sp`),
      persona: parsePersonaId("writer"),
      role: "specialist",
      status: "settled",
      activeTaskId: taskId,
    });

    // Manifest entry with no on-disk path => missing deliverable.
    await root.artifactStore.create({
      artifactId: parseArtifactId("m4e-a3"),
      projectId: PROJECT_ID,
      taskId,
      producerAgentId: parseAgentId(`${PROJECT_ID}:writer:sp`),
      type: "report",
    });

    // Real-fs verification confirms the file is missing on disk.
    const checked = await verifyArtifacts(root.artifactStore, taskId);
    expect(checked.ok).toBe(false);
    expect(checked.missing.length).toBeGreaterThan(0);

    // Immediate release skips attest (pane-close UX); agent terminates.
    await orch.requestRelease(auth, {
      projectId: PROJECT_ID,
      agentId: parseAgentId(`${PROJECT_ID}:writer:sp`),
      mode: "immediate",
    });
    const agent = await root.brokerClient.getAgent(parseAgentId(`${PROJECT_ID}:writer:sp`));
    expect(agent?.status).toBe("terminated");
    track(parseAgentId(`${PROJECT_ID}:writer:sp`));
  });
});
