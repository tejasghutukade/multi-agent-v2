export class DomainError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidIdentifierError extends DomainError {
  constructor(
    public readonly kind: string,
    detail: string,
  ) {
    super(`Invalid ${kind}: ${detail}`, "invalid_identifier");
  }
}

export class AgentNotFoundError extends DomainError {
  constructor(public readonly agentId: string) {
    super(`Agent not found: ${agentId}`, "agent_not_found");
  }
}

export class AgentAlreadyRegisteredError extends DomainError {
  constructor(public readonly agentId: string) {
    super(`Agent already registered: ${agentId}`, "agent_already_registered");
  }
}

export class OrchestratorLeaseConflictError extends DomainError {
  constructor(
    public readonly projectId: string,
    public readonly holderAgentId: string,
  ) {
    super(
      `Orchestrator lease conflict for project ${projectId}; held by ${holderAgentId}`,
      "orchestrator_lease_conflict",
    );
  }
}

export class OrchestratorLeaseExpiredError extends DomainError {
  constructor(public readonly leaseId: string) {
    super(`Orchestrator lease expired: ${leaseId}`, "orchestrator_lease_expired");
  }
}

export class OrchestratorLeaseNotHeldError extends DomainError {
  constructor(
    public readonly projectId: string,
    public readonly agentId: string,
  ) {
    super(
      `No valid orchestrator lease held for project ${projectId} by ${agentId}`,
      "orchestrator_lease_not_held",
    );
  }
}

export class InstanceMismatchError extends DomainError {
  constructor(
    public readonly leaseInstanceId: string,
    public readonly requestInstanceId: string,
  ) {
    super(
      `Lease instance mismatch: held by ${leaseInstanceId}, request from ${requestInstanceId}`,
      "lease_instance_mismatch",
    );
  }
}

export class DuplicateSpawnRequestError extends DomainError {
  constructor(
    public readonly idempotencyKey: string,
    public readonly reason: string,
  ) {
    super(
      `Duplicate spawn idempotency key ${idempotencyKey}: ${reason}`,
      "duplicate_spawn_request",
    );
  }
}

export class InvalidFencingTokenError extends DomainError {
  constructor(
    public readonly expected: number,
    public readonly received: number,
  ) {
    super(
      `Invalid fencing token: expected ${expected}, received ${received}`,
      "invalid_fencing_token",
    );
  }
}

export class PersonaNotFoundError extends DomainError {
  constructor(public readonly personaId: string) {
    super(`Persona not found: ${personaId}`, "persona_not_found");
  }
}

export class InvalidStateTransitionError extends DomainError {
  constructor(
    public readonly from: string,
    public readonly event: string,
  ) {
    super(`Invalid state transition: ${from} -> ${event}`, "invalid_state_transition");
  }
}

export class MessageDeliveryRejectedError extends DomainError {
  constructor(public readonly reason: string) {
    super(`Message delivery rejected: ${reason}`, "message_delivery_rejected");
  }
}

export class ControlPlaneViolationError extends DomainError {
  constructor(
    public readonly projectId: string,
    public readonly agentId: string,
    public readonly reason: string,
  ) {
    super(
      `Control-plane privilege violation by ${agentId} in ${projectId}: ${reason} (§21)`,
      "control_plane_violation",
    );
  }
}

export class MessageValidationError extends DomainError {
  constructor(public readonly reason: string) {
    super(`Message validation failed: ${reason}`, "message_validation");
  }
}

export class SpawnFailedError extends DomainError {
  constructor(
    public readonly phase: string,
    public readonly underlying: Error,
  ) {
    super(`Spawn failed at phase '${phase}': ${underlying.message}`, "spawn_failed");
  }
}

export class AgentNotSettledError extends DomainError {
  constructor(public readonly agentId: string) {
    super(
      `Agent ${agentId} did not reach a settled state before release timeout`,
      "agent_not_settled",
    );
  }
}

export class WriterAgentRequiresWorktreeError extends DomainError {
  constructor(public readonly personaId: string) {
    super(
      `Persona ${personaId} is a writer and requires an isolated worktree; shared-checkout writes are disabled`,
      "writer_requires_worktree",
    );
  }
}

/** M5-3 (§20.2): a reconnect presented a credential that does not match the stored one. */
export class ReconnectCredentialError extends DomainError {
  constructor(public readonly agentId: string) {
    super(
      `Reconnect credential mismatch for agent ${agentId} (§20.2 agent reconnect)`,
      "reconnect_credential_mismatch",
    );
  }
}

/** M5-3 (§20.2): a reconnect was attempted for an agent that is not in the `disconnected` state. */
export class AgentNotDisconnectedError extends DomainError {
  constructor(
    public readonly agentId: string,
    public readonly status: string,
  ) {
    super(
      `Agent ${agentId} cannot reconnect from status '${status}' (must be 'disconnected', §20.2)`,
      "agent_not_disconnected",
    );
  }
}

/** M5-3 (§20.2): a reconnect referenced a previous connection ID that the broker does not recognize. */
export class UnknownConnectionError extends DomainError {
  constructor(
    public readonly agentId: string,
    public readonly connectionId: string,
  ) {
    super(
      `Reconnect referenced unknown previous connection '${connectionId}' for agent ${agentId}`,
      "unknown_connection",
    );
  }
}

export class WorkspacePolicyViolationError extends DomainError {
  constructor(
    public readonly personaId: string,
    public readonly requestedMode: string,
    public readonly reason: string,
  ) {
    super(
      `Workspace policy violation for persona ${personaId}: ${reason} (requested mode '${requestedMode}')`,
      "workspace_policy_violation",
    );
  }
}

/** M4-3: a released agent's expected deliverables were missing or empty on disk. */
export class ArtifactVerificationError extends DomainError {
  constructor(
    public readonly taskId: string,
    public readonly reason: string,
    public readonly detail: { missing: string[]; empty: string[] },
  ) {
    super(
      `Artifact verification failed for task ${taskId}: ${reason}`,
      "artifact_verification_failed",
    );
  }
}

/**
 * M4-5: an agent attempted to record an artifact written outside its own
 * per-project artifact directory. The write is rejected (never silently
 * swallowed) and audit-logged as a violation of blueprint §27.
 */
export class ArtifactScopeViolationError extends DomainError {
  constructor(
    public readonly projectId: string,
    public readonly artifactRoot: string,
    public readonly attemptedPath: string,
  ) {
    super(
      `Artifact write out of scope for project ${projectId}: '${attemptedPath}' is not under '${artifactRoot}' (blueprint §27)`,
      "artifact_scope_violation",
    );
  }
}

/**
 * M6R-4: a run-result publication was attempted by a non-agent principal
 * (only a connected specialist may publish a result for its own active run).
 */
export class UnauthorizedRunResultError extends DomainError {
  constructor(public readonly reason: string) {
    super(`Unauthorized run result publication: ${reason}`, "unauthorized_run_result");
  }
}

/**
 * M6R-4: a run-result publication was attempted by an agent with no active
 * run (the broker can only persist a result for a run it is tracking).
 */
export class NoActiveRunError extends DomainError {
  constructor(public readonly agentId: string) {
    super(`Agent ${agentId} has no active run to publish a result for`, "no_active_run");
  }
}

/**
 * M6R-4: the agent-supplied run-result payload failed validation (e.g. empty
 * summary or an outcome outside the generic core enum).
 */
export class InvalidRunResultError extends DomainError {
  constructor(public readonly reason: string) {
    super(`Invalid run result: ${reason}`, "invalid_run_result");
  }
}
