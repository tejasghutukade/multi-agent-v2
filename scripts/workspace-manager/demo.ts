/**
 * Workspace manager demo — direct exercise of WorkspaceManager (no broker, no socket).
 *
 * Default walkthrough (real git worktrees):
 *   npm run workspace:demo
 *
 * Manual subcommands (state persisted under .pi/multi-agent-v2/workspace-demo/):
 *   npm run workspace:demo -- init
 *   npm run workspace:demo -- allocate-readonly
 *   npm run workspace:demo -- allocate-writer
 *   npm run workspace:demo -- list
 *   npm run workspace:demo -- edit <workspaceId> <relativePath> <content>
 *   npm run workspace:demo -- collect <workspaceId>
 *   npm run workspace:demo -- preserve <workspaceId>
 *   npm run workspace:demo -- attach <workspaceId> <agentId>
 *   npm run workspace:demo -- release <workspaceId>
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { GitCliBackend } from "../../packages/broker-core/src/infrastructure/git/git-cli-backend.js";
import { parseAgentId, parseProjectId, parseTaskId, parseWorkspaceId } from "../../packages/contracts/src/ids.js";
import type { WorkspaceHandle } from "../../packages/contracts/src/ports/workspace-manager.js";
import { openSqlite } from "../../packages/persistence-sqlite/src/sqlite-database.js";
import { RandomIdGenerator } from "../../packages/persistence-sqlite/src/random-id-generator.js";
import { SystemClock } from "../../packages/persistence-sqlite/src/system-clock.js";
import { SqliteWorkspaceManager } from "../../packages/persistence-sqlite/src/sqlite-workspace-manager.js";

const DEMO_ROOT = join(process.cwd(), ".pi", "multi-agent-v2", "workspace-demo");
const DEMO_DB = join(DEMO_ROOT, "demo.db");
const DEMO_REPO = join(DEMO_ROOT, "repo");
const DEMO_SCRATCH = join(DEMO_ROOT, "scratch");
const DEMO_PROJECT = parseProjectId("demo");
const REVIEWER = parseAgentId("demo:reviewer:1");
const WRITER_A = parseAgentId("demo:writer:1");
const WRITER_B = parseAgentId("demo:writer:2");
const BASE_REF = "main";

function usage(): never {
  console.log(`
Workspace manager demo (direct — no broker)

  npm run workspace:demo
  npm run workspace:demo -- walkthrough
  npm run workspace:demo -- init
  npm run workspace:demo -- allocate-readonly
  npm run workspace:demo -- allocate-writer [agentId]
  npm run workspace:demo -- list
  npm run workspace:demo -- edit <workspaceId> <relativePath> <content>
  npm run workspace:demo -- collect <workspaceId>
  npm run workspace:demo -- preserve <workspaceId>
  npm run workspace:demo -- attach <workspaceId> <agentId>
  npm run workspace:demo -- release <workspaceId>

State directory: ${DEMO_ROOT}
`);
  process.exit(1);
}

function log(step: string, detail?: string): void {
  if (detail) console.log(`${step.padEnd(22)} → ${detail}`);
  else console.log(step);
}

function formatHandle(handle: WorkspaceHandle): string {
  const parts = [
    `id=${handle.workspaceId}`,
    `mode=${handle.mode}`,
    `status=${handle.status}`,
    `path=${handle.path}`,
  ];
  if (handle.baseCommit) parts.push(`baseCommit=${handle.baseCommit.slice(0, 8)}`);
  if (handle.headCommit) parts.push(`headCommit=${handle.headCommit.slice(0, 8)}`);
  if (handle.changeSet) {
    const cs = handle.changeSet;
    parts.push(`changes=+${cs.added.length}/~${cs.modified.length}/-${cs.deleted.length}`);
  }
  return parts.join("  ");
}

function ensureGitRepo(repoRoot: string): void {
  if (existsSync(join(repoRoot, ".git"))) return;
  mkdirSync(repoRoot, { recursive: true });
  execFileSync("git", ["init", "-b", BASE_REF], { cwd: repoRoot });
  writeFileSync(join(repoRoot, "README.md"), "# workspace demo repo\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoRoot });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoRoot });
}

function createManager(persist = true): SqliteWorkspaceManager {
  mkdirSync(DEMO_ROOT, { recursive: true });
  mkdirSync(DEMO_SCRATCH, { recursive: true });
  ensureGitRepo(DEMO_REPO);
  const dbPath = persist ? DEMO_DB : ":memory:";
  const db = openSqlite(dbPath);
  return new SqliteWorkspaceManager(
    db,
    new RandomIdGenerator(),
    new SystemClock(),
    new GitCliBackend(),
    DEMO_SCRATCH,
    2,
  );
}

async function runInit(): Promise<void> {
  const manager = createManager();
  log("init", `ready at ${DEMO_ROOT}`);
  log("repo", DEMO_REPO);
  log("worktrees", join(DEMO_REPO, ".worktrees"));
  log("database", DEMO_DB);
  const existing = await manager.list(DEMO_PROJECT);
  log("workspaces", `${existing.length} row(s) in sqlite`);
}

async function runAllocateReadonly(): Promise<void> {
  const manager = createManager();
  const handle = await manager.allocate({
    projectId: String(DEMO_PROJECT),
    agentId: REVIEWER,
    taskId: parseTaskId("task-readonly"),
    mode: "shared-readonly",
    repoRoot: DEMO_REPO,
    baseRef: BASE_REF,
  });
  log("allocate-readonly", formatHandle(handle));
}

async function runAllocateWriter(agentArg?: string): Promise<void> {
  const manager = createManager();
  const agentId = agentArg ? parseAgentId(agentArg) : WRITER_A;
  const handle = await manager.allocate({
    projectId: String(DEMO_PROJECT),
    agentId,
    taskId: parseTaskId(`task-${String(agentId).replace(/:/g, "-")}`),
    mode: "git-worktree",
    repoRoot: DEMO_REPO,
    baseRef: BASE_REF,
  });
  log("allocate-writer", formatHandle(handle));
}

async function runList(): Promise<void> {
  const manager = createManager();
  const rows = await manager.list(DEMO_PROJECT);
  if (rows.length === 0) {
    log("list", "no workspaces (run init + allocate first)");
    return;
  }
  for (const row of rows) log("workspace", formatHandle(row));
}

async function runEdit(workspaceIdRaw: string, relPath: string, content: string): Promise<void> {
  const manager = createManager();
  const workspaceId = parseWorkspaceId(workspaceIdRaw);
  const rows = await manager.list(DEMO_PROJECT);
  const handle = rows.find((row) => row.workspaceId === workspaceId);
  if (!handle) {
    console.error(`workspace not found: ${workspaceIdRaw}`);
    process.exit(1);
  }
  const target = join(handle.path, relPath);
  writeFileSync(target, content);
  execFileSync("git", ["add", relPath], { cwd: handle.path });
  execFileSync("git", ["commit", "-m", `demo edit ${relPath}`], { cwd: handle.path });
  log("edit", `${target} committed`);
}

async function runCollect(workspaceIdRaw: string): Promise<void> {
  const manager = createManager();
  const workspaceId = parseWorkspaceId(workspaceIdRaw);
  const handle = await manager.collectChangeSet(workspaceId);
  log("collectChangeSet", formatHandle(handle));
}

async function runPreserve(workspaceIdRaw: string): Promise<void> {
  const manager = createManager();
  const workspaceId = parseWorkspaceId(workspaceIdRaw);
  const handle = await manager.preserveWorkspace(workspaceId);
  log("preserveWorkspace", formatHandle(handle));
}

async function runAttach(workspaceIdRaw: string, agentIdRaw: string): Promise<void> {
  const manager = createManager();
  const handle = await manager.attach({
    workspaceId: parseWorkspaceId(workspaceIdRaw),
    agentId: parseAgentId(agentIdRaw),
    taskId: parseTaskId("task-retry"),
  });
  log("attach", formatHandle(handle));
}

async function runRelease(workspaceIdRaw: string): Promise<void> {
  const manager = createManager();
  const workspaceId = parseWorkspaceId(workspaceIdRaw);
  await manager.releaseWorkspace(workspaceId);
  log("releaseWorkspace", workspaceIdRaw);
}

async function runWalkthrough(): Promise<void> {
  mkdirSync(DEMO_ROOT, { recursive: true });
  const runDir = mkdtempSync(join(DEMO_ROOT, "walkthrough-"));
  const repoRoot = join(runDir, "repo");
  mkdirSync(repoRoot, { recursive: true });
  ensureGitRepo(repoRoot);

  const db = openSqlite(":memory:");
  const manager = new SqliteWorkspaceManager(
    db,
    new RandomIdGenerator(),
    new SystemClock(),
    new GitCliBackend(),
    join(runDir, "scratch"),
    2,
  );
  const projectId = String(DEMO_PROJECT);

  console.log("\n=== WorkspaceManager walkthrough (real git) ===\n");
  log("demo dir", runDir);

  console.log("\n--- 1) shared-readonly (reviewer reads repo checkout) ---\n");
  const readonly = await manager.allocate({
    projectId,
    agentId: REVIEWER,
    taskId: parseTaskId("task-review"),
    mode: "shared-readonly",
    repoRoot,
    baseRef: BASE_REF,
  });
  log("allocate", formatHandle(readonly));
  log("note", `path is the repo root itself (${readonly.path === repoRoot ? "yes" : "no"})`);

  console.log("\n--- 2) git-worktree (writer gets isolated branch) ---\n");
  const writer = await manager.allocate({
    projectId,
    agentId: WRITER_A,
    taskId: parseTaskId("task-write"),
    mode: "git-worktree",
    repoRoot,
    baseRef: BASE_REF,
  });
  log("allocate", formatHandle(writer));
  log("note", `worktree lives under ${join(repoRoot, ".worktrees")}`);

  console.log("\n--- 3) simulate agent edit + collectChangeSet ---\n");
  const edited = join(writer.path, "added.txt");
  writeFileSync(edited, "hello from writer worktree\n");
  execFileSync("git", ["add", "added.txt"], { cwd: writer.path });
  execFileSync("git", ["commit", "-m", "writer change"], { cwd: writer.path });
  log("agent edit", `wrote ${edited}`);
  const collected = await manager.collectChangeSet(writer.workspaceId);
  log("collectChangeSet", formatHandle(collected));

  console.log("\n--- 4) preserve + attach (retry on same dirty tree) ---\n");
  const preserved = await manager.preserveWorkspace(writer.workspaceId);
  log("preserveWorkspace", formatHandle(preserved));
  const reused = await manager.attach({
    workspaceId: writer.workspaceId,
    agentId: WRITER_B,
    taskId: parseTaskId("task-retry"),
  });
  log("attach", formatHandle(reused));
  log("note", `same path after attach (${reused.path === writer.path ? "yes" : "no"})`);

  console.log("\n--- 5) writer exclusivity cap (max 2 per project@baseRef) ---\n");
  const secondWriter = await manager.allocate({
    projectId,
    agentId: parseAgentId("demo:writer:3"),
    taskId: parseTaskId("task-write-3"),
    mode: "git-worktree",
    repoRoot,
    baseRef: BASE_REF,
  });
  log("allocate writer:3", formatHandle(secondWriter));
  try {
    await manager.allocate({
      projectId,
      agentId: parseAgentId("demo:writer:4"),
      taskId: parseTaskId("task-write-4"),
      mode: "git-worktree",
      repoRoot,
      baseRef: BASE_REF,
    });
    log("cap check", "unexpected: allocation should have been rejected");
  } catch (error) {
    log("cap check", error instanceof Error ? error.message : String(error));
  }

  console.log("\n--- 6) list + release ---\n");
  const listed = await manager.list(DEMO_PROJECT);
  log("list", `${listed.length} workspace(s)`);
  for (const row of listed) log("  ", formatHandle(row));

  await manager.releaseWorkspace(readonly.workspaceId);
  log("releaseWorkspace", String(readonly.workspaceId));
  await manager.releaseWorkspace(reused.workspaceId);
  log("releaseWorkspace", String(reused.workspaceId));
  await manager.releaseWorkspace(secondWriter.workspaceId);
  log("releaseWorkspace", String(secondWriter.workspaceId));

  const after = await manager.list(DEMO_PROJECT);
  log("list after release", `${after.length} workspace(s) remaining`);

  console.log("\nDone. Inspect files left at:");
  console.log(`  ${runDir}`);
  console.log("\nFor persisted manual play:");
  console.log("  npm run workspace:demo -- init");
  console.log("  npm run workspace:demo -- allocate-writer");
  console.log("  npm run workspace:demo -- list\n");
}

async function main(): Promise<void> {
  const [, , command, arg1, arg2, arg3] = process.argv;
  const cmd = command ?? "walkthrough";

  switch (cmd) {
    case "walkthrough":
      await runWalkthrough();
      return;
    case "init":
      await runInit();
      return;
    case "allocate-readonly":
      await runAllocateReadonly();
      return;
    case "allocate-writer":
      await runAllocateWriter(arg1);
      return;
    case "list":
      await runList();
      return;
    case "edit":
      if (!arg1 || !arg2 || arg3 === undefined) usage();
      await runEdit(arg1, arg2, arg3);
      return;
    case "collect":
      if (!arg1) usage();
      await runCollect(arg1);
      return;
    case "preserve":
      if (!arg1) usage();
      await runPreserve(arg1);
      return;
    case "attach":
      if (!arg1 || !arg2) usage();
      await runAttach(arg1, arg2);
      return;
    case "release":
      if (!arg1) usage();
      await runRelease(arg1);
      return;
    default:
      usage();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
