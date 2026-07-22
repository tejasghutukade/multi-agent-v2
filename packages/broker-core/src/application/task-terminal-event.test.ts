import { describe, expect, it } from "vitest";
import {
  parseAgentId,
  parseArtifactId,
  parseConnectionId,
  parseRunId,
  parseTaskId,
} from "@contracts/ids";
import type { AgentId } from "@contracts/ids";
import { EventType } from "@contracts/events";

import { build, registerWorkingAgent } from "./run-result-publish.helpers";

/** Acquire an orchestrator lease and return an auth token usable for requestRelease. */
async function releaseAuth(b: ReturnType<typeof build>) {
  const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
  return b.auth(held.fencingToken);
}

/** Seed a running TaskRecord so the terminal transition has a real task to update. */
async function seedTask(
  b: ReturnType<typeof build>,
  taskId: ReturnType<typeof parseTaskId>,
  agentId: AgentId,
) {
  await b.taskManager.save({
    taskId,
    projectId: b.projectId,
    title: String(taskId),
    status: "running",
    assignedAgentId: agentId,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  });
}

describe("M7-3 (WB-0048): task.terminal emitted on the task terminal transition", () => {
  it("AC-3: a graceful release with a verified deliverable emits task.terminal 'completed'", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:term-comp") as AgentId;
    const taskId = parseTaskId("task-term-comp");
    const runId = parseRunId("run-term-comp");
    const artifactId = parseArtifactId("art-term-comp");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);
    await seedTask(b, taskId, agentId);

    // Graceful path needs settle; agent is registered working — heartbeat settled after drain.
    const releasePromise = b.client.requestRelease(await releaseAuth(b), {
      projectId: b.projectId,
      agentId,
      mode: "graceful",
    });
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const rec = await b.registry.get(agentId);
      if (rec?.status === "draining") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await b.client.heartbeat({
      agentId,
      connectionId: parseConnectionId("conn-term-comp"),
      status: "settled",
    });
    await releasePromise;

    const terminal = b.audit.recorded().filter((e) => e.type === EventType.TaskTerminal);
    expect(terminal.length).toBe(1);
    const payload = terminal[0]?.payload as Record<string, unknown>;
    expect(payload.terminalStatus).toBe("completed");
    expect(payload.outcome).toBe("completed");
    expect(payload.taskId).toBe(String(taskId));
    expect(payload.finalRunId).toBe(String(runId));
    expect(payload.runIds).toEqual([String(runId)]);
    expect(payload.artifactIds).toEqual([String(artifactId)]);
  });

  it("AC-3: a forced release emits task.terminal 'failed' (references, does not copy, the result)", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:term-fail") as AgentId;
    const taskId = parseTaskId("task-term-fail");
    const runId = parseRunId("run-term-fail");
    const artifactId = parseArtifactId("art-term-fail");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);
    await seedTask(b, taskId, agentId);

    await b.client.requestRelease(await releaseAuth(b), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });

    const terminal = b.audit.recorded().filter((e) => e.type === EventType.TaskTerminal);
    expect(terminal.length).toBe(1);
    const payload = terminal[0]?.payload as Record<string, unknown>;
    expect(payload.terminalStatus).toBe("failed");
    // The event references the persisted result (finalRunId); it does NOT copy it.
    expect(payload.finalRunId).toBe(String(runId));
    expect((payload as Record<string, unknown>).result).toBeUndefined();
    // The task record actually reached its terminal status.
    const task = await b.client.getTask(taskId);
    expect(task?.status).toBe("failed");
  });

  it("AC-4: a subscriber over the M6R-5 boundary receives task.terminal without broker internals", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:term-sub") as AgentId;
    const taskId = parseTaskId("task-term-sub");
    const runId = parseRunId("run-term-sub");
    const artifactId = parseArtifactId("art-term-sub");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);
    await seedTask(b, taskId, agentId);

    const received: string[] = [];
    b.client.subscribe((event) => {
      if (event.type === EventType.TaskTerminal) received.push(event.type);
    });

    await b.client.requestRelease(await releaseAuth(b), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });

    expect(received).toContain(EventType.TaskTerminal);
  });

  it("AC-3: a forced release with no settled run still emits exactly one task.terminal 'failed'", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:term-bad") as AgentId;
    const taskId = parseTaskId("task-term-bad");
    const runId = parseRunId("run-term-bad");
    const artifactId = parseArtifactId("art-term-bad");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);
    await seedTask(b, taskId, agentId);

    await b.client.requestRelease(await releaseAuth(b), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });

    const terminal = b.audit.recorded().filter((e) => e.type === EventType.TaskTerminal);
    expect(terminal.length).toBe(1);
    const payload = terminal[0]?.payload as Record<string, unknown>;
    expect(payload.terminalStatus).toBe("failed");
    expect(payload.finalRunId).toBe(String(runId));
  });
});
