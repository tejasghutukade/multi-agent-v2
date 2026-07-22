# ADR 0003 — Coverage scope

- Status: Accepted (Milestone 0)

## Context

The code-writing guidelines require a coverage gate (suggested 85% statements /
80% branches / 85% functions / 85% lines) and forbid untested application logic.
Blanket coverage over every file would penalize files that have no executable
logic to exercise.

## Decision

- Coverage is measured over `packages/broker-core/**/*.ts` only.
- Excluded from coverage: `packages/contracts/**` (a type/interface package — pure
  declarations, no runtime logic; the runtime pieces such as id parsing and message
  validation are exercised indirectly by broker-core tests),
  `**/infrastructure/in-memory/**` (test doubles — verified by the contract suites
  that consume them, but not part of application logic), and
  `**/test-support/**` (shared contract harnesses).
- The thresholds remain the guideline defaults (85/80/85/85).

## Alternatives considered

- Cover everything including `contracts`. Rejected: type-only modules report 0%,
  dragging the aggregate below threshold and giving a false signal about logic
  quality.
- Drop the coverage gate. Rejected: the guideline treats coverage as a guardrail
  against untested application logic.

## Consequences

- The gate meaningfully protects application logic (domain state machines, the
  lease service, the orchestrator service, composition) while not punishing types
  or test doubles.
- Each new real implementation (SQLite, cmux, Pi SDK) will be added behind its
  existing interface and covered by the same contract suite, staying inside the
  measured scope.
