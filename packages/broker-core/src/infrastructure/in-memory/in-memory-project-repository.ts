import type { ProjectId } from "@contracts/ids";
import {
  DEFAULT_ALLOW_SPECIALIST_MESSAGING,
  DEFAULT_BASE_BRANCH,
  type ProjectConfig,
  type ProjectRepository,
  resolveArtifactRoot,
} from "@contracts/ports/project-repository";

export class InMemoryProjectRepository implements ProjectRepository {
  private readonly projects = new Map<string, ProjectConfig>();

  constructor(seed: ProjectConfig[] = []) {
    for (const config of seed) {
      this.projects.set(config.projectId, {
        ...config,
        baseBranch: config.baseBranch ?? DEFAULT_BASE_BRANCH,
      });
    }
  }

  async register(config: ProjectConfig): Promise<void> {
    this.projects.set(config.projectId, {
      ...config,
      baseBranch: config.baseBranch ?? DEFAULT_BASE_BRANCH,
    });
  }

  async get(projectId: ProjectId): Promise<ProjectConfig | null> {
    const found = this.projects.get(projectId);
    if (!found) return null;
    return {
      ...found,
      allowSpecialistMessaging:
        found.allowSpecialistMessaging ?? DEFAULT_ALLOW_SPECIALIST_MESSAGING,
    };
  }

  async artifactRoot(projectId: ProjectId): Promise<string | null> {
    const found = this.projects.get(projectId);
    return found ? resolveArtifactRoot(found.repoRoot, projectId) : null;
  }
}
