# ADR 0004 — Partial artifact labeling & retention (M4-4)

- Status: Accepted (Milestone 4, ticket WB-0014)
- Implements blueprint §25 (partial artifact remains discoverable) and §29 (forced
  release preserves partial artifacts / workspace / logs).

## Context

Before M4-4 an `ArtifactStatus` had no `partial` state and nothing defined retention.
An aborted or incomplete run's on-disk output could be silently lost, and a forced
release could delete in-progress work. The broker must be able to:

- label a run's artifacts `partial` when the run ends incomplete/aborted,
- keep those artifacts discoverable (never auto-deleted), and
- remove them only through an explicit `cleanArtifacts` call.

This document is the **preservation contract** that M5's kill sequencing must honor.

## Decision

### Status

- `ArtifactStatus` gains a `'partial'` member. It is a discoverable, retained state —
  never silently dropped.

### Marking

- On agent release, if the agent has an `activeRunId` (the run did not succeed), the
  broker calls `ArtifactStore.markPartial({ runId })` for that run. This covers both
  graceful releases of unsettled runs and forced releases that abort an active run.

### Retention policy (never auto-delete)

- Partial artifacts are **never** deleted automatically by the broker, orchestrator,
  or any release path.
- Explicitly-kept artifacts (anything not cleaned) are likewise retained.
- Removal requires an explicit `ArtifactStore.cleanArtifacts({ taskId? , runId? })`
  call — an opt-out, not a default.

### Forced-release preservation contract (for M5)

M5 owns the kill sequencing. When it invokes release, it MUST:

- preserve partial artifacts — never call `delete`/remove on an artifact whose status
  is `partial` (use `cleanArtifacts` only when the operator explicitly requests cleanup),
- preserve the worktree/workspace (M3-6 `preserveWorkspace`) so dirty/partial work
  remains on disk and discoverable,
- preserve run logs and diagnostics — do not purge them on abort.

In short: **forced release aborts the runtime and closes the pane, but must leave the
partial artifact, the dirty workspace, and the logs intact.** Only an explicit
`cleanArtifacts` removes partial artifacts.

## Contract surface

- `ArtifactStore` port:
  - `markPartial({ runId })` — label a run's artifacts `partial`.
  - `cleanArtifacts({ taskId?, runId? })` — explicit, opt-in removal.
- `ArtifactStatus` includes `'partial'`.

## References

- blueprint §25 — Forced release: partial artifact and dirty workspace remain discoverable.
- blueprint §29 — forced release preserves partial artifacts / workspace / logs.
- WB-0010 (M4-1 manifest) — provides `runId`-keyed artifact records this contract labels.
- WB-0007 (M3-6) — preserve/release workspace controls.
- WB-0014 (M4-4) — this ticket.
