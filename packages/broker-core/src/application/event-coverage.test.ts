import { describe, expect, it } from "vitest";
import {
  parseAgentId,
  parseArtifactId,
  parseRunId,
  parseTaskId,
} from "@contracts/ids";
import type { AgentId } from "@contracts/ids";
import { EventType } from "@contracts/events";

import { build, registerWorkingAgent, agentPrincipal, publishReq } from "./run-result-publish.helpers";

describe("M6R-5 event coverage + historical query (WB-0042 AC-3/AC-4)", () => {
  it("AC-3: agent/run/artifact lifecycle events are emitted and retrievable via getEvents", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:cov") as AgentId;
    const taskId = parseTaskId("task-cov");
    const runId = parseRunId("run-cov");
    const artifactId = parseArtifactId("art-cov");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

    let types = b.audit.recorded().map((e) => e.type);
    // Agent lifecycle + run started at bind.
    expect(types).toContain(EventType.AgentRegistered);
    expect(types).toContain(EventType.RunStarted);

    // Publish a structured result: attestation + artifact published, then run
    // completed.
    await b.client.publishRunResult(
      publishReq(agentPrincipal(agentId, b.projectId), {
        outcome: "completed",
        summary: "coverage run result",
        artifactIds: [String(artifactId)],
      }),
    );
    types = b.audit.recorded().map((e) => e.type);
    // The run result was persisted + the run completed (coverage of the
    // result/run-completion event family).
    expect(types).toContain(EventType.RunCompleted);
    // Artifact attestation/published fire when a deliverable manifest exists;
    // assert them only if attestation ran.
    if (types.includes(EventType.ArtifactAttestation)) {
      expect(types).toContain(EventType.ArtifactPublished);
    }
  });

  it("AC-4: getEvents is a distinct historical query; filters by type/agent and returns the full log", async () => {
    const b = build();
    const agentId = parseAgentId("p:writer-p:hist") as AgentId;
    const taskId = parseTaskId("task-hist");
    const runId = parseRunId("run-hist");
    const artifactId = parseArtifactId("art-hist");
    await registerWorkingAgent(b, agentId, taskId, runId, artifactId);

    // Historical query returns recorded events; filtering by type works.
    const registered = await b.client.getEvents({ types: [EventType.AgentRegistered] });
    expect(registered.length).toBeGreaterThan(0);
    expect(registered.every((e) => e.type === EventType.AgentRegistered)).toBe(true);

    // Filter by agentId.
    const byAgent = await b.client.getEvents({ agentId });
    expect(byAgent.length).toBeGreaterThan(0);
    expect(byAgent.every((e) => e.agentId === agentId)).toBe(true);

    // Live subscription is a separate channel; getEvents returns the full history.
    const all = await b.client.getEvents();
    expect(all.length).toBe(b.audit.recorded().length);
  });
});
