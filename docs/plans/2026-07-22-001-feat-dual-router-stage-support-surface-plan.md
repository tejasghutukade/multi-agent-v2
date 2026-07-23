---
title: Dual-Router Stage Support Surface - Plan
type: feat
date: 2026-07-22
topic: dual-router-stage-support-surface
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: ce-brainstorm
execution: code
revises_product_authority: docs/plans/2026-07-21-001-feat-multi-stage-pipeline-bundle-handoffs-plan.md
product_contract_preservation: Product Contract unchanged
---

# Dual-Router Stage Support Surface - Plan

## Goal Capsule

**Objective:** Make multi-agent-v2 a reliable stage-execution surface for ticket-sized work: one specialist per stage, bundle handoffs, and completion signals an external workboard router can consume — while keeping the built-in orchestrator a full multi-agent router for users who never use a board.

**Product authority:** Product Contract below. This document revises product authority of `docs/plans/2026-07-21-001-feat-multi-stage-pipeline-bundle-handoffs-plan.md` (orch-centric pipeline v1). That plan remains historical mechanical inventory only; this file is the sole implementation-ready authority.

**Open blockers:** None.

**Stop conditions:** Do not integrate pi-workboard into this repo. Do not add broker-native ticket/column vocabulary. Do not make MA2 the owner of ticket-type pipelines.

---

## Product Contract

### Summary

Ship a shared stage-execution support surface (bundles, structured publish, notify payload, within-stage resume, correlatable completion) that pi-workboard can drive as one-persona-per-ticket-stage routing, while the orchestrator remains a first-class multi-agent router — including orch-owned cross-stage rework — for no-board use.

### Problem Frame

The earlier pipeline plan treated a “piece of work” as an orch-planned scout → worker → reviewer job with orch-owned send-back. Intended daily use is different: small tickets on a Jira-style board, each column/persona assignment is one stage, and a workboard-side manager advances tickets by type. Without a clear dual-router contract, MA2 either absorbs ticket workflow (coupling two projects) or stays orch-only and fails to support the board path cleanly.

### Key Decisions

