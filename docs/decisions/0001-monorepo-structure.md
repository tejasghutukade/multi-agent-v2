# ADR 0001 — Monorepo structure and package split

- Status: Accepted (Milestone 0)

## Context

The blueprint proposes a `packages/` monorepo (contracts, broker-core, runtime,
cmux, personas, artifacts, pi-extension, broker-transport-unix, persistence-sqlite)
and the code-writing guidelines describe a `broker/` layout with
`domain / application / ports / infrastructure / presentation`. Milestone 0 needs the
smallest slice that still honors both: shared contracts, state machines, core
interfaces, in-memory fakes, and one vertical slice.

## Decision

For Milestone 0 use exactly two packages:

- `packages/contracts` — all shared domain types, branded ids, errors, lifecycle
  event names, and the port *interfaces* (no implementation).
- `packages/broker-core` — `domain` (state machines), `application` (use-case
  services), `infrastructure/in-memory` (test doubles + the in-memory broker), and
  `composition` (the single composition root). Future packages (runtime, cmux,
  personas, artifacts, pi-extension, persistence-sqlite, broker-transport-unix) are
  added in later milestones behind the already-defined interfaces.

Path aliases (`@contracts`, `@broker-core`) and vitest aliases are configured so
cross-package imports stay explicit.

## Alternatives considered

- Implement the full blueprint package tree now. Rejected: premature; the interfaces
  are enough to prove the slice, and real integrations (SQLite, cmux, Pi SDK) belong
  in later milestones behind these same interfaces.
- Put interfaces inside `broker-core/ports` only and keep domain types there too.
  Rejected: the contract package must be importable by every other package without
  creating a dependency cycle, so interfaces live in `contracts/ports`.

## Consequences

- `contracts` may not depend on any implementation package (enforced by
  dependency-cruiser).
- Application code depends on interfaces, never on concrete infrastructure
  (enforced by dependency-cruiser as a warning).
- Wiring happens only in `composition/composition-root.ts`.
