import { describe, it, expect } from "vitest";
import { createInMemoryCompositionRoot, startBroker } from "./composition-root";
import type { BrokerCompositionRoot } from "./composition-root";
import { parseAgentId, parseInstanceId, parsePersonaId, parseProjectId, parseTaskId, parseArtifactId } from "@contracts/ids";
import { OrchestratorLeaseConflictError } from "@contracts/errors";
import type { PersonaDefinition } from "@contracts/persona";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const stubServer = {
  async start() {},
  async stop() {},
} as unknown as import("../application/broker-server.js").BrokerServer;

function withStubRecover(root: ReturnType<typeof createInMemoryCompositionRoot>): BrokerCompositionRoot {
  return {
    ...root,
    brokerClient: {
      recover: async () => ({
        projectId: parseProjectId("p"),
        disconnectedAgentIds: [],
        orphanedRunIds: [],
        missingSurfaceIds: [],
        recoveredAt: new Date().toISOString(),
      }),
    },
  } as unknown as BrokerCompositionRoot;
}

describe("in-memory composition root", () => {
  it("wires a working orchestrator -> specialist slice", async () => {
    const personas: PersonaDefinition[] = [
      {
        id: parsePersonaId("reviewer"),
        version: "1.0.0",
        name: "Reviewer",
        role: "specialist",
        description: "Reviews changes.",
        communication: { canSpawn: false, canMessageAgents: true, canMessageOrchestrator: false, canMessageHuman: false },
      },
    ];
    const root = createInMemoryCompositionRoot(personas);
    const projectId = parseProjectId("p");

    await root.orchestrator.registerOrchestrator(projectId);
    const lease = await root.orchestrator.acquireOrchestratorLease(projectId, parseAgentId("p:o"), parseInstanceId("inst-1"));
    expect(lease.fencingToken).toBe(1);

    await root.orchestrator.registerSpecialist({
      projectId,
      agentId: parseAgentId("p:reviewer:1"),
      persona: parsePersonaId("reviewer"),
    });

    const views = await root.orchestrator.listAgents(projectId);
    expect(views).toHaveLength(2);
    expect(root.audit.recorded().length).toBeGreaterThan(0);
  });

  it("M4-5: the wired artifact store rejects out-of-scope writes and audit-logs them (blueprint §27)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cr-scope-"));
    const projectId = parseProjectId("p");
    // Seed the project so artifactRoot resolves under a real temp dir.
    const root = createInMemoryCompositionRoot([], [{ projectId: parseProjectId("p"), repoRoot: dir }]);
    const artifactRoot = await root.projectRepository.artifactRoot(projectId);
    expect(artifactRoot).not.toBeNull();
    mkdirSync(artifactRoot as string, { recursive: true });

    const inScope = join(artifactRoot as string, "result.md");
    const outOfScope = join(dir, "escape.md");
    writeFileSync(inScope, "ok");
    writeFileSync(outOfScope, "no");

    await root.artifactStore.create({
      artifactId: parseArtifactId("a1"),
      projectId,
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s",
      type: "report",
    });

    // In-scope write is accepted.
    const recorded = await root.artifactStore.recordArtifact({
      artifactId: parseArtifactId("a1"),
      path: inScope,
      size: 2,
      hash: "x",
    });
    expect(recorded.path).toBe(inScope);
    expect(root.audit.recorded().filter((e) => e.type === "artifact.scope_violation")).toHaveLength(0);

    // Out-of-scope write is rejected and audit-logged.
    await root.artifactStore.create({
      artifactId: parseArtifactId("a2"),
      projectId,
      taskId: parseTaskId("t1"),
      producerAgentId: "p:s",
      type: "report",
    });
    await expect(
      root.artifactStore.recordArtifact({ artifactId: parseArtifactId("a2"), path: outOfScope, size: 2, hash: "y" }),
    ).rejects.toThrow(/out of scope/i);
    const violations = root.audit.recorded().filter((e) => e.type === "artifact.scope_violation");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.payload.attemptedPath).toBe(outOfScope);

    rmSync(dir, { recursive: true, force: true });
  });
});

describe("startBroker orphanTakeover", () => {
  it("takeovers an orphaned lease when orphanTakeover is set", async () => {
    const root = withStubRecover(createInMemoryCompositionRoot([]));
    const projectId = parseProjectId("p");
    const orch = parseAgentId("p:o");
    await root.leaseService.acquireOrchestrator(projectId, orch, parseInstanceId("old-inst"));

    await expect(
      startBroker(root, stubServer, {
        projectId,
        orchestratorId: orch,
        instanceId: parseInstanceId("new-inst"),
      }),
    ).rejects.toBeInstanceOf(OrchestratorLeaseConflictError);

    const lease = await startBroker(root, stubServer, {
      projectId,
      orchestratorId: orch,
      instanceId: parseInstanceId("new-inst"),
      orphanTakeover: true,
    });
    expect(lease.instanceId).toBe(parseInstanceId("new-inst"));
    expect(lease.fencingToken).toBe(2);
    root.reconciliationLoop?.stop();
  });
});
