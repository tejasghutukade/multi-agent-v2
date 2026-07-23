import { createRequire } from "node:module";

import type { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);
const SqliteDatabaseSync = require("node:sqlite").DatabaseSync as typeof DatabaseSync;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agents (
  agent_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  persona TEXT NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  connection_id TEXT,
  session_id TEXT,
  surface_id TEXT,
  workspace_id TEXT,
  active_task_id TEXT,
  active_run_id TEXT,
  run_status TEXT,
  persistent INTEGER NOT NULL DEFAULT 0,
  reconnect_credential TEXT,
  superseded_connection_ids TEXT NOT NULL DEFAULT '[]',
  standing_instructions TEXT,
  last_heartbeat_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(project_id);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  assigned_agent_id TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);

CREATE TABLE IF NOT EXISTS messages (
  message_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  correlation_id TEXT,
  causation_id TEXT,
  task_id TEXT,
  run_id TEXT,
  expires_at TEXT,
  project_id TEXT NOT NULL,
  from_agent TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  type TEXT NOT NULL,
  requested_delivery TEXT NOT NULL,
  urgency TEXT NOT NULL,
  expects_reply INTEGER NOT NULL,
  sender_agent_id TEXT,
  body_json TEXT NOT NULL,
  status TEXT NOT NULL,
  delivered_at TEXT,
  acknowledged_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_agent);
CREATE INDEX IF NOT EXISTS idx_messages_idem ON messages(idempotency_key);

CREATE TABLE IF NOT EXISTS message_keys (
  key TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leases (
  lease_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'orchestrator',
  agent_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_leases_project ON leases(project_id);
CREATE INDEX IF NOT EXISTS idx_leases_project_kind ON leases(project_id, kind);

CREATE TABLE IF NOT EXISTS personas (
  persona_id TEXT PRIMARY KEY,
  definition_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  repo_root TEXT NOT NULL,
  base_branch TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  run_id TEXT,
  producer_agent_id TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  path TEXT,
  size INTEGER,
  hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id);

CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  path TEXT NOT NULL,
  base_commit TEXT,
  head_commit TEXT,
  status TEXT NOT NULL DEFAULT 'ready',
  change_set TEXT,
  base_ref TEXT,
  artifact_dir TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spawn_keys (
  key TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  persona TEXT NOT NULL,
  task_id TEXT,
  workspace_mode TEXT,
  created_at TEXT NOT NULL,
  external_reference TEXT
);
CREATE INDEX IF NOT EXISTS idx_spawn_keys_project ON spawn_keys(project_id);

CREATE TABLE IF NOT EXISTS run_results (
  run_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  summary TEXT NOT NULL,
  artifact_ids TEXT NOT NULL DEFAULT '[]',
  warnings TEXT NOT NULL DEFAULT '[]',
  next_actions TEXT NOT NULL DEFAULT '[]',
  data_json TEXT,
  completed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_results_task ON run_results(task_id);
`;

export function openSqlite(path: string): DatabaseSync {
  const db = new SqliteDatabaseSync(path);
  db.exec(SCHEMA_SQL);
  migrateWorkspacesBaseRef(db);
  migrateArtifactManifest(db);
  migrateAgentStandingInstructions(db);
  migrateSpawnKeysExternalReference(db);
  migrateLeasesKind(db);
  // --- Concurrency / durability strategy (M1.6 #6) ---
  // WAL allows concurrent readers while a writer holds the lock, and makes
  // BEGIN IMMEDIATE acquisitions from other connections queue instead of
  // corrupting. busy_timeout makes a contended write block up to 5s rather
  // than failing immediately, so the lease FSM's CAS retries cleanly.
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA synchronous = NORMAL;");
  return db;
}

/** Defensive migration: ensure the M3-4 ownership column exists on pre-existing DBs. */
function migrateWorkspacesBaseRef(db: DatabaseSync): void {
  const columns = db.prepare(`PRAGMA table_info(workspaces)`).all() as { name: string }[];
  if (!columns.some((c) => c.name === "base_ref")) {
    db.exec(`ALTER TABLE workspaces ADD COLUMN base_ref TEXT`);
  }
}

/** Defensive migration: ensure the M4-1 manifest columns exist on pre-existing DBs. */
function migrateArtifactManifest(db: DatabaseSync): void {
  const columns = db.prepare(`PRAGMA table_info(artifacts)`).all() as { name: string }[];
  const existing = new Set(columns.map((c) => c.name));
  if (!existing.has("run_id")) db.exec(`ALTER TABLE artifacts ADD COLUMN run_id TEXT`);
  if (!existing.has("path")) db.exec(`ALTER TABLE artifacts ADD COLUMN path TEXT`);
  if (!existing.has("size")) db.exec(`ALTER TABLE artifacts ADD COLUMN size INTEGER`);
  if (!existing.has("hash")) db.exec(`ALTER TABLE artifacts ADD COLUMN hash TEXT`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id)`);
}

/** Defensive migration: optional spawn standing instructions on agents. */
function migrateAgentStandingInstructions(db: DatabaseSync): void {
  const columns = db.prepare(`PRAGMA table_info(agents)`).all() as { name: string }[];
  if (!columns.some((c) => c.name === "standing_instructions")) {
    db.exec(`ALTER TABLE agents ADD COLUMN standing_instructions TEXT`);
  }
}

/** Defensive migration: opaque externalReference JSON on spawn_keys (KTD8 / U7). */
function migrateSpawnKeysExternalReference(db: DatabaseSync): void {
  const columns = db.prepare(`PRAGMA table_info(spawn_keys)`).all() as { name: string }[];
  if (!columns.some((c) => c.name === "external_reference")) {
    db.exec(`ALTER TABLE spawn_keys ADD COLUMN external_reference TEXT`);
  }
}

/** Defensive migration: control-plane lease kind (orchestrator | stage_router). */
function migrateLeasesKind(db: DatabaseSync): void {
  const columns = db.prepare(`PRAGMA table_info(leases)`).all() as { name: string }[];
  if (!columns.some((c) => c.name === "kind")) {
    db.exec(`ALTER TABLE leases ADD COLUMN kind TEXT NOT NULL DEFAULT 'orchestrator'`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_leases_project_kind ON leases(project_id, kind)`);
}
