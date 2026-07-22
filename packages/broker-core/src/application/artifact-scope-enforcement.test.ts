import { describe, it, expect } from "vitest";
import { openSqlite } from "@broker/persistence-sqlite";
import { createSqliteStores, type SqliteStoresConfig } from "@broker/persistence-sqlite";
import { join } from "node:path";

import { ScopedArtifactStore, isWithinArtifactScope } from "@contracts/artifact-scope";
import type { ArtifactStore } from "@contracts/ports/artifact-store";
import type { ProjectRepository } from "@contracts/ports/project-repository";
import { InMemoryArtifactStore } from "../infrastructure/in-memory/in-memory-artifact-store";
import { FakeGitBackend } from "../test-support/fake-git-backend";
import { makeScopeTemp, describeArtifactScopeEnforcement, type ScopeEnforcementHarness } from "../test-support/artifact-scope-contracts";
import { parseProjectId } from "@contracts/ids";

describe("isWithinArtifactScope (pure path-prefix check)", () => {
  const root = "/repo/proj/.multi-agent/project-proj/artifacts";
  it("treats a path under the root as in-scope", () => {
    expect(isWithinArtifactScope(root, join(root, "result.md"))).toBe(true);
    expect(isWithinArtifactScope(root, join(root, "runs", "r1", "x.md"))).toBe(true);
  });
  it("treats a path escaping the root (..) as out-of-scope", () => {
    expect(isWithinArtifactScope(root, join(root, "..", "secret.md"))).toBe(false);
    expect(isWithinArtifactScope(root, "/etc/passwd")).toBe(false);
  });
});

// In-memory backing store variant (AC-1 / AC-2 / AC-3).
describeArtifactScopeEnforcement("in-memory", (deps) => {
  const temp = makeScopeTemp();
  const resolver: ProjectRepository = {
    register: async () => undefined,
    get: async () => null,
    artifactRoot: async () => temp.artifactRoot,
  };
  const store: ArtifactStore = new ScopedArtifactStore(new InMemoryArtifactStore(deps.clock), {
    resolver,
    audit: deps.audit,
    clock: deps.clock,
    ids: deps.ids,
  });
  const harness: ScopeEnforcementHarness = {
    store,
    audit: deps.audit,
    artifactRoot: temp.artifactRoot,
    inScopePath: temp.inScopePath,
    outOfScopePath: temp.outOfScopePath,
    cleanup: temp.cleanup,
  };
  return harness;
});

// SQLite backing store variant (AC-1 / AC-2 / AC-3): the delegate is the real
// SqliteArtifactStore; the resolver is overridden to return the temp artifact root
// so the test exercises the sqlite record path without a real filesystem project.
describeArtifactScopeEnforcement("sqlite", (deps) => {
  const temp = makeScopeTemp();
  const db = openSqlite(":memory:");
  const config: SqliteStoresConfig = {
    clock: deps.clock,
    ids: deps.ids,
    git: new FakeGitBackend(),
    projectSeed: [{ projectId: parseProjectId("proj"), repoRoot: "/repo/proj" }],
  };
  const stores = createSqliteStores(db, config);
  const resolver: ProjectRepository = {
    register: async () => undefined,
    get: async () => null,
    artifactRoot: async () => temp.artifactRoot,
  };
  const store: ArtifactStore = new ScopedArtifactStore(stores.artifacts, {
    resolver,
    audit: deps.audit,
    clock: deps.clock,
    ids: deps.ids,
  });
  const harness: ScopeEnforcementHarness = {
    store,
    audit: deps.audit,
    artifactRoot: temp.artifactRoot,
    inScopePath: temp.inScopePath,
    outOfScopePath: temp.outOfScopePath,
    cleanup: () => {
      temp.cleanup();
      db.close();
    },
  };
  return harness;
});
