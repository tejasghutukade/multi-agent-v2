import type { AgentId, PersonaId, ProjectId, TaskId } from "../ids";
import type { ExternalReference } from "./broker-client";
import type { WorkspaceMode } from "./workspace-manager";

/**
 * Durable idempotency record for specialist spawns. Backed by the `spawn_keys`
 * SQLite table so idempotency survives broker restarts. Reusing a key with
 * different request data MUST be rejected (see DuplicateSpawnRequestError).
 */
export interface SpawnRequestRecord {
  idempotencyKey: string;
  projectId: ProjectId;
  agentId: AgentId;
  persona: PersonaId;
  taskId: TaskId | null;
  workspaceMode: WorkspaceMode | null;
  createdAt: string;
  /** Opaque external correlation; carried for getSpawn / task.terminal (KTD8). */
  externalReference?: ExternalReference;
}

export interface SpawnRequestRepository {
  /**
   * Reserves the idempotency key. Returns the existing record if the key was
   * already used (the caller compares payloads to decide idempotent reuse vs.
   * rejection), or null if the key was freshly reserved.
   */
  reserve(request: SpawnRequestRecord): Promise<SpawnRequestRecord | null>;
  find(idempotencyKey: string): Promise<SpawnRequestRecord | null>;
  /**
   * Resolve the spawn record that created a given task, if any. Used to attach
   * correlation (idempotencyKey) to task retrieval. Returns null when no spawn
   * is associated with the task.
   */
  findByTaskId(taskId: TaskId): Promise<SpawnRequestRecord | null>;
  /**
   * Bind the effective task id onto an existing spawn_keys row after the broker
   * mints one (auto taskId path). Idempotent when the key already stores taskId.
   */
  bindTaskId(idempotencyKey: string, taskId: TaskId): Promise<void>;
  remove(idempotencyKey: string): Promise<void>;
}
