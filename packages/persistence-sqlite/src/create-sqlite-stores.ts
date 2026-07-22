import type { DatabaseSync } from "node:sqlite";

import type { PersonaDefinition } from "@contracts/persona";
import type { ProjectConfig } from "@contracts/ports/project-repository";
import type { Clock } from "@contracts/ports/clock";
import type { IdGenerator } from "@contracts/ports/id-generator";
import type { GitBackend } from "@contracts/ports/git-backend";
import { SqliteAgentRegistry } from "./sqlite-agent-registry";
import { SqliteTaskRepository } from "./sqlite-task-repository";
import { SqliteMessageRepository } from "./sqlite-message-repository";
import { SqliteLeaseRepository } from "./sqlite-lease-repository";
import { SqliteSpawnRequestRepository } from "./sqlite-spawn-request-repository";
import { SqliteRunResultRepository } from "./sqlite-run-result-repository";
import { SqlitePersonaStore } from "./sqlite-persona-store";
import { SqliteProjectRepository } from "./sqlite-project-repository";
import { SqliteArtifactStore } from "./sqlite-artifact-store";
import { SqliteWorkspaceManager } from "./sqlite-workspace-manager";

export interface SqliteStoresConfig {
  clock: Clock;
  ids: IdGenerator;
  personaSeed?: PersonaDefinition[];
  projectSeed?: ProjectConfig[];
  workspaceBaseDir?: string;
  /** M3-4: max concurrent writable worktrees per (project, baseRef). Default 4. */
  maxWriterWorktrees?: number;
  /** Git backend used to branch real writer worktrees (M3-3). */
  git: GitBackend;
}

export interface SqliteStores {
  registry: SqliteAgentRegistry;
  tasks: SqliteTaskRepository;
  messages: SqliteMessageRepository;
  leases: SqliteLeaseRepository;
  spawnRequests: SqliteSpawnRequestRepository;
  runResults: SqliteRunResultRepository;
  personas: SqlitePersonaStore;
  projects: SqliteProjectRepository;
  artifacts: SqliteArtifactStore;
  workspaces: SqliteWorkspaceManager;
}

export function createSqliteStores(db: DatabaseSync, config: SqliteStoresConfig): SqliteStores {
  return {
    registry: new SqliteAgentRegistry(db, config.clock),
    tasks: new SqliteTaskRepository(db),
    messages: new SqliteMessageRepository(db),
    leases: new SqliteLeaseRepository(db),
    spawnRequests: new SqliteSpawnRequestRepository(db),
    runResults: new SqliteRunResultRepository(db),
    personas: new SqlitePersonaStore(db, config.personaSeed ?? []),
    projects: new SqliteProjectRepository(db, config.projectSeed ?? []),
    artifacts: new SqliteArtifactStore(db, config.clock),
    workspaces: new SqliteWorkspaceManager(db, config.ids, config.clock, config.git, config.workspaceBaseDir, config.maxWriterWorktrees ?? 4),
  };
}
