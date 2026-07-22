import { describe, expect, it } from "vitest";

import { parseAgentId, parseProjectId, parseTaskId } from "@contracts/ids";
import { InMemoryTaskRepository } from "../in-memory/in-memory-task-repository";
import { buildInitialTaskRecord } from "./materialize-initial-task";
import { RepositoryTaskManager } from "./repository-task-manager";

describe("RepositoryTaskManager", () => {
  it("save, get, and list tasks", async () => {
    const manager = new RepositoryTaskManager(new InMemoryTaskRepository());
    const projectId = parseProjectId("demo");
    const taskId = parseTaskId("task-1");
    await manager.save({
      taskId,
      projectId,
      title: "Review PR",
      status: "assigned",
      assignedAgentId: parseAgentId("demo:reviewer:1"),
      dependsOn: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    const fetched = await manager.get(taskId);
    expect(fetched?.title).toBe("Review PR");

    const listed = await manager.list(projectId);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.taskId).toBe(taskId);
  });
});

describe("buildInitialTaskRecord", () => {
  it("assigns when there are no dependencies", () => {
    const record = buildInitialTaskRecord({
      taskId: parseTaskId("task-1"),
      projectId: parseProjectId("demo"),
      agentId: parseAgentId("demo:reviewer:1"),
      initialTask: { title: "Review", description: "Review the change" },
      idempotencyKey: "spawn-1",
      now: "2026-01-01T00:00:00.000Z",
    });
    expect(record.status).toBe("assigned");
    expect(record.dependsOn).toEqual([]);
  });

  it("stays created when dependencies exist", () => {
    const record = buildInitialTaskRecord({
      taskId: parseTaskId("task-2"),
      projectId: parseProjectId("demo"),
      agentId: parseAgentId("demo:reviewer:1"),
      initialTask: {
        title: "Follow-up",
        description: "After scout",
        dependsOn: [parseTaskId("task-1")],
      },
      idempotencyKey: "spawn-2",
      now: "2026-01-01T00:00:00.000Z",
    });
    expect(record.status).toBe("created");
    expect(record.dependsOn).toEqual([parseTaskId("task-1")]);
  });
});
