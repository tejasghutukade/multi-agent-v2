import type { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

import type { ArtifactRecord, ArtifactStatus, ArtifactType } from "@contracts/artifacts";
import { sha256 } from "@contracts/hash";
import { parseAgentId, parseArtifactId, parseProjectId, parseRunId, parseTaskId } from "@contracts/ids";
import type { ArtifactStore, CleanArtifactsInput, CreateArtifactInput, MarkPartialInput, RecordArtifactInput } from "@contracts/ports/artifact-store";
import type { Clock } from "@contracts/ports/clock";

interface ArtifactRow {
  artifact_id: string;
  project_id: string;
  task_id: string;
  run_id: string | null;
  producer_agent_id: string;
  type: string;
  status: string;
  path: string | null;
  size: number | null;
  hash: string | null;
  created_at: string;
  updated_at: string;
}

function rowToArtifact(row: ArtifactRow): ArtifactRecord {
  const record: ArtifactRecord = {
    artifactId: parseArtifactId(row.artifact_id),
    projectId: parseProjectId(row.project_id),
    taskId: parseTaskId(row.task_id),
    producerAgentId: parseAgentId(row.producer_agent_id),
    type: row.type as ArtifactType,
    status: row.status as ArtifactStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.run_id !== null) record.runId = parseRunId(row.run_id);
  if (row.path !== null) record.path = row.path;
  if (row.size !== null) record.size = row.size;
  if (row.hash !== null) record.hash = row.hash;
  return record;
}

export class SqliteArtifactStore implements ArtifactStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly clock: Clock,
  ) {}

  async create(input: CreateArtifactInput): Promise<ArtifactRecord> {
    const now = this.clock.now();
    const record: ArtifactRecord = {
      artifactId: input.artifactId,
      projectId: input.projectId,
      taskId: input.taskId,
      producerAgentId: parseAgentId(input.producerAgentId),
      type: input.type as ArtifactType,
      status: "open",
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO artifacts (
          artifact_id, project_id, task_id, run_id, producer_agent_id, type, status,
          path, size, hash, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.artifactId,
        record.projectId,
        record.taskId,
        null,
        record.producerAgentId,
        record.type,
        record.status,
        null,
        null,
        null,
        record.createdAt,
        record.updatedAt,
      );
    return record;
  }

  async get(artifactId: ArtifactRecord["artifactId"]): Promise<ArtifactRecord | null> {
    const row = this.db
      .prepare(`SELECT * FROM artifacts WHERE artifact_id = ?`)
      .get(artifactId) as unknown as ArtifactRow | undefined;
    return row ? rowToArtifact(row) : null;
  }

  async listByTask(taskId: ArtifactRecord["taskId"]): Promise<ArtifactRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at ASC`)
      .all(taskId) as unknown as ArtifactRow[];
    return rows.map(rowToArtifact);
  }

  /** Record the on-disk path/size/hash the producing run left for an artifact. */
  async recordArtifact(input: RecordArtifactInput): Promise<ArtifactRecord> {
    const existing = await this.get(input.artifactId);
    if (!existing) throw new Error(`unknown artifact: ${input.artifactId}`);
    const content = readFileSync(input.path);
    const now = this.clock.now();
    this.db
      .prepare(
        `UPDATE artifacts SET run_id = ?, path = ?, size = ?, hash = ?, status = 'complete', updated_at = ?
         WHERE artifact_id = ?`,
      )
      .run(
        input.runId ?? null,
        input.path,
        input.size,
        sha256(content),
        now,
        input.artifactId,
      );
    return (await this.get(input.artifactId)) as ArtifactRecord;
  }

  /** Return all artifacts recorded for a task or run (the manifest). */
  async getManifest(selector: { taskId?: ArtifactRecord["taskId"]; runId?: ArtifactRecord["runId"] }): Promise<ArtifactRecord[]> {
    let rows: ArtifactRow[];
    if (selector.runId !== undefined) {
      rows = this.db
        .prepare(`SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at ASC`)
        .all(selector.runId) as unknown as ArtifactRow[];
    } else if (selector.taskId !== undefined) {
      rows = this.db
        .prepare(`SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at ASC`)
        .all(selector.taskId) as unknown as ArtifactRow[];
    } else {
      rows = this.db
        .prepare(`SELECT * FROM artifacts ORDER BY created_at ASC`)
        .all() as unknown as ArtifactRow[];
    }
    return rows.map(rowToArtifact);
  }

  /** Re-run reuse (M4-2): existing hash-bearing artifacts recorded for a task. */
  async findExisting(taskId: ArtifactRecord["taskId"]): Promise<ArtifactRecord[]> {
    return (await this.getManifest({ taskId })).filter((a) => typeof a.hash === "string");
  }

  /** Re-run reuse (M4-2): every expected type already recorded with a hash. */
  async hasArtifacts(
    taskId: ArtifactRecord["taskId"],
    expectedTypes?: ArtifactType[],
  ): Promise<boolean> {
    const existing = await this.findExisting(taskId);
    if (expectedTypes === undefined) return existing.length > 0;
    const present = new Set(existing.map((a) => a.type));
    return expectedTypes.every((type) => present.has(type));
  }

  /** Mark every artifact produced by a run 'partial' (retained, never auto-deleted). */
  async markPartial(input: MarkPartialInput): Promise<void> {
    this.db
      .prepare(`UPDATE artifacts SET status = 'partial', updated_at = ? WHERE run_id = ?`)
      .run(this.clock.now(), input.runId);
  }

  /** Explicitly remove the selected artifacts. Partial artifacts survive unless cleaned here. */
  async cleanArtifacts(input: CleanArtifactsInput): Promise<void> {
    if (input.runId !== undefined) {
      this.db.prepare(`DELETE FROM artifacts WHERE run_id = ?`).run(input.runId);
    } else if (input.taskId !== undefined) {
      this.db.prepare(`DELETE FROM artifacts WHERE task_id = ?`).run(input.taskId);
    }
  }
}
