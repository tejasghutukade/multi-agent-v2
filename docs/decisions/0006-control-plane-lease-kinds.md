# ADR 0006 — Control-plane lease exclusivity is per kind

- Status: Accepted
- Supersedes (partially): ADR 0002 (single lease per project)

## Context

ADR 0002 established exactly one active orchestrator lease per project so a
stale process cannot issue privileged commands after takeover. Dual-router
product needs (MA2 orch + pi-workboard stage router) require both routers to
`requestSpawn` concurrently in the same project. Holding a single shared
orchestrator lease forced workboard and orch to take turns.

## Decision

- Lease exclusivity and fencing are keyed by `(projectId, kind)` where
  `kind` is `orchestrator | stage_router`.
- Each kind has its own fencing epoch and holder/instance binding.
- Same-kind concurrent acquire still throws `OrchestratorLeaseConflictError`.
- Different kinds may both be live: MA2 orch holds `orchestrator`; workboard
  holds `stage_router` via `acquireStageRouterLease`.
- Privilege split:
  - Both: `requestSpawn`, `requestRelease`, fenced `send`, workspace list/release
  - Orch only: `reconcile`, `recover`, `retryOrphanedTasks`

## Consequences

- Workboard no longer steals or blocks the MA2 orch lease.
- Brokers and clients must pass `kind` on auth (default `orchestrator` for
  legacy callers).
- SQLite `leases` rows carry a `kind` column; lookups use project + kind.
- ADR 0002 fencing semantics still apply **within** each slot.
