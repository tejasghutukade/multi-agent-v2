import { describe, expect, it } from "vitest";
import {
  parseAgentId,
  parseConnectionId,
  parsePersonaId,
  parseRunId,
  parseTaskId,
} from "@contracts/ids";
import type { AgentId } from "@contracts/ids";
import { UnauthorizedRunResultError, NoActiveRunError, InvalidRunResultError } from "@contracts/errors";

import { build, agentPrincipal, publishReq } from "./run-result-publish.helpers";

describe("M6R-4 publishRunResult — settle synthesis, validation, trust (WB-0041 AC-3/5)", () => {
  it("AC-3: when Pi settles without a published result, the broker synthesizes a partial result", async () => {
    const b = build();
    const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
    const agentId = parseAgentId("p:writer-p:s") as AgentId;
    const taskId = parseTaskId("task-s");
    const runId = parseRunId("run-s");
    // Register as 'working' (graceful release waits for drain+settle) but with NO
    // artifact manifest, so M4-3 attestation fails and the broker does NOT auto-
    // publish a 'completed' result. The settle-without-result path synthesizes
    // a 'partial' result (M4-4 preservation) instead.
    await b.client.register({
      projectId: b.projectId,
      agentId,
      persona: parsePersonaId("writer-p"),
      role: "specialist",
      status: "working",
      activeTaskId: taskId,
      activeRunId: runId,
    });

    const releasePromise = b.client.requestRelease(b.auth(held.fencingToken), {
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
    await b.client.heartbeat({ agentId, connectionId: parseConnectionId("conn-1"), status: "settled" });
    await releasePromise;

    const result = await b.client.getRunResult(runId);
    expect(result).not.toBeNull();
    // Synthesized (not 'completed'): the agent never published a result and
    // attestation failed, so the broker produced a partial result.
    expect(result?.outcome).toBe("partial");
    // M4-4: no artifacts recorded, but the partial result is still discoverable.
    expect(result?.artifactIds).toEqual([]);
  });

  it("AC-5: generic outcome only — invalid outcome rejected; workboard data travels in `data`", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:o") as AgentId;
    const taskId = parseTaskId("task-o");
    const runId = parseRunId("run-o");
    await registerNoArtifact(b, agentId, taskId, runId);

    await expect(
      b.client.publishRunResult(
        publishReq(agentPrincipal(agentId, b.projectId), {
          // @ts-expect-error exercising the invalid value path
          outcome: "approved",
          summary: "should fail",
        }),
      ),
    ).rejects.toBeInstanceOf(InvalidRunResultError);

    // Workboard-specific data is carried in `data`, not the enum.
    const { result } = await b.client.publishRunResult(
      publishReq(agentPrincipal(agentId, b.projectId), {
        outcome: "completed",
        summary: "ok",
        data: { reviewStatus: "approved" },
      }),
    );
    expect(result.data).toEqual({ reviewStatus: "approved" });
  });

  it("rejects a non-agent principal (trust boundary)", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:x") as AgentId;
    const taskId = parseTaskId("task-x");
    const runId = parseRunId("run-x");
    await registerNoArtifact(b, agentId, taskId, runId);

    const orchPrincipal = { kind: "orchestrator", auth: b.auth(1) } as const;
    await expect(
      b.client.publishRunResult(publishReq(orchPrincipal as any, { summary: "no" })),
    ).rejects.toBeInstanceOf(UnauthorizedRunResultError);
  });

  it("rejects an agent with no active run", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:n") as AgentId;
    await b.client.register({
      projectId: b.projectId,
      agentId,
      persona: parsePersonaId("writer-p"),
      role: "specialist",
      status: "ready",
    });
    await expect(
      b.client.publishRunResult(publishReq(agentPrincipal(agentId, b.projectId), { summary: "no run" })),
    ).rejects.toBeInstanceOf(NoActiveRunError);
  });

  it("rejects an empty summary", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:e") as AgentId;
    const taskId = parseTaskId("task-e");
    const runId = parseRunId("run-e");
    await registerNoArtifact(b, agentId, taskId, runId);
    await expect(
      b.client.publishRunResult(publishReq(agentPrincipal(agentId, b.projectId), { summary: "   " })),
    ).rejects.toBeInstanceOf(InvalidRunResultError);
  });
});

/** Register a working agent bound to a run but with no recorded artifacts. */
async function registerNoArtifact(b: ReturnType<typeof build>, agentId: AgentId, taskId: any, runId: any): Promise<void> {
  await b.client.register({
    projectId: b.projectId,
    agentId,
    persona: parsePersonaId("writer-p"),
    role: "specialist",
    status: "working",
    activeTaskId: taskId,
    activeRunId: runId,
  });
}
