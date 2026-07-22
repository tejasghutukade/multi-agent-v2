import { describe, expect, it } from "vitest";
import {
  parseAgentId,
  parseArtifactId,
  parseRunId,
  parseTaskId,
} from "@contracts/ids";
import type { AgentId } from "@contracts/ids";
import { ConflictingRunResultError } from "@contracts/ports/run-result-repository";

import { build, registerWorkingAgent, agentPrincipal, publishReq } from "./run-result-publish.helpers";

describe("M6R-4 publishRunResult — publish, idempotency, conflict (WB-0041 AC-1/2)", () => {
  it("AC-1: a real Pi agent publishes a generic result; broker resolves trusted context + persists", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:g");
    const taskId = parseTaskId("task-g");
    const runId = parseRunId("run-g");
    const artifactId = parseArtifactId("art-g");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

    const { result } = await b.client.publishRunResult(
      publishReq(agentPrincipal(agentId, b.projectId), {
        outcome: "completed",
        summary: "implemented feature X",
        artifactIds: [String(artifactId)],
        warnings: ["lint warning"],
        nextActions: ["open PR"],
        data: { ticket: "WB-1" },
      }),
    );

    // Trust boundary: broker derived run/task/agent, not from the agent payload.
    expect(result.runId).toBe(runId);
    expect(result.taskId).toBe(taskId);
    expect(result.agentId).toBe(agentId);
    expect(result.outcome).toBe("completed");
    expect(result.summary).toBe("implemented feature X");
    expect(result.artifactIds).toContain(String(artifactId));
    expect(result.warnings).toEqual(["lint warning"]);
    expect(result.nextActions).toEqual(["open PR"]);
    expect(result.data).toEqual({ ticket: "WB-1" });

    expect(await b.client.getRunResult(runId)).not.toBeNull();
  });

  it("auto-notifies the orchestrator on first publish (not on idempotent re-publish)", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:notify") as AgentId;
    const taskId = parseTaskId("task-notify");
    const runId = parseRunId("run-notify");
    const artifactId = parseArtifactId("art-notify");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

    const delivered: Array<{ kind?: unknown; summary?: unknown }> = [];
    b.client.setDeliverySink((message) => {
      const meta = message.body.metadata ?? {};
      if (meta.kind === "run_result_notify") {
        delivered.push({ kind: meta.kind, summary: meta.summary });
      }
    });

    const req = publishReq(agentPrincipal(agentId, b.projectId), {
      summary: "notify me",
    });
    await b.client.publishRunResult(req);
    await b.client.publishRunResult(req);

    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.summary).toBe("notify me");
  });

  it("AC-1: idempotent re-publish of an identical result is a no-op (no second row)", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:i") as AgentId;
    const taskId = parseTaskId("task-i");
    const runId = parseRunId("run-i");
    const artifactId = parseArtifactId("art-i");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

    const req = publishReq(agentPrincipal(agentId, b.projectId), { summary: "same result" });
    await b.client.publishRunResult(req);
    await b.client.publishRunResult(req);

    expect(await b.runResults.listByTaskId(taskId)).toHaveLength(1);
  });

  it("AC-2: a conflicting second result is rejected (ConflictingRunResultError)", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:c") as AgentId;
    const taskId = parseTaskId("task-c");
    const runId = parseRunId("run-c");
    const artifactId = parseArtifactId("art-c");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

    await b.client.publishRunResult(publishReq(agentPrincipal(agentId, b.projectId), { summary: "first" }));
    await expect(
      b.client.publishRunResult(publishReq(agentPrincipal(agentId, b.projectId), { summary: "DIFFERENT" })),
    ).rejects.toBeInstanceOf(ConflictingRunResultError);
  });

  it("AC-2: publication after the run is terminal is rejected (WB-0037 invariant)", async () => {
    const b = build();
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
    const agentId = parseAgentId("p:writer-p:t") as AgentId;
    const taskId = parseTaskId("task-t");
    const runId = parseRunId("run-t");
    const artifactId = parseArtifactId("art-t");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

    // Forced release marks the run terminal and publishes a result.
    await b.client.requestRelease(b.auth(held.fencingToken), {
      projectId: b.projectId,
      agentId,
      mode: "forced",
    });

    // A further agent publish on the now-terminal run must be rejected.
    await expect(
      b.client.publishRunResult(publishReq(agentPrincipal(agentId, b.projectId), { summary: "too late" })),
    ).rejects.toBeInstanceOf(ConflictingRunResultError);
  });

  it("AC-4: results queryable via BrokerClient including after being persisted", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:q") as AgentId;
    const taskId = parseTaskId("task-q");
    const runId = parseRunId("run-q");
    const artifactId = parseArtifactId("art-q");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

    await b.client.publishRunResult(publishReq(agentPrincipal(agentId, b.projectId), { summary: "q result" }));

    expect(await b.client.getRunResult(runId)).not.toBeNull();
    expect(await b.client.listTaskRuns(taskId)).toHaveLength(1);
    expect((await b.client.getTaskResult(taskId))?.runId).toBe(runId);
  });
});
