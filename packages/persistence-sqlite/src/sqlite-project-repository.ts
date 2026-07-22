import type { DatabaseSync } from "node:sqlite";

import type { ProjectId } from "@contracts/ids";
import {
  DEFAULT_ALLOW_SPECIALIST_MESSAGING,
  DEFAULT_BASE_BRANCH,
  type ProjectConfig,
  type ProjectRepository,
  resolveArtifactRoot,
} from "@contracts/ports/project-repository";

interface ProjectRow {
  project_id: string;
  repo_root: string;
  base_branch: string;
}

export class SqliteProjectRepository implements ProjectRepository {
  constructor(
    private readonly db: DatabaseSync,
    seed: ProjectConfig[] = [],
  ) {
    const count = (this.db.prepare(`SELECT COUNT(*) AS c FROM projects`).get() as { c: number }).c;
    if (count === 0 && seed.length > 0) {
      const insert = this.db.prepare(
        `INSERT INTO projects (project_id, repo_root, base_branch) VALUES (?, ?, ?)`,
      );
      for (const config of seed) {
        insert.run(
          config.projectId,
          config.repoRoot,
          config.baseBranch ?? DEFAULT_BASE_BRANCH,
        );
      }
    }
  }

  async register(config: ProjectConfig): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO projects (project_id, repo_root, base_branch) VALUES (?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET repo_root = excluded.repo_root, base_branch = excluded.base_branch`,
      )
      .run(config.projectId, config.repoRoot, config.baseBranch ?? DEFAULT_BASE_BRANCH);
  }

  async get(projectId: ProjectId): Promise<ProjectConfig | null> {
    const row = this.db
      .prepare(`SELECT * FROM projects WHERE project_id = ?`)
      .get(projectId) as unknown as ProjectRow | undefined;
    if (!row) return null;
    return {
      projectId: row.project_id as ProjectId,
      repoRoot: row.repo_root,
      baseBranch: row.base_branch,
      // `allowSpecialistMessaging` is not persisted by the SQLite schema; the
      // additive default keeps §14.3 consent explicit at the project layer for
      // in-memory compositions, while real deployments set it via ProjectConfig.
      allowSpecialistMessaging: DEFAULT_ALLOW_SPECIALIST_MESSAGING,
    };
  }

  async artifactRoot(projectId: ProjectId): Promise<string | null> {
    const row = this.db
      .prepare(`SELECT repo_root FROM projects WHERE project_id = ?`)
      .get(projectId) as unknown as ProjectRow | undefined;
    return row ? resolveArtifactRoot(row.repo_root, projectId) : null;
  }
}
