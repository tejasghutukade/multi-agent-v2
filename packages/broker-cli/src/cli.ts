/**
 * @broker/cli — portable external broker boot entry (thin-bridge Option A).
 *
 * DISTRIBUTABLE FORM of apps/broker/src/main.ts. This file is the broker boot
 * logic packaged as an installable, self-contained CLI (`ma2-broker`) so the
 * orchestrator can boot a broker in ANY project (WB-0077), not only inside the
 * monorepo. It imports the SAME `startBroker` / composition-root API as the
 * monorepo dev entry, so broker behavior is identical — only the distribution
 * wrapper (packaging + bin) differs. The WB-0076 specialist spawn lives in
 * @broker/runtime and is untouched.
 *
 * One broker per project: the orchestrator Pi session launches exactly one of
 * these (lazy, on session_start) via the daemon supervisor, which attaches if
 * a socket is already live. This file is the ONLY place that boots the broker
 * from an installed package.
 *
 * Environment (same contract as apps/broker):
 *   MA2_PROJECT_ID      project id (required)
 *   MA2_PROJECT_ROOT    project repo root; registered so read-only specialist
 *                       workspaces resolve to the repo checkout (WB-0084)
 *   MA2_BASE_BRANCH     project base branch (default "main"; set when the repo
 *                       default branch is not main — required for git-worktree)
 *   MA2_SOCKET_PATH     absolute Unix socket path (required)
 *   MA2_DB_PATH         absolute SQLite db path (required)
 *   MA2_LIVE            "true" for real Pi/cmux specialists (orchestrator always
 *                       passes true; enables writer agents / worktrees; default
 *                       false is for tests / direct CLI boots)
 *   MA2_PERSONA_SEED    optional path to a JSON file of PersonaDefinition[]
 *   MA2_PERSONAS_DIRS   optional path.delimiter-separated YAML dirs (merged; later id wins)
 *   MA2_PERSONAS_DIR    optional single directory of persona *.yaml (compat fallback)
 *   MA2_INSTANCE_ID     optional instance id (default "ma2-orchestrator-instance")
 *   MA2_RECONNECT_MS    recovery reconnect wait (default 0)
 *   MA2_HEARTBEAT_MS    agent heartbeat staleness threshold (default 5000)
 *   MA2_MAX_WRITER_WORKTREES  max concurrent *active* writer worktrees per base (default 4)
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import {
  parseInstanceId,
  parseProjectId,
  orchestratorAgentId,
} from "@contracts/ids";
import {
  createBrokerCompositionRoot,
  createBrokerServer,
  startBroker,
} from "@broker-core/composition/composition-root";
import { loadPersonaSeed } from "@broker-core/infrastructure/persona/load-persona-seed";
import { createCmuxSurfaceBackend } from "@broker/cmux";
import { SocketBrokerClient } from "@broker-core/application/broker-client";
import { LeaseRenewalLoop } from "@broker-core/application/lease-renewal-loop";

declare const __MA2_BROKER_BUILT_AT__: string;

const env = process.env;
const requireEnv = (key: string): string => {
  const value = env[key];
  if (!value) throw new Error(`broker boot: missing required env ${key}`);
  return value;
};

const projectId = parseProjectId(requireEnv("MA2_PROJECT_ID"));
const socketPath = requireEnv("MA2_SOCKET_PATH");
const dbPath = requireEnv("MA2_DB_PATH");
const live = env.MA2_LIVE === "true";
// Shared with the orchestrator extension (packages/multi-agent-v2/src/lease.ts)
// so the extension's lease acquire is a RENEWAL of this process's lease (same
// holder + instance), not a conflicting second holder.
const instanceId = parseInstanceId(env.MA2_INSTANCE_ID ?? "ma2-orchestrator-instance");
const reconnectWaitMs = env.MA2_RECONNECT_MS ? Number(env.MA2_RECONNECT_MS) : 0;
const heartbeatTimeoutMs = env.MA2_HEARTBEAT_MS ? Number(env.MA2_HEARTBEAT_MS) : 5000;
const maxWriterWorktrees = env.MA2_MAX_WRITER_WORKTREES
  ? Number(env.MA2_MAX_WRITER_WORKTREES)
  : undefined;

const orchestratorId = orchestratorAgentId(projectId);
const orchAuth = (token: number) => ({
  projectId,
  holderAgentId: orchestratorId,
  holderInstanceId: instanceId,
  fencingToken: token,
});

async function main(): Promise<void> {
  console.log(`ma2-broker builtAt=${__MA2_BROKER_BUILT_AT__}`);

  // Ensure parent dirs exist for db + socket before opening.
  for (const p of [dbPath, socketPath]) {
    const dir = dirname(p);
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  const personaSeed = loadPersonaSeed(env);
  const root = createBrokerCompositionRoot({
    dbPath,
    live,
    socketPath,
    personaSeed,
    heartbeatTimeoutMs,
    allowWriterAgents: live,
    ...(maxWriterWorktrees !== undefined && Number.isFinite(maxWriterWorktrees)
      ? { maxWriterWorktrees }
      : {}),
    ...(live ? { surfaceBackend: createCmuxSurfaceBackend() } : {}),
  });
  console.log(
    `[broker] personas loaded (${personaSeed.length}): ${personaSeed.map((p) => p.id).join(", ") || "(none)"}`,
  );
  // WB-0084: register (upsert) the project so requestSpawn can resolve its
  // repoRoot. Without this row, shared-readonly workspace allocation falls
  // back to an empty temp scratch dir and specialists launch outside the repo.
  const projectRoot = env.MA2_PROJECT_ROOT;
  if (projectRoot && existsSync(projectRoot)) {
    await root.projectRepository.register({
      projectId,
      repoRoot: projectRoot,
      ...(env.MA2_BASE_BRANCH ? { baseBranch: env.MA2_BASE_BRANCH } : {}),
    });
    console.log(`[broker] project registered: ${projectId} -> ${projectRoot}`);
  } else {
    console.error(
      `[broker] WARNING: MA2_PROJECT_ROOT ${projectRoot ? `does not exist (${projectRoot})` : "not set"}; ` +
        `read-only specialist workspaces will fall back to a temp dir.`,
    );
  }

  const server = createBrokerServer(root.brokerClient, socketPath, root);

  // startBroker re-acquires the persisted lease, reopens the socket, and runs
  // broker restart recovery (§20.3). The orchestrator identity here matches the
  // extension's daemon (which passes the same projectId + orchestratorId), so
  // the lease is shared and fencing is consistent across reconnects.
  // orphanTakeover: only spawned when no live socket exists — a still-valid
  // lease row is orphaned from a previous broker that exited without releasing.
  const lease = await startBroker(root, server, {
    projectId,
    orchestratorId,
    instanceId,
    reconnectWaitMs,
    orphanTakeover: true,
  });
  console.log(`[broker] started: project=${projectId} token=${lease.fencingToken} live=${live}`);

  // Renew the orchestrator lease so it never lapses while this process lives.
  const client = new SocketBrokerClient(socketPath);
  await client.connect();
  await client.authenticate(orchAuth(lease.fencingToken));
  const loop = new LeaseRenewalLoop(root.leaseService, {
    onStale: (l) => console.error(`[broker] lease went stale, standing down (token=${l.fencingToken})`),
  });
  loop.start(lease, 150);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[broker] received ${signal}, shutting down gracefully...`);
    loop.stop();
    const held = loop.currentLease ?? lease;
    await root.leaseService
      .release(held.leaseId, held.fencingToken, instanceId)
      .catch((err) => console.error(`[broker] lease release failed:`, String(err)));
    await client.close().catch(() => undefined);
    await server.stop().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGHUP", () => void shutdown("SIGHUP"));

  // Keep the process alive while the broker serves.
  await new Promise<void>(() => undefined);
}

main().catch((error) => {
  console.error("[broker] fatal:", error);
  process.exit(1);
});
