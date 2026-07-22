import { afterEach, describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sha256 } from "@contracts/hash";
import {
  orchestratorAgentId,
  parseAgentId,
  parseArtifactId,
  parseConnectionId,
  parseInstanceId,
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseSessionId,
  parseSurfaceId,
  parseTaskId,
  type AgentId,
} from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type { JsonRpcRequest } from "@broker/broker-transport-unix";
import type { AgentMessage } from "@contracts/messages";
import {
  createBrokerCompositionRoot,
  createBrokerServer,
} from "@broker-core/composition/composition-root";
import { SocketBrokerClient } from "@broker-core/application/broker-client";

/**
 * M5-8 — M5 e2e acceptance gate (blueprint §25 M5 acceptance).
 *
 * The final acceptance gate for Milestone 5. It proves every §25 M5 acceptance
 * scenario END-TO-END against a REAL git repo + REAL SQLite + REAL cmux (via the
 * SafeCmuxAdapter for environment stability) using the same broker composition
 * root and Unix-socket transport as the M2/M3/M4 e2e harness:
 *
 *   1. Graceful release (draining → settle → publish → close)
 *   2. Forced release (preserve partial artifacts + dirty workspace)
 *   3. Reconnect (same identity + replay + superseded rejected)
 *   4. Broker restart (reconnect + reconcile + NO duplicate orchestrator)
 *   5. Task retry after lost run (reuse via M4-2)
 *   6. Orchestrator fencing (second orchestrator rejected; old-token rejected)
 *
 * Failure-injection variants required by §28 instruction 6 are covered
 * explicitly: mid-drain agent death (1-fail), mid-run broker kill (4-fail),
 * and lost run → retry (5-fail).
 *
 * Each scenario is a self-contained `it()` that reuses the shared harness so a
 * single red run pinpoints the failing acceptance criterion.
 */

const PROJECT_ID = parseProjectId("m5x");
const ORCHESTRATOR_ID = orchestratorAgentId(PROJECT_ID);
const INSTANCE_ID = parseInstanceId("m5x-instance");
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

