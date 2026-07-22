import type { SessionId, AgentId, PersonaId, ProjectId, TaskId, RunId, WorkspaceId, SurfaceId } from "../ids";
import type { ThinkingLevel } from "../persona";
import type { WorkspaceMode } from "./workspace-manager";
import type { ExternalReference } from "./broker-client";

/** Generic per-tenant resource limits applied to a spawned runtime (M6R-1). */
export interface ResourcePolicy {
  /** Rough wall-clock ceiling for the run, in milliseconds. */
  maxRuntimeMs?: number;
  /** Optional hard cap on concurrent tool invocations for the agent. */
  maxConcurrentTools?: number;
  /** Optional memory ceiling hint (bytes) for the spawned process. */
  maxMemoryBytes?: number;
}

/**
 * The resolved workspace the runtime launches into, derived from the
 * WorkspaceManager handle. Generic: never carries workboard/ticket vocabulary.
 */
export interface ResolvedWorkspace {
  workspaceId: WorkspaceId;
  mode: WorkspaceMode;
  path: string;
  readOnly: boolean;
}

export type RuntimeDeliveryMode = "steer" | "followUp" | "nextTurn";

export interface RuntimeDelivery {
  sessionId: SessionId;
  messageId: string;
  text: string;
  requestedMode: RuntimeDeliveryMode;
}

export interface RuntimeHandle {
  sessionId: SessionId;
}

export interface RuntimeEvent {
  sessionId: SessionId;
  type: string;
  payload: Record<string, unknown>;
}

export type RuntimeEventHandler = (event: RuntimeEvent) => void;
export type Unsubscribe = () => void;

/** Information needed to restore a previously-paused session. */
export interface SessionRestore {
  sessionId: SessionId;
  lastCheckpoint?: string;
}

/**
 * The complete, resolved launch configuration handed to the runtime when
 * spawning a specialist. The broker resolves persona + task into this before
 * calling `launch`, so the runtime adapter never re-derives policy.
 */
export interface ResolvedLaunchConfig {
  agentId: AgentId;
  personaId: PersonaId;
  projectId: ProjectId;
  /** The task this spawn fulfils (if any). Generic correlation key, not workboard-specific. */
  taskId?: TaskId;
  /** The active run the spawned agent begins. Nullable so one-shot spawns may omit it. */
  runId?: RunId | null;
  initialTask?: { title: string; description: string };
  systemPrompt?: string;
  cwd?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  tools?: string[];
  skills?: string[];
  extensions?: string[];
  /**
   * Absolute path to the specialist connector extension (file or package dir).
   * Prefer this over deriving from brokerSocketPath layout.
   */
  connectorExtensionPath?: string;
  /** Resolved workspace the agent runs in (path, mode, read-only flag). */
  workspace?: ResolvedWorkspace;
  /** Optional per-tenant resource limits for the spawned runtime. */
  resourcePolicies?: ResourcePolicy;
  /** Structured external correlation reference (reuses WB-0036 ExternalReference). */
  externalReference?: ExternalReference;
  /** Opaque token the child uses to register with the broker. */
  brokerRegistrationToken?: string;
  /** Socket path the spawned agent connects to in order to reach the broker. */
  brokerSocketPath?: string;
  /**
   * The terminal surface allocated for this agent at spawn time. The live runtime
   * launches the Pi session inside this surface so the specialist never shares
   * the orchestrator's TTY.
   */
  surfaceId?: SurfaceId;
  sessionRestore?: SessionRestore;
  /** Whether the spawned agent is persistent (reusable across turns). The
   *  child connector settles on task completion only for persistent agents;
   *  one-shot agents stay ready until an explicit release (M5 lifecycle). */
  persistent?: boolean;
}

export interface PiRuntimeAdapter {
  launch(input: ResolvedLaunchConfig): Promise<RuntimeHandle>;
  deliver(input: RuntimeDelivery): Promise<void>;
  /**
   * Forced/kill-signal teardown (blueprint §9.1 / §17.3 `abort`). Unlike
   * {@link PiRuntimeAdapter.shutdown} (graceful), abort must terminate the
   * runtime immediately without waiting for it to settle.
   */
  abort(sessionId: SessionId): Promise<void>;
  shutdown(sessionId: SessionId): Promise<void>;
  subscribe(handler: RuntimeEventHandler): Unsubscribe;
  /**
   * M5-5 (§8.6): list the runtime sessions (Pi processes) currently alive,
   * as far as the runtime adapter knows. The Reconciler compares these against
   * the registered agents to detect orphan Pi processes whose agent has
   * terminated or vanished (condition 4).
   */
  listSessions(): Promise<SessionId[]>;
}
