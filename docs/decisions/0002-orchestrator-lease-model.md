# ADR 0002 — Orchestrator exclusivity via lease and fencing token

- Status: Accepted (Milestone 0); partially superseded by ADR 0006 (per-kind lease slots)

## Context

The blueprint requires exactly one active orchestrator per project, enforced by a
lease with a monotonically increasing **fencing token**. A stale orchestrator
process must be unable to issue accepted privileged commands after a replacement
acquires the lease.

## Decision

- `OrchestratorLease` is `{ leaseId, projectId, agentId, fencingToken, expiresAt }`.
- `OrchestratorLeaseService` owns all fencing logic:
  - first acquire in a project → token `1`;
  - re-acquire by the same holder → token `+1` (renew);
  - acquire while a valid lease is held by a *different* holder →
    `OrchestratorLeaseConflictError`;
  - acquire after the TTL expires → new lease with token `previous + 1`;
  - `validate(projectId, token)` returns true only when a non-expired lease exists
    whose `fencingToken === token`;
  - `release` / `renew` reject a non-matching token with `InvalidFencingTokenError`.
- For Milestone 0 the lease `agentId` represents the active orchestrator
  **holder** instance. The slice simulates a competing orchestrator by passing a
  distinct holder id, which exercises conflict detection and fencing. In later
  milestones the holder becomes the orchestrator's process/session identity while
  the logical orchestrator id (`<projectId>:orchestrator`) remains stable.

## Alternatives considered

- Existence-only check ("is there an orchestrator record?"). Rejected: does not
  prevent a stale process from acting after a replacement; fencing tokens are
  required by the blueprint and the acceptance tests.
- Per-command sequence numbers without a lease. Rejected: no single source of
  truth for "who is the current writer."

## Consequences

- Split-brain is prevented: old tokens are rejected by `validate`.
- The lease service is independently unit-tested for acquire / conflict / renew /
  expiry / fencing / release.