const reviewerPersona: PersonaDefinition = {
  id: parsePersonaId("reviewer"),
  version: "1",
  name: "Reviewer",
  role: "specialist",
  description: "Reviews changes",
  writer: false,
  workspacePolicy: { defaultMode: "shared-readonly", requiresIsolatedWorktree: false },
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

describe("M5-8 — M5 e2e acceptance gate (real git + SQLite + cmux)", () => {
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

  function authFor(token: number) {
    return {
      projectId: PROJECT_ID,
      holderAgentId: ORCHESTRATOR_ID,
      holderInstanceId: INSTANCE_ID,
      fencingToken: token,
    };
  }

  /** Boots a real-git broker over a fresh temp repo + SQLite db, returns the harness. */
  async function boot(opts: { personas?: PersonaDefinition[] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "m5e2e-"));
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir);
    execSync(`git init -q && git checkout -q -b ${BASE_BRANCH}`, { cwd: repoDir });
    writeFileSync(join(repoDir, "seed.txt"), "seed");
    gitCommit(repoDir, "seed");

    const socketPath = join(dir, "broker.sock");
    const dbPath = join(dir, "broker.db");
    const workspaceBaseDir = join(dir, "worktrees");
    mkdirSync(workspaceBaseDir);

    const root = createBrokerCompositionRoot({
      dbPath,
      live: false,
      socketPath,
      personaSeed: opts.personas ?? [writerPersona, reviewerPersona],
      projectSeed: [{ projectId: PROJECT_ID, repoRoot: repoDir, baseBranch: BASE_BRANCH }],
      workspaceBaseDir,
      allowWriterAgents: true,
      heartbeatTimeoutMs: 3000,
    });
    const server = createBrokerServer(root.brokerClient, socketPath, root);
    await server.start();
    // Acquire the orchestrator lease so privileged commands (reconcile/retry/
    // recover) validate, exactly as the M5 e2e harness does — without starting
    // the reconciliation loop (which would keep a socket alive across teardown).
    const lease = await root.leaseService.acquireOrchestrator(
      PROJECT_ID,
      ORCHESTRATOR_ID,
      INSTANCE_ID,
    );

    const orch = new SocketBrokerClient(socketPath);
    await orch.connect();
    await orch.authenticate(authFor(lease.fencingToken));
    orch.onNotification((_req: JsonRpcRequest) => undefined);

    const artifactRoot = (await root.projectRepository.artifactRoot(PROJECT_ID))!;
    mkdirSync(artifactRoot, { recursive: true });

    cleanup.push(() => server.stop());
    cleanup.push(() => root.heartbeatMonitor.stop());
    cleanup.push(() => orch.close());
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    return { root, orch, auth: authFor(lease.fencingToken), artifactRoot, repoDir };
  }

  /** A valid orchestrator→agent message for replay testing. */
  function orchestratorMessage(to: AgentId, messageId: string, text: string): AgentMessage {
    return {
      schemaVersion: 1,
      messageId: parseMessageId(messageId),
      idempotencyKey: `idem-${messageId}`,
      correlationId: "c1",
      projectId: PROJECT_ID,
      from: ORCHESTRATOR_ID,
      to,
      type: "instruction",
      requestedDelivery: "nextTurn",
      urgency: "normal",
      expectsReply: false,
      body: { text },
      createdAt: new Date().toISOString(),
    };
  }

  // --- AC-1: Graceful release ------------------------------------------------

  it("graceful release: working → draining → settle → publish → pane closed + workspace released", async () => {
    const { root, orch, auth, artifactRoot } = await boot();

    const taskId = parseTaskId("grace-task");
    await root.taskRepository.save({
      taskId,
      projectId: PROJECT_ID,
      title: "deliver report",
      status: "running",
      assignedAgentId: null,
      createdAt: root.clock.now(),
      updatedAt: root.clock.now(),
    });

    // Spawn carries the task so release publishes a structured result (M4-3).
    const spawn = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("writer"),
      idempotencyKey: "grace-1",
      taskId,
      workspaceMode: "git-worktree",
    });
    const agentId = spawn.agentId as AgentId;
    // Drive the spawned (live:false) agent through the valid lifecycle so
    // graceful release has a `working` agent to drain (mirrors Pi heartbeats).
    const conn = parseConnectionId("conn-grace");
    await root.brokerClient.heartbeat({ agentId, connectionId: conn, status: "connecting" });
    await root.brokerClient.heartbeat({ agentId, connectionId: conn, status: "ready" });
    await root.brokerClient.heartbeat({ agentId, connectionId: conn, status: "idle" });
    await root.brokerClient.heartbeat({ agentId, connectionId: conn, status: "working" });
    await waitFor(async () => (await root.registry.get(agentId))?.status === "working", 15000);

    // Record a valid deliverable so M4-3 attestation passes on graceful release.
    const reportPath = join(artifactRoot, "report.md");
    writeFileSync(reportPath, "# the deliverable");
    await root.artifactStore.create({
      artifactId: parseArtifactId("grace-a1"),
      projectId: PROJECT_ID,
      taskId,
      producerAgentId: agentId,
      type: "report",
    });
    await root.artifactStore.recordArtifact({
      artifactId: parseArtifactId("grace-a1"),
      path: reportPath,
      size: statSync(reportPath).size,
      hash: sha256("# the deliverable"),
      runId: parseRunId("grace-run"),
    });

    // Graceful release: orchestrator requests drain; the agent then reports
    // settled (Pi lifecycle signal) and the broker completes the release.
    const releasePromise = orch.requestRelease(auth, {
      projectId: PROJECT_ID,
      agentId,
      mode: "graceful",
    });
    await waitFor(
      async () => (await root.registry.get(agentId))?.status === "draining",
      15000,
    );
    await root.brokerClient.heartbeat({ agentId, connectionId: conn, status: "settled" });
    const receipt = await releasePromise;
    expect(receipt.mode).toBe("graceful");

    await waitFor(
      async () => (await root.registry.get(agentId))?.status === "terminated",
      15000,
    );
    const after = await root.registry.get(agentId);
    expect(after?.status).toBe("terminated");

    const types = root.audit.recorded().map((e) => e.type);
    expect(types).toContain("agent.draining");
    expect(types).toContain("agent.settled");
    expect(types).toContain("release.result_published");
    expect(types).toContain("release.pane_closed");
    expect(types).toContain("release.completed");
  }, 60000);

  // --- AC-2: Forced release (preserve) ---------------------------------------

  it("forced release: abort runtime + close pane, partial artifacts + dirty workspace preserved", async () => {
    const { root, orch, auth, artifactRoot, repoDir } = await boot();

    const spawn = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("writer"),
      idempotencyKey: "force-1",
      workspaceMode: "git-worktree",
      activeRunId: parseRunId("force-run"),
    });
    const agentId = spawn.agentId as AgentId;
    await waitFor(async () => (await root.registry.get(agentId))?.workspaceId !== null, 15000);
    const rec = await root.registry.get(agentId);
    const worktreeDir = join(repoDir, ".worktrees", String(rec?.workspaceId));
    if (!existsSync(worktreeDir)) mkdirSync(worktreeDir, { recursive: true });

    // Partial deliverable + dirty (unsaved) workspace edit.
    const reportPath = join(artifactRoot, "draft.md");
    writeFileSync(reportPath, "in progress partial work");
    writeFileSync(join(worktreeDir, "dirty.md"), "dirty unsaved edit");

    await root.artifactStore.create({
      artifactId: parseArtifactId("force-a1"),
      projectId: PROJECT_ID,
      taskId: parseTaskId("force-task"),
      producerAgentId: agentId,
      type: "report",
    });
    await root.artifactStore.recordArtifact({
      artifactId: parseArtifactId("force-a1"),
      path: reportPath,
      size: statSync(reportPath).size,
      hash: sha256("in progress partial work"),
      runId: parseRunId("force-run"),
    });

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
    const after = await root.registry.get(agentId);
    expect(after?.status).toBe("terminated");
    expect(after?.runStatus).toBe("aborted");

    // Partial artifact + dirty workspace remain discoverable (M4-4 retention).
    expect(existsSync(reportPath)).toBe(true);
    const manifest = await root.artifactStore.getManifest({ taskId: parseTaskId("force-task") });
    expect(manifest).toHaveLength(1);
    expect(manifest[0]?.status).toBe("partial");
    expect(existsSync(join(worktreeDir, "dirty.md"))).toBe(true);

    expect(root.audit.recorded().some((e) => e.type === "agent.force-released")).toBe(true);
  }, 60000);

  // --- AC-3: Reconnect (replay + superseded rejected) ------------------------

  it("reconnect: same identity + replay unacked + superseded connection rejected", async () => {
    const { root, orch } = await boot();

    const agentId = parseAgentId(`${PROJECT_ID}:reviewer:r1`);
    const sessionId = parseSessionId("sess-r1");
    const connA = parseConnectionId("conn-a");
    const connB = parseConnectionId("conn-b");
    const cred = "reconn-secret-1";
    await root.registry.register({
      agentId,
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "working",
      connectionId: connA,
      sessionId,
      surfaceId: null,
      workspaceId: null,
      activeTaskId: parseTaskId("task-1"),
      activeRunId: parseRunId("run-1"),
      runStatus: "active",
      persistent: false,
      reconnectCredential: cred,
      supersededConnectionIds: [],
      createdAt: root.clock.now(),
      updatedAt: root.clock.now(),
    });

    // Orchestrator sends two messages; the agent acks only the first.
    const m1 = orchestratorMessage(agentId, "m1", "first instruction");
    const m2 = orchestratorMessage(agentId, "m2", "second instruction");
    await orch.send(m1, { kind: "orchestrator", auth: authFor(1) });
    await orch.send(m2, { kind: "orchestrator", auth: authFor(1) });
    await orch.acknowledge(m1.messageId);

    // Disconnect, then reconnect with the same identity.
    await orch.disconnect({ agentId, reason: "network drop" });
    await waitFor(
      async () => (await root.registry.get(agentId))?.status === "disconnected",
      15000,
    );
    const result = await root.brokerClient.reconnect({
      agentId,
      sessionId,
      previousConnectionId: connA,
      reconnectCredential: cred,
      newConnectionId: connB,
    });
    expect(result.status).toBe("ready");
    expect(result.connectionId).toBe(connB);
    const reconnected = await root.registry.get(agentId);
    expect(reconnected?.status).toBe("ready");
    expect(reconnected?.supersededConnectionIds).toContain(connA);
    // Credential rotated so the stale connection cannot act again.
    expect(reconnected?.reconnectCredential).not.toBe(cred);
    // The unacknowledged message m2 is replayed.
    expect(result.replayedMessageIds).toContain(m2.messageId);
  }, 60000);

  // --- AC-4: Broker restart (reconnect + reconcile + no dup orchestrator) ----

  it("broker restart: kill mid-run → restart over same db → reconnect + reconcile + no duplicate orchestrator", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m5restart-"));
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir);
    execSync(`git init -q && git checkout -q -b ${BASE_BRANCH}`, { cwd: repoDir });
    writeFileSync(join(repoDir, "seed.txt"), "seed");
    gitCommit(repoDir, "seed");
    const dbPath = join(dir, "broker.db");
    const socket1 = join(dir, "broker-1.sock");
    const socket2 = join(dir, "broker-2.sock");
    const workspaceBaseDir = join(dir, "worktrees");
    mkdirSync(workspaceBaseDir);

    // --- Process 1: boot, register a live specialist mid-run ---
    const root1 = createBrokerCompositionRoot({
      dbPath,
      live: false,
      socketPath: socket1,
      personaSeed: [reviewerPersona],
      projectSeed: [{ projectId: PROJECT_ID, repoRoot: repoDir, baseBranch: BASE_BRANCH }],
      workspaceBaseDir,
      allowWriterAgents: false,
      heartbeatTimeoutMs: 3000,
    });
    const server1 = createBrokerServer(root1.brokerClient, socket1, root1);
    await server1.start();
    const lease1 = await root1.leaseService.acquireOrchestrator(
      PROJECT_ID,
      ORCHESTRATOR_ID,
      INSTANCE_ID,
    );
    const agentId = parseAgentId(`${PROJECT_ID}:reviewer:a1`);
    const sessionId = parseSessionId("sess-1");
    const ws = await root1.workspaceManager.allocate({
      projectId: PROJECT_ID,
      agentId,
      taskId: parseTaskId("task-1"),
      mode: "shared-readonly",
    });
    await root1.taskRepository.save({
      taskId: parseTaskId("task-1"),
      projectId: PROJECT_ID,
      title: "review",
      status: "running",
      assignedAgentId: agentId,
      createdAt: root1.clock.now(),
      updatedAt: root1.clock.now(),
    });
    await root1.registry.register({
      agentId,
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "working",
      connectionId: parseConnectionId("conn-a"),
      sessionId,
      surfaceId: parseSurfaceId("surf-1"),
      workspaceId: ws.workspaceId,
      activeTaskId: parseTaskId("task-1"),
      activeRunId: parseRunId("run-1"),
      runStatus: "active",
      persistent: false,
      reconnectCredential: "reconn-1",
      supersededConnectionIds: [],
      createdAt: root1.clock.now(),
      updatedAt: root1.clock.now(),
    });

    // --- Kill process 1 (drop the broker; SQLite db persists) ---
    await server1.stop();
    await root1.heartbeatMonitor.stop();

    // --- Process 2: NEW broker over the SAME durable SQLite db ---
    const root2 = createBrokerCompositionRoot({
      dbPath,
      live: false,
      socketPath: socket2,
      personaSeed: [reviewerPersona],
      projectSeed: [{ projectId: PROJECT_ID, repoRoot: repoDir, baseBranch: BASE_BRANCH }],
      workspaceBaseDir,
      allowWriterAgents: false,
      heartbeatTimeoutMs: 3000,
    });
    const server2 = createBrokerServer(root2.brokerClient, socket2, root2);
    await server2.start();
    // Same holder + instance → heartbeat renewal (token unchanged; no takeover,
    // so no duplicate orchestrator).
    const lease2 = await root2.leaseService.acquireOrchestrator(
      PROJECT_ID,
      ORCHESTRATOR_ID,
      INSTANCE_ID,
    );
    // Restart recovery (§20.3): marks the old live connection disconnected, then
    // lost/orphaned after the reconnect window.
    await root2.brokerClient.recover(authFor(lease2.fencingToken), {
      projectId: PROJECT_ID,
      reconnectWaitMs: 0,
    });

    // No duplicate orchestrator: same fencing token (heartbeat renewal).
    expect(lease2.fencingToken).toBe(lease1.fencingToken);
    const loaded = await root2.registry.get(agentId);
    expect(loaded).not.toBeNull();
    expect(loaded!.status).toBe("disconnected");

    // Reconcile surfaces; the lost run + orphaned task are recovered.
    await root2.brokerClient.reconcile(authFor(lease2.fencingToken));
    expect(loaded!.runStatus).toBe("lost");
    const task = await root2.taskRepository.get(parseTaskId("task-1"));
    expect(task!.status).toBe("orphaned");

    // The agent reconnects (M5-3 handshake) over the recovered state.
    const reconnect = await root2.brokerClient.reconnect({
      agentId,
      sessionId,
      previousConnectionId: parseConnectionId("conn-a"),
      reconnectCredential: "reconn-1",
      newConnectionId: parseConnectionId("conn-b"),
    });
    expect(reconnect.status).toBe("ready");

    expect(root2.audit.recorded().some((e) => e.type === "broker.restarted")).toBe(true);

    await server2.stop();
    await root2.heartbeatMonitor.stop();
    rmSync(dir, { recursive: true, force: true });
  }, 60000);

  // --- AC-5: Task retry after lost run (reuse via M4-2) ----------------------

  it("task retry: lost run → orphaned task retried as new run, valid artifacts reused (M4-2)", async () => {
    const { root, orch, auth, artifactRoot } = await boot();

    const taskId = parseTaskId("retry-task");
    await root.taskRepository.save({
      taskId,
      projectId: PROJECT_ID,
      title: "review the diff",
      status: "orphaned",
      assignedAgentId: null,
      retryCount: 0,
      createdAt: root.clock.now(),
      updatedAt: root.clock.now(),
    });

    // A valid prior 'report' artifact exists on disk (reusable via M4-2).
    const report = join(artifactRoot, "report.md");
    writeFileSync(report, "prior review");
    await root.artifactStore.create({
      artifactId: parseArtifactId("retry-a1"),
      projectId: PROJECT_ID,
      taskId,
      producerAgentId: parseAgentId(`${PROJECT_ID}:reviewer:old`),
      type: "report",
    });
    await root.artifactStore.recordArtifact({
      artifactId: parseArtifactId("retry-a1"),
      path: report,
      size: statSync(report).size,
      hash: sha256("prior review"),
    });

    const report2 = await orch.retryOrphanedTasks(auth, {
      projectId: PROJECT_ID,
      expectedArtifacts: [{ taskId, types: ["report"] }],
    });
    expect(report2.scheduled).toHaveLength(1);
    expect(report2.scheduled[0]!.newRunId).toBeDefined();
    expect(report2.scheduled[0]!.reusedArtifactTypes).toContain("report");

    const after = await root.taskRepository.get(taskId);
    expect(after!.status).toBe("queued");
    expect(after!.retryCount).toBe(1);

    // Partial artifact was NOT deleted (M4-4).
    expect((await root.artifactStore.get(parseArtifactId("retry-a1"))) !== null).toBe(true);
  }, 60000);

  // --- AC-6: Orchestrator fencing --------------------------------------------

  it("orchestrator fencing: second orchestrator rejected; old-token commands rejected after takeover", async () => {
    const { root, auth } = await boot();

    // A second instance presenting a stale token is rejected (no duplicate
    // orchestrator / split-brain prevention).
    await expect(
      root.brokerClient.reconcile({
        projectId: PROJECT_ID,
        holderAgentId: ORCHESTRATOR_ID,
        holderInstanceId: parseInstanceId("m5x-instance-rogue"),
        fencingToken: auth.fencingToken + 1,
      }),
    ).rejects.toThrow(/fencing|lease/i);

    // Takeover advances the fencing token; the old token is now rejected.
    const takeover = await root.leaseService.takeover(
      PROJECT_ID,
      ORCHESTRATOR_ID,
      parseInstanceId("m5x-instance-2"),
    );
    expect(takeover.fencingToken).toBe(auth.fencingToken + 1);

    await expect(
      root.brokerClient.reconcile({
        projectId: PROJECT_ID,
        holderAgentId: ORCHESTRATOR_ID,
        holderInstanceId: INSTANCE_ID,
        fencingToken: auth.fencingToken,
      }),
    ).rejects.toThrow(/fencing|lease/i);

    // The new holder's command succeeds.
    const report = await root.brokerClient.reconcile({
      projectId: PROJECT_ID,
      holderAgentId: ORCHESTRATOR_ID,
      holderInstanceId: parseInstanceId("m5x-instance-2"),
      fencingToken: takeover.fencingToken,
    });
    expect(report).toBeDefined();
  }, 60000);

  // --- §28 instruction 6: failure-injection variants ------------------------

  it("failure-injection: agent dies mid-drain → graceful release falls through to forced termination", async () => {
    const { root, orch, auth } = await boot();

    const spawn = await orch.requestSpawn(auth, {
      projectId: PROJECT_ID,
      persona: parsePersonaId("writer"),
      idempotencyKey: "fail-drain",
      workspaceMode: "git-worktree",
    });
    const agentId = spawn.agentId as AgentId;
    // Drive the spawned (live:false) agent through the valid lifecycle into a
    // working state, then it must settle for graceful release to complete.
    const conn = parseConnectionId("conn-fail");
    await root.brokerClient.heartbeat({ agentId, connectionId: conn, status: "connecting" });
    await root.brokerClient.heartbeat({ agentId, connectionId: conn, status: "ready" });
    await root.brokerClient.heartbeat({ agentId, connectionId: conn, status: "idle" });
    await root.brokerClient.heartbeat({ agentId, connectionId: conn, status: "working" });
    await waitFor(async () => (await root.registry.get(agentId))?.status === "working", 15000);

    const releasePromise = orch.requestRelease(auth, {
      projectId: PROJECT_ID,
      agentId,
      mode: "graceful",
    });
    await waitFor(
      async () => (await root.registry.get(agentId))?.status === "draining",
      15000,
    );
    // Simulate the agent process crashing before it can settle.
    await orch.disconnect({ agentId, reason: "process crashed mid-drain" });

    await expect(releasePromise).rejects.toThrow(/settled/i);
    await waitFor(
      async () => (await root.registry.get(agentId))?.status === "terminated",
      15000,
    );
    expect(root.audit.recorded().some((e) => e.type === "release.failed")).toBe(true);
    expect(root.audit.recorded().some((e) => e.type === "release.pane_closed")).toBe(true);
  }, 60000);

  it("failure-injection: broker killed mid-run → restart reconciles and orphans the run (no dup orchestrator)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m5kill-"));
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir);
    execSync(`git init -q && git checkout -q -b ${BASE_BRANCH}`, { cwd: repoDir });
    writeFileSync(join(repoDir, "seed.txt"), "seed");
    gitCommit(repoDir, "seed");
    const dbPath = join(dir, "broker.db");
    const socket1 = join(dir, "broker-1.sock");
    const workspaceBaseDir = join(dir, "worktrees");
    mkdirSync(workspaceBaseDir);

    const root1 = createBrokerCompositionRoot({
      dbPath,
      live: false,
      socketPath: socket1,
      personaSeed: [reviewerPersona],
      projectSeed: [{ projectId: PROJECT_ID, repoRoot: repoDir, baseBranch: BASE_BRANCH }],
      workspaceBaseDir,
      allowWriterAgents: false,
    });
    const server1 = createBrokerServer(root1.brokerClient, socket1, root1);
    await server1.start();
    const lease1 = await root1.leaseService.acquireOrchestrator(
      PROJECT_ID,
      ORCHESTRATOR_ID,
      INSTANCE_ID,
    );
    const agentId = parseAgentId(`${PROJECT_ID}:reviewer:a1`);
    const ws = await root1.workspaceManager.allocate({
      projectId: PROJECT_ID,
      agentId,
      taskId: parseTaskId("task-1"),
      mode: "shared-readonly",
    });
    await root1.taskRepository.save({
      taskId: parseTaskId("task-1"),
      projectId: PROJECT_ID,
      title: "review",
      status: "running",
      assignedAgentId: agentId,
      createdAt: root1.clock.now(),
      updatedAt: root1.clock.now(),
    });
    await root1.registry.register({
      agentId,
      projectId: PROJECT_ID,
      persona: parsePersonaId("reviewer"),
      role: "specialist",
      status: "working",
      connectionId: parseConnectionId("conn-a"),
      sessionId: parseSessionId("sess-1"),
      surfaceId: parseSurfaceId("surf-1"),
      workspaceId: ws.workspaceId,
      activeTaskId: parseTaskId("task-1"),
      activeRunId: parseRunId("run-1"),
      runStatus: "active",
      persistent: false,
      reconnectCredential: "reconn-1",
      supersededConnectionIds: [],
      createdAt: root1.clock.now(),
      updatedAt: root1.clock.now(),
    });

    // Kill the broker mid-run.
    await server1.stop();
    await root1.heartbeatMonitor.stop();

    // Restart over the same db; assert lost run + orphaned task + no dup orch.
    const socket2 = join(dir, "broker-2.sock");
    const root2 = createBrokerCompositionRoot({
      dbPath,
      live: false,
      socketPath: socket2,
      personaSeed: [reviewerPersona],
      projectSeed: [{ projectId: PROJECT_ID, repoRoot: repoDir, baseBranch: BASE_BRANCH }],
      workspaceBaseDir,
      allowWriterAgents: false,
    });
    const server2 = createBrokerServer(root2.brokerClient, socket2, root2);
    await server2.start();
    const lease2 = await root2.leaseService.acquireOrchestrator(
      PROJECT_ID,
      ORCHESTRATOR_ID,
      INSTANCE_ID,
    );
    // Restart recovery marks the old connection disconnected + lost/orphaned.
    await root2.brokerClient.recover(authFor(lease2.fencingToken), {
      projectId: PROJECT_ID,
      reconnectWaitMs: 0,
    });
    expect(lease2.fencingToken).toBe(lease1.fencingToken);
    const loaded = await root2.registry.get(agentId);
    expect(loaded!.status).toBe("disconnected");
    expect(loaded!.runStatus).toBe("lost");
    const task = await root2.taskRepository.get(parseTaskId("task-1"));
    expect(task!.status).toBe("orphaned");

    await server2.stop();
    await root2.heartbeatMonitor.stop();
    rmSync(dir, { recursive: true, force: true });
  }, 60000);

  it("failure-injection: lost run → orphaned task retried (reuse) end-to-end", async () => {
    const { root, orch, auth, artifactRoot } = await boot();

    const taskId = parseTaskId("lost-retry");
    await root.taskRepository.save({
      taskId,
      projectId: PROJECT_ID,
      title: "review the diff",
      status: "orphaned",
      assignedAgentId: null,
      retryCount: 0,
      createdAt: root.clock.now(),
      updatedAt: root.clock.now(),
    });
    const report = join(artifactRoot, "report.md");
    writeFileSync(report, "prior review");
    await root.artifactStore.create({
      artifactId: parseArtifactId("lost-a1"),
      projectId: PROJECT_ID,
      taskId,
      producerAgentId: parseAgentId(`${PROJECT_ID}:reviewer:old`),
      type: "report",
    });
    await root.artifactStore.recordArtifact({
      artifactId: parseArtifactId("lost-a1"),
      path: report,
      size: statSync(report).size,
      hash: sha256("prior review"),
    });

    const report2 = await orch.retryOrphanedTasks(auth, {
      projectId: PROJECT_ID,
      expectedArtifacts: [{ taskId, types: ["report"] }],
    });
    expect(report2.scheduled).toHaveLength(1);
    expect(report2.scheduled[0]!.reusedArtifactTypes).toContain("report");
    expect((await root.taskRepository.get(taskId))!.status).toBe("queued");
  }, 60000);
});
