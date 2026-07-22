/**
 * Task manager demo — direct exercise of TaskManager (no broker socket).
 *
 *   npm run task:demo
 *   npm run task:demo -- walkthrough
 *   npm run task:demo -- save
 *   npm run task:demo -- get <taskId>
 *   npm run task:demo -- list
 *   npm run task:demo -- materialize-initial
 */

import { RepositoryTaskManager } from "../../packages/broker-core/src/infrastructure/task/repository-task-manager.js";
import { buildInitialTaskRecord } from "../../packages/broker-core/src/infrastructure/task/materialize-initial-task.js";
import { InMemoryTaskRepository } from "../../packages/broker-core/src/infrastructure/in-memory/in-memory-task-repository.js";
import { parseAgentId, parseProjectId, parseTaskId } from "../../packages/contracts/src/ids.js";
import type { TaskRecord } from "../../packages/contracts/src/tasks.js";

const DEMO_PROJECT = parseProjectId("demo");
const DEMO_AGENT = parseAgentId("demo:reviewer:1");
const DEMO_TASK = parseTaskId("task-review-1");

function usage(): never {
  console.log(`
Task manager demo (direct — no broker)

  npm run task:demo
  npm run task:demo -- walkthrough
  npm run task:demo -- save
  npm run task:demo -- get <taskId>
  npm run task:demo -- list
  npm run task:demo -- materialize-initial

materialize-initial: builds the same TaskRecord shape used during spawn
                     when requestSpawn carries an initialTask.
`);
  process.exit(1);
}

function log(step: string, detail?: string): void {
  if (detail) console.log(`${step.padEnd(20)} → ${detail}`);
  else console.log(step);
}

function formatTask(task: TaskRecord): string {
  const parts = [
    `taskId=${task.taskId}`,
    `title=${task.title}`,
    `status=${task.status}`,
    `assigned=${task.assignedAgentId ?? "(none)"}`,
    `dependsOn=${task.dependsOn?.length ?? 0}`,
  ];
  return parts.join("  ");
}

function createManager(): RepositoryTaskManager {
  return new RepositoryTaskManager(new InMemoryTaskRepository());
}

async function runSave(manager: RepositoryTaskManager): Promise<void> {
  const now = new Date().toISOString();
  await manager.save({
    taskId: DEMO_TASK,
    projectId: DEMO_PROJECT,
    title: "Review PR #42",
    status: "assigned",
    assignedAgentId: DEMO_AGENT,
    dependsOn: [],
    idempotencyKey: "spawn-demo-1",
    createdAt: now,
    updatedAt: now,
  });
  log("save", String(DEMO_TASK));
}

async function runGet(manager: RepositoryTaskManager, taskIdRaw: string): Promise<void> {
  const task = await manager.get(parseTaskId(taskIdRaw));
  if (!task) {
    log("get", `not found: ${taskIdRaw}`);
    return;
  }
  log("get", formatTask(task));
}

async function runList(manager: RepositoryTaskManager): Promise<void> {
  const tasks = await manager.list(DEMO_PROJECT);
  if (tasks.length === 0) {
    log("list", "no tasks");
    return;
  }
  for (const task of tasks) log("task", formatTask(task));
}

async function runMaterializeInitial(manager: RepositoryTaskManager): Promise<void> {
  const now = new Date().toISOString();
  const record = buildInitialTaskRecord({
    taskId: parseTaskId("task-scout-1"),
    projectId: DEMO_PROJECT,
    agentId: parseAgentId("demo:scout:1"),
    initialTask: {
      title: "Scout the codebase",
      description: "Map the auth module and report risks.",
    },
    idempotencyKey: "spawn-scout-1",
    now,
  });
  await manager.save(record);
  log("materialize-initial", formatTask(record));
}

async function runWalkthrough(): Promise<void> {
  const manager = createManager();
  console.log("\n=== TaskManager walkthrough ===\n");

  console.log("--- 1) materialize initial task (spawn path) ---\n");
  await runMaterializeInitial(manager);

  console.log("\n--- 2) save another task directly ---\n");
  await runSave(manager);

  console.log("\n--- 3) get one task ---\n");
  await runGet(manager, String(DEMO_TASK));

  console.log("\n--- 4) list all tasks in project ---\n");
  await runList(manager);

  console.log("\n--- 5) update status via save ---\n");
  const existing = await manager.get(DEMO_TASK);
  if (existing) {
    await manager.save({ ...existing, status: "running", updatedAt: new Date().toISOString() });
    await runGet(manager, String(DEMO_TASK));
  }

  console.log("\nDone.\n");
}

async function main(): Promise<void> {
  const [, , command, arg1] = process.argv;
  const cmd = command ?? "walkthrough";
  const manager = createManager();

  switch (cmd) {
    case "walkthrough":
      await runWalkthrough();
      return;
    case "save":
      await runSave(manager);
      return;
    case "get":
      if (!arg1) usage();
      await runGet(manager, arg1);
      return;
    case "list":
      await runList(manager);
      return;
    case "materialize-initial":
      await runMaterializeInitial(manager);
      return;
    default:
      usage();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
