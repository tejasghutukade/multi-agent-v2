import { join } from "node:path";

import type { ProjectId } from "../ids";

/** Default base branch used when a project is registered without one (WB-0002 decision). */
export const DEFAULT_BASE_BRANCH = "main";

/**
 * Per-project artifact directory layout: `<repoRoot>/.multi-agent/project-<id>/artifacts/`.
 * The blueprint (§2/§24) requires every agent deliverable to live under this path.
 */
export const MULTI_AGENT_DIR = ".multi-agent";
export const ARTIFACTS_DIR = "artifacts";

/**
 * Resolve the per-project artifact directory from the repo root + project id.
 * Deterministic/idempotent: the same inputs always yield the same path, derived
 * solely from {@link ProjectConfig.repoRoot} + `projectId` (no env-specific roots).
 */
export function resolveArtifactRoot(repoRoot:  string, projectId: ProjectId): string {
  return join(repoRoot, MULTI_AGENT_DIR, `project-${projectId}`, ARTIFACTS_DIR);
}

/**
 * Per-project git source configuration the broker branches writer worktrees from.
 * `baseBranch` is optional at registration time; the repository fills the
 * {@link DEFAULT_BASE_BRANCH} fallback when it is omitted.
 */
export interface ProjectConfig {
  projectId: ProjectId;
  repoRoot: string;
  baseBranch?: string;
  /**
   * §14.3: whether specialist-to-specialist messaging is enabled for the
   * project. Optional so the field is additive; when absent the project is
   * treated as allowing specialist messaging (M6-0 deny-wins still applies the
   * other conditions). Set to `false` to disable cross-specialist messaging.
   */
  allowSpecialistMessaging?: boolean;
}

/** Default applied when a project omits {@link ProjectConfig.allowSpecialistMessaging}. */
export const DEFAULT_ALLOW_SPECIALIST_MESSAGING = true;

/**
 * Maps a `projectId` to its git repository root and base branch. Prerequisite
 * for real git-worktree allocation (M3-3). Persistence-agnostic port.
 */
export interface ProjectRepository {
  register(config: ProjectConfig): Promise<void>;
  get(projectId: ProjectId): Promise<ProjectConfig | null>;
  /**
   * Resolve the per-project artifact directory (`<repoRoot>/.multi-agent/project-<id>/artifacts/`).
   * Returns null when the project is unknown. Derived solely from the repo root + project id.
   */
  artifactRoot(projectId: ProjectId): Promise<string | null>;
}