- **Ticket stage = one persona run (v1)** — board columns map to single specialist assignments; one persona walking multiple steps is deferred. (session-settled: user-directed — chosen over full pipeline-inside-each-ticket and per-type either/or for v1)
- **Workboard owns ticket advance and cross-stage send-back** — MA2 does not own ticket-type pipelines or column moves. (session-settled: user-approved — chosen over MA2 stage machine and a third router service: keep projects separate)
- **Dual routers on one execution surface** — support surface is shared; orch stays first-class for no-board multi-agent use, not a throwaway demo. (session-settled: user-approved — chosen over “orch demo only” and over hard-dropping orch multi-stage)
- **Path-specific cross-stage rework** — board path: structured needs-prior-stage signal + board move; no-board orch path: persistent `send_task` rework loops as in the prior pipeline plan. (session-settled: user-directed — chosen over one rule everywhere and deferring orch rework)
- **v1 support surface includes completion for external routers** — structured publish, notify with data/artifactIds, within-stage follow-up runs, persona bundle prompts, and a correlatable completion signal (subscribe/events or terminal with opaque external correlation). (session-settled: user-directed — #4 restored after auto-manager dependency was surfaced)
- **Broker stays generic** — no ticketId/stage/column types in core enums; workboard-specific payload travels in opaque `data` / `externalReference`. Aligns with existing contracts.

### Actors

- A1. Human user — creates goals/tickets; may use board, orch-only, or both over time.
- A2. Orchestrator (no-board router) — plans multi-agent jobs, spawns/routes specialists, owns cross-stage rework on the no-board path.
- A3. Workboard stage router (external) — owns ticket types, columns, auto-advance, and board send-back; calls MA2 to run stages.
- A4. Stage specialist — one persona per assignment (e.g. refine, worker, reviewer); publishes a bundle when the stage is done or signals needs-prior-stage / orch rework as appropriate.
- A5. multi-agent-v2 runtime (broker + connector + personas) — executes stages, persists runs/artifacts, emits notifies and completion signals; does not interpret board columns.

### Key Flows

```mermaid
flowchart LR
  subgraph boardPath [Board path]
    T[Ticket] --> WBR[Workboard router]
    WBR -->|spawn / send_task| MA2[MA2 stage run]
    MA2 -->|bundle + completion| WBR
    WBR -->|advance or send-back| T
  end
  subgraph orchPath [No-board path]
    U[User goal] --> Orch[Orchestrator]
    Orch -->|spawn / send_task| MA2b[MA2 stage run]
    MA2b -->|bundle + notify| Orch
    Orch -->|advance or orch rework| MA2b
  end
```

- F1. Board happy path
  - **Trigger:** Ticket enters a stage column for a persona.
  - **Actors:** A3, A4, A5
  - **Steps:** Router assigns/spawns that persona with opaque external correlation; specialist publishes completed bundle; runtime emits correlatable completion; router advances ticket to next predefined stage.
  - **Covered by:** R1, R2, R5, R6, R8, R11

- F2. Board cross-stage send-back
  - **Trigger:** Downstream specialist finds upstream bundle insufficient.
  - **Actors:** A3, A4, A5
  - **Steps:** Specialist publishes structured needs-prior-stage signal (not orch hold-and-resume); runtime surfaces it on notify/completion; router moves ticket to earlier column and assigns that persona again.
  - **Covered by:** R3, R7, R8, R11

- F3. No-board orch multi-stage + rework
  - **Trigger:** User runs multi-agent work without a board.
  - **Actors:** A1, A2, A4, A5
  - **Steps:** Orch plans and advances specialists; on `partial` + orch rework signal, orch `send_task`s upstream and keeps downstream alive to resume (prior pipeline behavior).
  - **Covered by:** R4, R5, R6, R9

- F4. Within-stage resume (both paths)
  - **Trigger:** Same persona, same stage needs another publish after idle.
  - **Actors:** A2 or A3, A4, A5
  - **Steps:** Router `send_task`s idle persistent agent; runtime allows a new publish (follow-up run); no board column change required.
  - **Covered by:** R10

### Requirements

**Product shape**

- R1. MA2 SHALL treat a ticket stage assignment as one persona execution for v1 board-oriented use, without requiring a full multi-persona pipeline inside that assignment.
- R2. MA2 SHALL NOT own ticket-type pipelines, column names, or auto-advance rules; those remain external (workboard).
- R3. On the board path, cross-stage send-back SHALL be expressible as a structured publish signal for an earlier stage, without requiring MA2 to hold and resume a downstream agent across board columns.
- R4. On the no-board path, the orchestrator MAY own multi-stage advancement and persistent cross-stage rework loops.
- R5. Both routers SHALL use the same stage-execution surface for spawn/send, artifact bundles, and structured publish.

**Support surface**

- R6. Specialists SHALL be able to publish a stage bundle: registered artifacts plus summary, with optional structured stage-complete metadata.
- R7. Documented structured publish kinds SHALL cover at least: stage-complete (or equivalent), needs-prior-stage (board send-back), and orch rework-requested (no-board path) — without introducing workboard vocabulary into broker enums.
- R8. Run-result notification to consumers SHALL include structured `data` and `artifactIds` when present so routers need not re-derive them from free text alone.
- R9. Orch inbound formatting and prompts SHALL remain capable of multi-stage choreography and orch rework on the no-board path.
- R10. When an idle persistent specialist that already published receives a follow-up task, MA2 SHALL allow another publish for that within-stage continuation.
- R11. An external router SHALL be able to correlate a finished stage run to its external entity via opaque external correlation and observe completion without scraping internal logs (subscribe/events and/or terminal completion carrying that correlation).
- R12. Pipeline specialist personas SHALL instruct bundle registration and correct publish shapes for stage-complete and send-back/rework signals.

**Verification**

- R13. Regression coverage SHALL demonstrate (a) no-board orch multi-stage with at least one orch rework resume, and (b) support-surface signals sufficient for an external router to detect stage completion and a needs-prior-stage publish (board integration itself remains out of repo).

### Acceptance Examples

- AE1. Board-oriented stage complete
  - **Covers R1, R6, R8, R11.**
  - **Given** an external router spawned a single persona stage with opaque external correlation,
  - **When** the specialist publishes completed with artifactIds and stage-complete data,
  - **Then** notify/completion carries data, artifactIds, and correlation so the router can advance without MA2 knowing columns.

- AE2. Board send-back signal
  - **Covers R3, R7.**
  - **Given** a downstream stage run is live,
  - **When** the specialist publishes needs-prior-stage with target and feedback,
  - **Then** MA2 does not require orch-style hold-and-resume across stages; the signal is visible to the external router.

- AE3. No-board orch rework
  - **Covers R4, R9, R10.**
  - **Given** orch is running a multi-stage job without a board,
  - **When** a downstream specialist publishes orch rework-requested,
  - **Then** orch can task upstream and resume the same downstream agent after upstream re-publishes.

### Success Criteria

- SC1. A planner can re-cut the prior pipeline implementation plan against this contract without inventing ticket ownership in MA2.
- SC2. Board path and no-board path share publish/bundle/notify mechanics; only advancement/rework ownership differs.
- SC3. An external router can detect stage completion and needs-prior-stage using documented signals and correlation, without importing pi-workboard into this repo.

### Scope Boundaries

**In v1**

- Shared support surface: bundles, structured publish kinds, notify payload, within-stage follow-up runs, correlatable completion, persona prompts.
- Orch multi-stage + orch rework retained as first-class no-board capability.
- Requirements-level dual-router product contract; implementation enrichment via planning.

**Deferred for later**

- One persona performing multiple steps within a single assignment.
- Integrating or vendoring pi-workboard in this repo.
- Broker-enforced artifact input/output contracts / full scheduler.
- Human approval gates as MA2 primitives (board columns may represent them externally).
- Hardening `getSpawn`/persistence gaps for external correlation beyond what R11 needs (planning chooses minimal path).

**Outside this product's identity**

- MA2 as the system of record for ticket boards, WIP limits, or ticket-type workflow templates.

### Dependencies / Assumptions

- Existing generic `RunResult` / `ExternalReference` / event subscription contracts remain the extension points; workboard-specific values stay in opaque payloads.
- pi-workboard (separate project) will implement ticket-type pipelines and the auto-advance manager consuming MA2 signals.
- Completion signaling for external routers is incomplete today relative to docs/readiness; v1 must close the gap enough for R11 (confirmed incomplete: terminal correlation and StageResult-style stage completion).
- Prior plan `docs/plans/2026-07-21-001-feat-multi-stage-pipeline-bundle-handoffs-plan.md` remains a useful mechanical inventory but is no longer sole product authority.

### Outstanding Questions

**Resolved in Planning**

- Workspace continuity: orch path keeps one shared workspace across stages via `attachWorkspaceId` + `preserveWorkspace`; board path leaves continuity to the external router using the same attach/preserve APIs (no new MA2 ticket-workspace primitive).
- Documented `data.kind` names: `stage-manifest` (stage-complete metadata), `rework-requested` (no-board orch send-back), `needs-prior-stage` (board send-back). No workboard vocabulary in broker enums.
- Minimal R11 mechanism: persist and return opaque `externalReference`; populate `task.terminal` when the task terminals; document subscribe + run-result / `release.result_published` → `getRunResult` for persistent agents that publish without immediately terminaling the task. No new StageResult type.

**Deferred (non-blocking)**

- Whether board-path stage agents default to temporary vs persistent lifetimes (router choice; both must work with R10/R11).
- Exact soft rework-cap UX copy in orch prompt beyond the prior plan’s 3-round edge cap (keep as prompt convention).

### Sources / Research

- `docs/plans/2026-07-21-001-feat-multi-stage-pipeline-bundle-handoffs-plan.md` — prior orch-centric pipeline product + mechanical units (re-cut here).
- `docs/explainers/pipeline-bundle-handoffs.html` — plain-language prior mental model.
- `packages/contracts/src/runs.ts` — generic RunResult; workboard values in `data`.
- `packages/contracts/src/ports/broker-client.ts` — ExternalReference; subscribe/getEvents; getSpawn.externalRef.
- `packages/contracts/src/events.ts` — TaskTerminalEvent already accepts optional externalReference; broker does not populate it today.
- `packages/broker-core/src/application/broker.ts` — deliverRunResultNotify omits data/artifactIds; getSpawn returns externalRef: null; SpawnRequestRecord lacks externalReference persistence.
- `pi-workboard-readiness-report.md` — workboard owns ticket/stage machine; MA2 must not invent ticketId.
- `docs/getting-started.html` — M7-3 task.terminal marked incomplete for external use relative to correlation.

---

## Planning Contract

### Key Technical Decisions

- KTD1. Prompt choreography + documented `RunResult.data` conventions — v1 delivers dual-router behavior via connector/persona/orch prompts and shared data kinds, not a broker scheduler or ticket state machine. (carried from prior pipeline plan; dual-router-compatible)
- KTD2. Three documented publish kinds, path-specific routing — `stage-manifest` on `completed`; `rework-requested` is the sole signal that no-board orch auto-send-backs on; `needs-prior-stage` is the sole structured board send-back signal (external router moves columns; MA2 does not hold-and-resume across board stages). Bare `partial` without one of those kinds is not auto send-back on either path.
- KTD3. Soft orch rework cap of 3 rounds per pipeline edge — no-board orch only; board path has no MA2 rework cap (board owns loops). (carried from prior plan for F3)
- KTD4. Minimal `stage-manifest` fields per persona — scout: `keyPaths`, `openQuestions`; worker: `decisions`, `blockers`; reviewer: `openQuestions`. All use `kind: "stage-manifest"`.
- KTD5. Surface `data` and `artifactIds` on `run_result_notify` — extend `deliverRunResultNotify` body text and metadata so orch and any notify consumer can route without polling `get_task_status`.
- KTD6. Follow-up run minting for idle persistent specialists — when any router `send`s an idle persistent agent whose current run already has a published result, broker mints a new `activeRunId` so within-stage republish works (R10 / AE3).
- KTD7. Connector exposes `data` on `agent_publish_result` — required for specialists to emit structured kinds.
- KTD8. Correlatable completion without StageResult — persist `SpawnRequest.externalReference` on the spawn record; return it from `getSpawn`; include it on `task.terminal` when known; document external recipe: subscribe for `task.terminal` and/or `release.result_published` (and related run events), correlate via `externalReference` / spawn key, then `getRunResult` for `data` + `artifactIds`. Persistent agents that publish without releasing still complete a stage via run-result observability; task.terminal alone is not the only path.
- KTD9. Workspace continuity split by router — no-board orch: one shared workspace across stages (`attachWorkspaceId`, preserve until job done). Board path: external router chooses attach/preserve per ticket policy; MA2 adds no ticket-scoped workspace type.
- KTD10. Prior July 21 plan is inventory only — do not enrich or execute that file; re-cut its units into U1–U8 here.

### High-Level Technical Design

```mermaid
flowchart TB
  subgraph routers [Routers]
    Orch[Built-in orchestrator]
    Board[External workboard router]
  end

  subgraph surface [Shared stage-execution surface]
    Spawn[spawn / send_task]
    Pub[publishRunResult + data kinds]
    Notify[run_result_notify with data/artifactIds]
    Follow[follow-up run mint]
    Corr[externalReference on spawn / terminal / getSpawn]
    Events[subscribe / getEvents]
  end

  Orch -->|no-board advance + rework-requested loops| Spawn
  Board -->|ticket stage assign + needs-prior-stage moves| Spawn
  Spawn --> Pub
  Pub --> Notify
  Pub --> Events
  Notify --> Orch
  Events --> Board
  Corr --> Board
  Follow --> Pub
```

**Signal ownership**

| Signal | Who acts |
|---|---|
| `completed` + `stage-manifest` | Both routers: advance to next stage / next persona |
| `partial` + `rework-requested` | No-board orch only: `send_task` upstream; hold downstream |
| `partial` + `needs-prior-stage` | External board router only: move ticket to earlier column; no MA2 hold-and-resume |
| Idle persistent + `send_task` after prior publish | Broker: mint follow-up run (both routers) |

### Assumptions

- External workboard will pass `externalReference` on spawn and consume subscribe/getEvents + getRunResult; MA2 does not call into pi-workboard.
- LLM orch and specialists follow prompt conventions well enough for the no-board oracle after tuning.
- Follow-up run minting reuses the same `activeTaskId` unless tests force a new task record.
- `targetStage` / `targetPersona` values in structured data are persona ids matching `packages/multi-agent-v2/personas/`, not board column names.

### Implementation sequencing

1. Shared data kinds + type guards (U1)
2. Broker notify payload + follow-up run + externalReference persistence/completion (U2, U3, U7) — can land in parallel after U1 where files do not conflict
3. Connector `data` (U4)
4. Orch inbound + prompts (U5) and specialist personas (U6)
5. Dual-router oracle docs (U8)

### System-Wide Impact

- **Orchestrator inbound path** — every `run_result_notify` gains structured fields; orch prompt must ignore `needs-prior-stage` for auto send-back (board-only signal).
- **Broker send path** — follow-up run minting must not break non-pipeline `send_task`.
- **Spawn persistence** — `SpawnRequestRecord` / `spawn_keys` schema gains opaque externalReference storage for R11.
- **Persona dist** — YAML changes require `npm run build:extension` so `dist/personas` updates.
- **No scheduler** — `TaskReadinessEvaluator` / `dependsOn` remain unused.

### Risks & Dependencies

| Risk | Mitigation |
|---|---|
| Orch treats `needs-prior-stage` like rework | Explicit orch prompt: only `rework-requested` triggers send-back; unit test on inject footer |
| External router misses completion on persistent agents | Document run-result / `release.result_published` path; tests for getSpawn + terminal correlation |
| Follow-up run breaks one-result-per-run invariants | Dedicated follow-up-run tests; no mint unless idle+persistent+prior result |
| Unlimited no-board rework loops | KTD3 soft cap in orch prompt |
| Drift back to July 21 orch-only authority | KTD10; Goal Capsule product authority points here |

### Deferred to Follow-Up Work

- Explicit mark/`superseded_by` frontmatter on the July 21 plan file (optional housekeeping; not required to implement).
- Full SQLite migration polish beyond minimal externalReference column if persistence layer needs a broader spawn-record redesign.
- Board-default lifetime policy helpers (temporary vs persistent presets) as MA2 convenience APIs.

---

## Implementation Units

### U1. Shared run-result data types

**Goal:** Define documented `stage-manifest`, `rework-requested`, and `needs-prior-stage` shapes with type guards shared by broker, connector, and inject paths.

**Requirements:** R6, R7, R12, KTD2, KTD4

**Dependencies:** none

**Files:**
- `packages/contracts/src/wire/run-result-data.ts` (create)
- `packages/contracts/src/wire/run-result-data.test.ts` (create)
- `packages/contracts/src/index.ts` (export)

**Approach:** Add types and `isStageManifest` / `isReworkRequested` / `isNeedsPriorStage` helpers. Documentation-only shapes — no broker validation of `data`. `needs-prior-stage` carries a prior-persona target + feedback without workboard words (e.g. `targetPersona`, `feedback`); `rework-requested` keeps prior-plan `targetStage` + `feedback` for orch compatibility.

**Patterns to follow:** `packages/contracts/src/wire/agent-message-wire.ts`

**Test scenarios:**
- `isReworkRequested` true for valid rework payload; false for `stage-manifest` / `needs-prior-stage`
- `isNeedsPriorStage` true for valid board send-back payload; false for `rework-requested`
- `isStageManifest` accepts minimal scout manifest with only `keyPaths`

**Verification:** contracts wire tests pass; kinds exported from package entry.

---

### U2. Broker notify payload carries structured result fields

**Goal:** Include `artifactIds` and `data` in `run_result_notify` body text and metadata.

**Requirements:** R8, R9, KTD5, SC2, AE1

**Dependencies:** U1

**Files:**
- `packages/broker-core/src/application/broker.ts` (`deliverRunResultNotify`)
- `packages/broker-core/src/application/run-result-publish.test.ts` (extend)

**Approach:** When present, append `artifactIds:` and `data:` JSON lines to notify `body.text` and mirror into `metadata`. Omit keys when absent so existing notify consumers stay compatible.

**Execution note:** Add a failing unit test asserting notify metadata includes `data` before changing broker.

**Test scenarios:**
- Publish with `data.kind = "rework-requested"` → notify metadata contains serialized `data`
- Publish with `data.kind = "needs-prior-stage"` → notify metadata contains serialized `data`
- Publish with `artifactIds` → notify includes them
- Publish without `data` → optional fields omitted

**Verification:** broker run-result notify assertions green.

---

### U3. Follow-up run minting on persistent specialist resume

**Goal:** Allow an idle persistent specialist that already published to publish again after `send_task` (within-stage for both routers; also enables no-board orch rework resume).

**Requirements:** R10, R4, AE3, KTD6

**Dependencies:** none (file-independent of U1; sequence after or beside U2)

**Files:**
- `packages/broker-core/src/application/broker.ts` (`send` path)
- `packages/broker-core/src/infrastructure/task/materialize-follow-up-run.ts` (create, or colocate helper)
- `packages/broker-core/src/application/follow-up-run.test.ts` (create)

**Approach:** Before delivering a `send` to the recipient: if agent is `idle`, `persistent`, and `activeRunId` already has a terminal `RunResult`, mint a new `activeRunId`, emit run-started audit, update agent record. Do not mint for busy, non-persistent, or never-published agents.

**Patterns to follow:** `packages/broker-core/src/infrastructure/task/materialize-initial-task.ts`

**Test scenarios:**
- Idle persistent agent with completed run + instruction → new `activeRunId`; second `publishRunResult` succeeds
- Busy agent + send → no mint
- Temporary agent + send → no mint
- Covers AE3. upstream re-publish / downstream resume mechanics at broker layer

**Verification:** follow-up-run tests pass; existing run-result publish tests unaffected.

---

### U4. Connector `data` parameter on publish

**Goal:** Specialists can attach structured publish payloads when calling `agent_publish_result`.

**Requirements:** R6, R7, R12, KTD7

**Dependencies:** U1

**Files:**
- `packages/multi-agent-v2/src/connector/index.ts`
- `packages/multi-agent-v2/src/connector/specialist-system-prompt.ts` (brief mention of structured `data` kinds)

**Approach:** Add optional `data` object to tool schema; forward to `publishRunResult`. Extend prompt guidelines with JSON examples for `stage-manifest`, `rework-requested`, and `needs-prior-stage`.

**Test scenarios:**
- Test expectation: none as a dedicated connector harness — covered by broker publish tests plus U8 oracle; add a lightweight unit test only if an existing connector test harness is already present and cheap to extend

**Verification:** extension builds; `data` reaches broker publish path in at least one automated or oracle path.

---

### U5. Orchestrator inbound formatting and no-board pipeline prompt

**Goal:** Orch sees structured payloads and performs no-board multi-stage + `rework-requested` loops; does not treat `needs-prior-stage` as orch send-back.

**Requirements:** R4, R9, R12, F3, AE3, KTD2, KTD3, KTD9

**Dependencies:** U1, U2

**Files:**
- `packages/multi-agent-v2/src/inject-agent-message.ts`
- `packages/multi-agent-v2/src/inject-agent-message.test.ts`
- `packages/multi-agent-v2/src/orch-system-prompt.ts`
- `packages/multi-agent-v2/personas/orchestrator.yaml` (abbreviated mirror)

**Approach:**
- Extend `formatInboundAgentMessage` to render `artifactIds` and `data`.
- When `isReworkRequested(data)`, append orch rework footer (`send_task` target, do not advance/release publisher).
- When `isNeedsPriorStage(data)`, render data clearly but append an explicit non-action footer for orch (board owns send-back) so the model does not invent hold-and-resume.
- Add no-board pipeline section: stage order, `persistent=true`, shared workspace attach/preserve, 3-round edge cap, allowed rework edges.

**Test scenarios:**
- `rework-requested` notify → formatted text includes target + orch rework footer
- `needs-prior-stage` notify → data visible; orch rework footer absent / board-owned note present
- `completed` + `stage-manifest` → data JSON line; no rework footer
- Covers AE3. inbound text sufficient for orch routing without `get_task_status`

**Verification:** inject-agent-message tests pass.

---

### U6. Specialist persona bundle and publish prompts

**Goal:** Pipeline personas register bundles and emit the correct kind for stage-complete vs path-specific send-back.

**Requirements:** R6, R7, R12, KTD4

**Dependencies:** U4

**Files:**
- `packages/multi-agent-v2/personas/scout.yaml`
- `packages/multi-agent-v2/personas/worker.yaml`
- `packages/multi-agent-v2/personas/reviewer.yaml`

**Approach:** Add bundle blocks:
- Register expected artifacts; on success publish `completed` + `stage-manifest`.
- When upstream insufficient on no-board path: `partial` + `rework-requested` with persona target.
- When used under a board router that expects column send-back: `partial` + `needs-prior-stage` with prior persona target (same personas; router interprets).
- Never bare `partial` for insufficient upstream.

**Patterns to follow:** existing publish instructions in scout.yaml

**Test scenarios:**
- Test expectation: none — YAML prompt content; validated by build copy + U8 oracle

**Verification:** `npm run build:extension` refreshes dist personas; broker boot loads them.

---

### U7. Correlatable completion for external routers

**Goal:** Close the R11 gap so an external router can correlate stage completion without log scraping or a StageResult type.

**Requirements:** R11, R2, AE1, AE2, KTD8, SC3

**Dependencies:** U2 (for getRunResult richness via notify/publish already carrying data); persistence work is otherwise independent

**Files:**
- `packages/contracts/src/ports/spawn-request-repository.ts` (extend `SpawnRequestRecord`)
- `packages/broker-core/src/infrastructure/in-memory/in-memory-spawn-request-repository.ts`
- `packages/persistence-sqlite/src/sqlite-spawn-request-repository.ts` (+ schema/migration as required)
- `packages/broker-core/src/application/broker.ts` (`requestSpawn` reserve payload, `getSpawn`, `recordTaskTerminal`)
- `packages/broker-core/src/application/external-correlation.test.ts` (create) or extend `correlation.test.ts`
- `packages/contracts/src/events.test.ts` (already covers payload shape — keep green)

**Approach:**
- Persist opaque `externalReference` on spawn reserve when provided.
- Return it from `getSpawn` (replace hard-coded `null`).
- When emitting `task.terminal`, resolve spawn-by-taskId and pass `externalReference` into `makeTaskTerminalPayload`.
- Do not add workboard fields to event enums.
- Document (in U8) that persistent agents may complete a stage via publish + `release.result_published` / run events before task terminal; routers should `getRunResult` for `data`/`artifactIds` and use `getSpawn` / terminal payload for correlation.

**Execution note:** Start with failing tests: getSpawn returns externalRef; task.terminal payload includes externalReference when spawn had one.

**Test scenarios:**
- Covers AE1. spawn with externalReference → getSpawn.externalRef round-trips
- Covers AE1. task reaches terminal → `task.terminal` payload includes same externalReference
- Spawn without externalReference → getSpawn.externalRef null/absent; terminal omits field
- Covers AE2. publish `needs-prior-stage` remains retrievable via getRunResult after subscribe observes completion/publish (contract-level; no workboard import)

**Verification:** correlation/external-correlation tests pass; existing correlation tests updated for non-null path.

---

### U8. Dual-router regression oracle documentation

**Goal:** Document (a) no-board orch multi-stage + rework oracle and (b) external-router signal proof without importing pi-workboard.

**Requirements:** R13, SC1, SC3, AE1, AE2, AE3

**Dependencies:** U5, U6, U7

**Files:**
- `packages/multi-agent-v2/README.md`

**Approach:** Replace/extend prior pipeline oracle into two sections:
1. **No-board orch oracle (P1–P8)** — happy path + worker→scout rework resume (from prior plan).
2. **External-router signal proof (E1–E4)** — scripted or CLI steps: spawn with externalReference; publish completed+stage-manifest; assert getSpawn/terminal/getRunResult correlation; publish needs-prior-stage and assert observability. No board UI.

**Test scenarios:**
- Covers AE3 / R13a. P1–P8 manual oracle
- Covers AE1 / AE2 / R13b. E1–E4 contract proof

**Verification:** README sections present; one successful manual/no-board oracle run recorded in PR description or commit note when shipping.

---

## Verification Contract

**Unit / contract tests (CI):**

```bash
npm run test -- packages/contracts/src/wire/run-result-data.test.ts
npm run test -- packages/broker-core/src/application/run-result-publish.test.ts
npm run test -- packages/broker-core/src/application/follow-up-run.test.ts
npm run test -- packages/broker-core/src/application/external-correlation.test.ts
npm run test -- packages/multi-agent-v2/src/inject-agent-message.test.ts
```

(If external-correlation tests live in `correlation.test.ts` instead, substitute that path.)

**Build:**

```bash
npm run build:extension
```

**Manual / oracle (required for done):**

- README no-board orch oracle P1–P8 under `MA2_LIVE=1 pi` (or project-equivalent live path).
- README external-router signal proof E1–E4 (may be partially automated by U7 tests; remaining steps documented).

**Quality gates:**

- No pi-workboard import or broker ticket/column enums.
- No new broker scheduler / M7 task-graph enforcement.
- Existing scout/worker smoke oracles still pass.
- Product requirements R1–R13 traced to U1–U8.

---

## Definition of Done

**Global:**

- U1–U8 implemented; listed unit tests green
- `npm run build:extension` succeeds
- No-board oracle documented and executed once successfully
- External-router correlation/signal proof documented; automated portions green
- July 21 pipeline plan left as historical inventory (not re-executed as authority)
- Diff introduces no abandoned scheduler experiments

**Per unit:**

| Unit | Done when |
|---|---|
| U1 | Three kind guards exported and tested |
| U2 | Notify carries `data` + `artifactIds` |
| U3 | Follow-up run test proves second publish on idle persistent agent |
| U4 | Connector forwards `data` to broker |
| U5 | Inject tests distinguish rework vs needs-prior-stage; orch prompt covers no-board pipeline |
| U6 | Three persona YAMLs updated; dist personas refreshed |
| U7 | getSpawn + task.terminal carry externalReference; tests green |
| U8 | README P1–P8 and E1–E4 present |
