import type { PersonaDefinition } from "@contracts/persona";
import type { SpawnRequest } from "@contracts/ports/broker-client";
import type { WorkspaceMode } from "@contracts/ports/workspace-manager";
import { WorkspacePolicyViolationError } from "@contracts/errors";

// Writable modes create a writer-scoped workspace; read-only modes share state.
const WRITABLE_MODES: ReadonlySet<WorkspaceMode> = new Set(["git-worktree", "shared-writer"]);

export function isWritableMode(mode: WorkspaceMode): boolean {
  return WRITABLE_MODES.has(mode);
}

/**
 * Resolve the workspace mode for a spawn request.
 *
 * Decision order (broker is authority):
 * - Writer personas must get a writable mode; explicit non-writable is rejected;
 *   non-writable defaults coerce to git-worktree.
 * - Read-only personas default to shared-readonly; an explicit orch request for
 *   git-worktree is allowed (isolated read checkout). Other writable modes
 *   (shared-writer) remain rejected for RO personas.
 * - When no persona is present, honor request.workspaceMode or shared-readonly.
 */
export function resolveWorkspaceMode(
  persona: PersonaDefinition | null | undefined,
  request: SpawnRequest,
): WorkspaceMode {
  // No persona policy to enforce: honor the explicit request (legacy behavior).
  if (!persona) {
    return request.workspaceMode ?? "shared-readonly";
  }
  const defaultMode = persona.workspacePolicy?.defaultMode ?? "shared-readonly";
  const requestedMode = request.workspaceMode ?? defaultMode;
  const isWriter =
    persona.writer === true || persona.workspacePolicy?.requiresIsolatedWorktree === true;

  if (isWriter) {
    if (request.workspaceMode && !isWritableMode(request.workspaceMode)) {
      throw new WorkspacePolicyViolationError(
        persona?.id ?? "unknown",
        request.workspaceMode,
        "writer persona requires a writable worktree",
      );
    }
    // Guarantee a writer persona resolves to a writable mode (AC-1).
    return isWritableMode(requestedMode) ? requestedMode : "git-worktree";
  }

  // Read-only persona: orch may explicitly request git-worktree for isolation.
  if (request.workspaceMode === "git-worktree") {
    return "git-worktree";
  }
  if (request.workspaceMode && isWritableMode(request.workspaceMode)) {
    throw new WorkspacePolicyViolationError(
      persona?.id ?? "unknown",
      request.workspaceMode,
      "read-only persona cannot receive a writable worktree",
    );
  }
  return isWritableMode(requestedMode) ? "shared-readonly" : requestedMode;
}
