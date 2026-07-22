import { describe, expect, it } from "vitest";
import {
  parseAgentId,
  parseArtifactId,
  parseMessageId,
  parsePersonaId,
  parseRunId,
  parseTaskId,
} from "@contracts/ids";
import type { AgentId } from "@contracts/ids";
import { parseAgentMessage } from "@contracts/messages";
import { ConflictingRunResultError } from "@contracts/ports/run-result-repository";
import { EventType } from "@contracts/events";

import {
  build,
  registerWorkingAgent,
  agentPrincipal,
  publishReq,
  type Built,
} from "./run-result-publish.helpers";

async function bootstrapOrchestrator(b: Built) {
  const held = await b.lease.acquireOrchestrator(b.projectId, b.orchId, b.instanceId);
  const auth = b.auth(held.fencingToken);
  await b.client.authenticate({
    projectId: b.projectId,
    holderAgentId: b.orchId,
    holderInstanceId: b.instanceId,
    fencingToken: held.fencingToken,
  });
  return auth;
}

function instruction(b: Built, to: AgentId, text: string, idem: string) {
  return parseAgentMessage({
    schemaVersion: 1,
    messageId: parseMessageId(`m-${idem}`),
    idempotencyKey: idem,
    correlationId: "follow-up",
    projectId: b.projectId,
    from: b.orchId,
    to,
    type: "instruction",
    requestedDelivery: "followUp",
    urgency: "normal",
    expectsReply: false,
    body: { text },
    createdAt: "2024-01-01T00:00:00.000Z",
  });
}

describe("U3 follow-up run minting on persistent specialist resume", () => {
  it("idle persistent agent with completed run + instruction → new activeRunId; second publish succeeds", async () => {
    const b = build();
    const auth = await bootstrapOrchestrator(b);
    const agentId = parseAgentId("p:writer-p:follow") as AgentId;
    const taskId = parseTaskId("task-follow");
    const runId = parseRunId("run-follow");
    const artifactId = parseArtifactId("art-follow");

    await b.artifacts.create({
      artifactId,
      projectId: b.projectId,
      taskId,
      producerAgentId: String(agentId),
      type: "file",
    });
    await b.client.register({
      projectId: b.projectId,
      agentId,
      persona: parsePersonaId("writer-p"),
      role: "specialist",
      status: "working",
      activeTaskId: taskId,
      activeRunId: runId,
      persistent: true,
    });

    await b.client.publishRunResult(
      publishReq(agentPrincipal(agentId, b.projectId), { summary: "first publish" }),
    );
    await b.registry.updateStatus(agentId, "idle");

    const receipt = await b.client.send(instruction(b, agentId, "rework please", "fu-1"), {
      kind: "orchestrator",
      auth,
    });
    expect(receipt.status).toBe("delivered");

    const after = await b.registry.get(agentId);
    expect(after?.activeRunId).not.toBeNull();
    expect(after?.activeRunId).not.toBe(runId);

    const { result } = await b.client.publishRunResult(
      publishReq(agentPrincipal(agentId, b.projectId), { summary: "second publish" }),
    );
    expect(result.runId).toBe(after!.activeRunId);
    expect(result.summary).toBe("second publish");
    expect(await b.client.getRunResult(runId)).not.toBeNull();
    expect(await b.client.getRunResult(after!.activeRunId!)).not.toBeNull();

    const started = b.audit.recorded().filter(
      (e) => e.type === EventType.RunStarted && e.payload.runId === after!.activeRunId,
    );
    expect(started.length).toBeGreaterThanOrEqual(1);
  });

  it("busy agent + send → no mint", async () => {
    const b = build();
    const auth = await bootstrapOrchestrator(b);
    const agentId = parseAgentId("p:writer-p:busy") as AgentId;
    const taskId = parseTaskId("task-busy");
    const runId = parseRunId("run-busy");
    const artifactId = parseArtifactId("art-busy");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

    await b.client.publishRunResult(
      publishReq(agentPrincipal(agentId, b.projectId), { summary: "busy result" }),
    );

    const before = await b.registry.get(agentId);
    expect(before?.status).toBe("working");
    expect(before?.activeRunId).toBe(runId);

    await b.client.send(instruction(b, agentId, "steer", "busy-1"), {
      kind: "orchestrator",
      auth,
    });

    const after = await b.registry.get(agentId);
    expect(after?.activeRunId).toBe(runId);

    await expect(
      b.client.publishRunResult(
        publishReq(agentPrincipal(agentId, b.projectId), { summary: "conflict" }),
      ),
    ).rejects.toBeInstanceOf(ConflictingRunResultError);
  });

  it("temporary agent + send → no mint", async () => {
    const b = build();
    const auth = await bootstrapOrchestrator(b);
    const agentId = parseAgentId("p:writer-p:temp") as AgentId;
    const taskId = parseTaskId("task-temp");
    const runId = parseRunId("run-temp");
    const artifactId = parseArtifactId("art-temp");

    await b.artifacts.create({
      artifactId,
      projectId: b.projectId,
      taskId,
      producerAgentId: String(agentId),
      type: "file",
    });
    await b.client.register({
      projectId: b.projectId,
      agentId,
      persona: parsePersonaId("writer-p"),
      role: "specialist",
      status: "working",
      activeTaskId: taskId,
      activeRunId: runId,
      persistent: false,
    });

    await b.client.publishRunResult(
      publishReq(agentPrincipal(agentId, b.projectId), { summary: "temp result" }),
    );
    await b.registry.updateStatus(agentId, "idle");

    await b.client.send(instruction(b, agentId, "follow up", "temp-1"), {
      kind: "orchestrator",
      auth,
    });

    const after = await b.registry.get(agentId);
    expect(after?.activeRunId).toBe(runId);
    expect(after?.persistent).toBe(false);

    await expect(
      b.client.publishRunResult(
        publishReq(agentPrincipal(agentId, b.projectId), { summary: "second" }),
      ),
    ).rejects.toBeInstanceOf(ConflictingRunResultError);
  });
});
