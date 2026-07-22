import { describe, expect, it } from "vitest";
import { parsePersonaId, parseProjectId } from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type { SpawnRequest } from "@contracts/ports/broker-client";
import type { WorkspaceMode } from "@contracts/ports/workspace-manager";
import { WorkspacePolicyViolationError } from "@contracts/errors";
import { isWritableMode, resolveWorkspaceMode } from "./workspace-policy";

function persona(overrides: Partial<PersonaDefinition> = {}): PersonaDefinition {
  return {
    id: parsePersonaId("p"),
    version: "1",
    name: "p",
    role: "specialist",
    description: "p",
    ...overrides,
  };
}

const spawn = (workspaceMode?: WorkspaceMode): SpawnRequest => ({
  projectId: parseProjectId("p"),
  persona: parsePersonaId("p"),
  idempotencyKey: "k",
  ...(workspaceMode ? { workspaceMode } : {}),
});

describe("resolveWorkspaceMode (M3-5 persona policy)", () => {
  it("allocates a writable git-worktree for a writer persona (AC-1)", () => {
    const writer = persona({
      writer: true,
      workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
    });
    expect(resolveWorkspaceMode(writer, spawn())).toBe("git-worktree");
  });

  it("coerces a writer persona with a read-only default to git-worktree (AC-1)", () => {
    const writer = persona({ writer: true, workspacePolicy: { defaultMode: "shared-readonly" } });
    expect(resolveWorkspaceMode(writer, spawn())).toBe("git-worktree");
  });

  it("allocates a non-writable shared-readonly for a read-only persona (AC-2)", () => {
    const reader = persona({ workspacePolicy: { defaultMode: "shared-readonly" } });
    const mode = resolveWorkspaceMode(reader, spawn());
    expect(mode).toBe("shared-readonly");
    expect(isWritableMode(mode)).toBe(false);
  });

  it("never gives a read-only persona a writable tree even if its default is writable (AC-2)", () => {
    const reader = persona({ workspacePolicy: { defaultMode: "git-worktree" } });
    expect(resolveWorkspaceMode(reader, spawn())).toBe("shared-readonly");
  });

  it("allows an explicit git-worktree for a read-only persona (orch isolation)", () => {
    const reader = persona({ workspacePolicy: { defaultMode: "shared-readonly" } });
    expect(resolveWorkspaceMode(reader, spawn("git-worktree"))).toBe("git-worktree");
  });

  it("still rejects shared-writer for a read-only persona", () => {
    const reader = persona({ workspacePolicy: { defaultMode: "shared-readonly" } });
    expect(() => resolveWorkspaceMode(reader, spawn("shared-writer"))).toThrowError(
      WorkspacePolicyViolationError,
    );
  });

  it("rejects a non-writable mode explicitly requested for a writer persona", () => {
    const writer = persona({ writer: true, workspacePolicy: { defaultMode: "git-worktree" } });
    expect(() => resolveWorkspaceMode(writer, spawn("shared-readonly"))).toThrowError(
      WorkspacePolicyViolationError,
    );
  });

  it("honors an explicit writable override for a writer persona", () => {
    const writer = persona({ writer: true, workspacePolicy: { defaultMode: "git-worktree" } });
    expect(resolveWorkspaceMode(writer, spawn("shared-writer"))).toBe("shared-writer");
  });

  it("falls back to shared-readonly when no persona/policy is present", () => {
    expect(resolveWorkspaceMode(null, spawn())).toBe("shared-readonly");
    expect(resolveWorkspaceMode(persona(), spawn())).toBe("shared-readonly");
  });
});
