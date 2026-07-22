import type { PersonaId } from "./ids";
import type { WorkspaceMode } from "./ports/workspace-manager";

export type PersonaRole = "orchestrator" | "specialist";

/** Reasoning effort exposed to the underlying model/runtime. */
export type ThinkingLevel = "off" | "low" | "medium" | "high";

/** Model preference: a concrete model id, or "auto" for the runtime default. */
export type ModelPreference = string;

/** What artifacts this persona may produce and under what controls. */
export interface ArtifactPolicy {
  canCreate: boolean;
  requiresApproval?: boolean;
  allowedTypes?: string[];
}

/** Runtime execution constraints for spawned sessions. */
export interface RuntimePolicy {
  maxTurns?: number;
  timeoutMs?: number;
  allowTools?: boolean;
  autoCompact?: boolean;
}

/** Default workspace strategy and whether an isolated checkout is required. */
export interface WorkspacePolicy {
  defaultMode: WorkspaceMode;
  /** Writer personas must run inside an isolated Git worktree, never the shared checkout. */
  requiresIsolatedWorktree?: boolean;
}

/** Who this persona is permitted to exchange messages with. */
export interface CommunicationPermissions {
  canSpawn: boolean;
  canMessageAgents: boolean;
  canMessageOrchestrator: boolean;
  canMessageHuman: boolean;
  /**
   * Generic restriction on which counterpart roles this persona may message.
   * When present and non-empty, a specialist-to-specialist message is allowed
   * only when the recipient's role is one of these. `undefined`/empty means no
   * generic role restriction beyond the other §14.3 conditions. Carries
   * {@link PersonaRole} values only — never workboard-specific roles.
   */
  allowedRecipientRoles?: PersonaRole[];
}

export interface PersonaDefinition {
  id: PersonaId;
  version: string;
  name: string;
  role: PersonaRole;
  description: string;
  model?: ModelPreference;
  /** When true, the persona writes to the repository and therefore requires an isolated worktree. */
  writer?: boolean;
  systemPrompt?: string;
  thinking?: ThinkingLevel;
  tools?: string[];
  skills?: string[];
  extensions?: string[];
  artifactPolicy?: ArtifactPolicy;
  runtimePolicy?: RuntimePolicy;
  workspacePolicy?: WorkspacePolicy;
  communication?: CommunicationPermissions;
}
