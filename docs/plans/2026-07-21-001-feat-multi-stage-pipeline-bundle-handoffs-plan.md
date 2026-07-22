---
title: Multi-Stage Pipeline Bundle Handoffs - Plan
type: feat
date: 2026-07-21
topic: multi-stage-pipeline-bundle-handoffs
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: ce-brainstorm
execution: code
product_contract_preservation: unchanged
---

# Multi-Stage Pipeline Bundle Handoffs - Plan

## Goal Capsule

**Objective:** Enable a multi-stage specialist pipeline (scout → worker → reviewer) where work moves between stages as a bundle of registered artifacts plus a shared workspace, with send-back rework when a downstream specialist finds the upstream bundle insufficient.

**Product authority:** Product Contract below. Orchestrator system prompt, persona prompts, and documented publish conventions carry v1 behavior until broker-enforced contracts are added later.

**Planning authority:** Planning Contract and Implementation Units below.

**Stop conditions:** Do not implement broker scheduler, dedicated planner persona, or human approval gates. Do not add a rework broker primitive — use `partial` + structured `data` + orchestrator routing.

**Execution profile:** Two small broker spine grafts are required for rework loops to function (notify payload + follow-up run minting). Remaining work is prompt choreography, connector surface, types, and manual regression oracle.

---

## Product Contract

### Summary

Add **prompt choreography with structured conventions** so multi-agent-v2 can run an orchestrator-planned pipeline through scout, worker, and reviewer stages. Each specialist judges when they are done and publishes a bundle (artifacts + summary). Downstream specialists who find the bundle insufficient publish a structured rework request; the orchestrator routes back to the upstream specialist while keeping the downstream agent alive to resume.

### Problem Frame

Multi-agent-v2 already supports spawning specialists, workspace handoff, and `agent_publish_result` with push notification to the orchestrator. What is missing is a **meaningful handoff contract** for multi-stage work: free-text summaries and ad-hoc orchestrator decisions do not reliably convey decisions, artifacts, and open questions between planner-like, exploration, implementation, and review roles.

The codebase has artifact types and task-graph contracts (`inputArtifacts` / `outputArtifacts`, readiness evaluator) but no scheduler and no production planner persona. A full broker-enforced pipeline is premature. The gap is a **v1 product pattern** that makes bundle handoffs and rework loops reliable enough to use daily, built on the existing production spine.

### Key Decisions

- **Approach: prompt choreography + structured conventions** — extend orchestrator and persona prompts and document `RunResult.data` shapes; defer broker scheduler and enforced artifact contracts until the bundle shape stabilizes. (session-settled: user-directed — chosen over pure prompt-only and broker scheduler: delivers meaningful handoffs without M7 carrying cost.)

- **Handoff unit is a bundle** — registered artifacts plus shared workspace, not summary text alone. (session-settled: user-directed)

- **Specialist judgment gates stage completion** — each specialist publishes when they judge their stage done; no broker mechanical gates in v1. (session-settled: user-directed)

- **Insufficient bundle → send back upstream** — downstream does not proceed silently or escalate to human by default. (session-settled: user-directed)

- **Rework via publish and route** — downstream publishes `partial` with structured rework feedback; orchestrator `send_task`s or respawns upstream. No new broker primitive in v1. (session-settled: user-approved — agent recommended over direct specialist messaging and dedicated rework primitive.)

- **Downstream stays alive during upstream rework** — persistent specialists receive `send_task` to resume after upstream fixes the bundle; no release-and-respawn default. (session-settled: user-directed)

- **Orchestrator is the planner** — plan is embedded at scout spawn via task message and/or `standingInstructions`; no dedicated planner persona in v1. (session-settled: user-directed)

- **Evolve to broker contracts later** — v1 uses persona-enforced bundles; `inputArtifacts` / `outputArtifacts` enforcement comes when conventions stabilize. (session-settled: user-directed)

### Actors

- **A1. Human user** — initiates work, may co-plan with orchestrator, receives final outcomes.
- **A2. Orchestrator** — plans the job, spawns and routes specialists, embeds plan context, handles rework routing on `partial` publishes, preserves workspace across stages.
- **A3. Scout specialist** — read-only exploration; produces scout bundle (e.g. `report` artifact).
- **A4. Worker specialist** — writes in git worktree; produces worker bundle (e.g. `patch` artifact); may request rework from scout.
- **A5. Reviewer specialist** — read-only review on worker workspace; produces review bundle (e.g. `review` artifact); may request rework from worker using the same pattern.

### Key Flows

```mermaid
sequenceDiagram
  participant Human
  participant Orch as Orchestrator
  participant Scout
  participant Worker
  participant Reviewer

  Human->>Orch: goal
  Orch->>Scout: spawn (plan in standingInstructions, persistent)
  Scout->>Orch: publish(completed, bundle)
  Orch->>Worker: spawn (attach workspace, persistent)
  Worker->>Orch: publish(partial, rework-requested)
  Orch->>Scout: send_task(rework feedback)
  Scout->>Orch: publish(completed, revised bundle)
  Orch->>Worker: send_task(resume)
  Worker->>Orch: publish(completed, patch bundle)
  Orch->>Reviewer: spawn (attach workspace, persistent)
  Reviewer->>Orch: publish(completed, review bundle)
  Orch->>Human: outcome
```

- **F1. Happy-path pipeline** — orchestrator plans → spawns scout (`persistent=true`) → on `completed` notify, spawns worker with `attachWorkspaceId` / worktree policy → on worker `completed`, spawns reviewer on same workspace → on reviewer `completed`, orchestrator reports to user and releases resources when pipeline ends.

- **F2. Send-back rework** — downstream publishes `partial` with `data.kind: rework-requested`, target stage, and feedback → orchestrator routes to upstream via `send_task` if live, else respawn with rework context → upstream revises bundle and re-publishes `completed` → orchestrator `send_task`s downstream to resume (downstream was never released).

- **F3. Pipeline workspace continuity** — one `workspaceId` per pipeline after first allocate; `preserveWorkspace` on intermediate releases; attach on subsequent writer/reviewer stages per existing orchestrator rules.

### Requirements

**Pipeline orchestration**

- R1. The orchestrator system prompt SHALL describe the scout → worker → reviewer pipeline, when to use `persistent=true`, one-workspace-per-pipeline, and rework routing on `partial` publishes with `rework-requested` data.
- R2. When starting a pipeline, the orchestrator SHALL embed the plan (scope, acceptance criteria, constraints) in scout spawn context via `standingInstructions` and/or the initial task message.
- R3. The orchestrator SHALL spawn each pipeline stage with `persistent=true` unless the stage is explicitly one-shot and will not participate in rework loops.
- R4. On `run_result_notify` with `outcome: partial` and `data.kind: rework-requested`, the orchestrator SHALL route rework to the named upstream stage before advancing the pipeline.

**Bundle handoffs**

- R5. Each pipeline specialist persona prompt SHALL require `agent_register_artifact` for produced files and `agent_publish_result` with `artifactIds` referencing registered artifacts.
- R6. Scout bundle SHALL include at minimum a `report`-type artifact and a summary; worker bundle a `patch`-type artifact and summary; reviewer bundle a `review`-type artifact and summary.
- R7. Persona prompts SHOULD encourage an optional structured `data` manifest (decisions, open questions, key paths, blockers) alongside summary and artifacts; broker enforcement is out of v1 scope.

**Structured publish conventions (documented, not broker-enforced)**

- R8. `RunResult.data` for stage completion MAY include `kind: stage-manifest` with optional fields: `decisions`, `openQuestions`, `keyPaths`, `blockers`.
- R9. `RunResult.data` for send-back SHALL use `kind: rework-requested` with required fields: `targetStage` (persona id, e.g. `scout`), `feedback` (human-readable), and optional `missingArtifacts` (logical names).
- R10. `partial` outcome SHALL mean the run is not complete from the publishing specialist's perspective but the pipeline should not advance; orchestrator treats `rework-requested` as the send-back signal.

**Rework and resume**

- R11. When rework is requested, the orchestrator SHALL NOT release the downstream specialist that published the rework request; it SHALL resume that specialist via `send_task` after upstream re-publishes.
- R12. Rework routing SHALL apply to any adjacent stage pair (worker → scout, reviewer → worker) using the same publish-and-route pattern.

**Verification and regression**

- R13. The multi-agent-v2 regression oracle SHALL gain a scenario demonstrating end-to-end scout → worker → reviewer with at least one worker → scout rework loop and successful resume.

### Acceptance Examples

- **AE1. Happy path**
  **Covers R1, R2, R5, R6, F1.**
  **Given** a user goal and orchestrator plan embedded at scout spawn,
  **When** scout, worker, and reviewer each publish `completed` with required artifact types,
  **Then** the orchestrator advances through all three stages on one preserved workspace and delivers a final outcome to the user.

- **AE2. Worker send-back**
  **Covers R4, R9, R10, R11, R12, F2.**
  **Given** scout has published a `completed` bundle and worker is live and persistent,
  **When** worker publishes `partial` with `data.kind: rework-requested`, `targetStage: scout`, and feedback,
  **Then** orchestrator tasks scout with rework feedback, scout re-publishes `completed`, and orchestrator `send_task`s the same worker to resume without respawning worker.

- **AE3. Reviewer send-back to worker**
  **Covers R12, F2.**
  **Given** worker has published `completed` and reviewer is live,
  **When** reviewer publishes `partial` with `rework-requested` targeting `worker`,
  **Then** orchestrator routes rework to worker and resumes reviewer after worker re-publishes.

### Success Criteria

- SC1. A human can run the new regression oracle scenario on a clean environment and observe correct stage advancement, one rework loop, and resume without manual orchestrator polling.
- SC2. Each stage's published bundle includes registered artifacts discoverable via `artifactIds` on the run result, not only free-text summary.
- SC3. Rework feedback is structured enough that upstream specialist prompts can act on it without re-deriving context from conversation history alone.

### Scope Boundaries

**In v1**

- Prompt and persona updates for pipeline choreography and bundle requirements.
- Documented `RunResult.data` conventions for `stage-manifest` and `rework-requested`.
- Small broker grafts to surface notify payload and enable follow-up run republish.
- Regression oracle extension for pipeline + rework.

**Deferred for later**

- Dedicated `planner` specialist persona.
- Broker task scheduler and auto-advance via `TaskReadinessEvaluator`.
- Broker-enforced `inputArtifacts` / `outputArtifacts` satisfaction on publish.
- Human approval gates at stage transitions.
- Specialist-to-specialist direct messaging for rework (bypass orchestrator).

**Outside this feature's identity**

- Replacing the orchestrator LLM with a deterministic pipeline engine (future M7 direction, not v1).

### Dependencies / Assumptions

- Production spine remains orchestrator-centric: `spawn_specialist`, `send_task`, `agent_publish_result`, `run_result_notify`, workspace preserve/attach.
- Existing personas `scout`, `worker`, `reviewer` and artifact registration tooling remain the execution surface.
- Orchestrator reliability for routing is acceptable in v1; conventions reduce but do not eliminate LLM adherence risk.

### Sources / Research

- `docs/architecture/production-spine-status.md` — current production loop and graft strategy.
- `packages/contracts/src/artifacts.ts` — artifact types and M7 declaration contracts (deferred enforcement).
- `packages/contracts/src/runs.ts` — `RunResult` shape (`artifactIds`, `data`, `partial` outcome).
- `packages/multi-agent-v2/src/orch-system-prompt.ts` — orchestrator decision tree to extend.
- `packages/multi-agent-v2/personas/*.yaml` — persona prompts to extend for bundle requirements.

---

## Planning Contract

### Key Technical Decisions

- **KTD1. Prompt choreography + structured conventions** — v1 delivers pipeline behavior via orchestrator/persona prompts and documented `RunResult.data` shapes, not a broker scheduler. (session-settled: user-directed)

- **KTD2. `rework-requested` is the sole send-back signal** — orchestrator routes rework only when `outcome === "partial"` AND `data.kind === "rework-requested"`. Other `partial` publishes (interruption, blocked work) do not trigger send-back; orchestrator reports to user or treats as pipeline failure. Resolves brainstorm OQ1.

- **KTD3. Soft rework cap of 3 rounds per pipeline edge** — orchestrator tracks worker→scout and reviewer→worker rework counts in conversation; at 3 rounds on the same edge, stop auto send-back and escalate to user. No broker state in v1. Resolves brainstorm OQ2.

- **KTD4. Minimal `stage-manifest` per persona** — scout: `keyPaths`, `openQuestions`; worker: `decisions`, `blockers`; reviewer: `openQuestions`. All use `kind: stage-manifest` on `completed` publishes. Resolves brainstorm OQ3.

- **KTD5. Surface `data` and `artifactIds` on `run_result_notify`** — `deliverRunResultNotify` in broker and `formatInboundAgentMessage` must include JSON-serialized `data` and `artifactIds` so orchestrator can route rework without polling `get_task_status`. Required because notify today omits these fields.

- **KTD6. Follow-up run minting for persistent specialists** — when orchestrator `send_task`s an idle persistent agent whose current run already has a published result, broker mints a new `activeRunId` so upstream can re-publish after rework. Required because broker enforces one result per run and AE2 cannot pass without this.

- **KTD7. Connector exposes `data` on `agent_publish_result`** — specialists cannot emit structured rework/manifest payloads until the connector tool accepts and forwards `data` to `publishRunResult`.

### High-Level Technical Design

```mermaid
flowchart TB
  subgraph specialists [Specialists]
    Scout[scout persona]
    Worker[worker persona]
    Reviewer[reviewer persona]
  end

  subgraph spine [Production spine]
    Connector[connector agent_publish_result]
    Broker[broker publishRunResult + send]
    Notify[run_result_notify]
    Inject[formatInboundAgentMessage]
    Orch[orchestrator LLM + tools]
  end

  Scout --> Connector
  Worker --> Connector
  Reviewer --> Connector
  Connector -->|outcome summary data artifactIds| Broker
  Broker --> Notify
  Notify --> Inject
  Inject --> Orch
  Orch -->|spawn_specialist send_task| Broker
  Broker -->|follow-up run on idle persistent| Scout
  Broker -->|follow-up run on idle persistent| Worker
```

**Rework state machine (orchestrator behavior):**

| Inbound notify | Orch action |
|---|---|
| `completed` from scout | Spawn worker with `attachWorkspaceId`, `persistent=true` |
| `completed` from worker | Spawn reviewer with `attachWorkspaceId`, `persistent=true` |
| `completed` from reviewer | Report to user; release with `preserveWorkspace=false` when done |
| `partial` + `data.kind=rework-requested` | `send_task` to live `targetStage`; hold publishing agent; do not advance |
| `partial` without `rework-requested` | Do not send-back; ask user or fail pipeline |
| Upstream `completed` after rework | `send_task` waiting downstream agent to resume |

### Assumptions

- LLM orchestrator and specialists will follow prompt conventions well enough for manual oracle to pass after tuning.
- Follow-up run minting reuses the same `activeTaskId` unless implementation reveals a need for new task records (defer unless tests fail).
- `targetStage` values are persona ids (`scout`, `worker`, `reviewer`) matching `packages/multi-agent-v2/personas/`.

### Implementation sequencing

1. Shared types and parsers (enables tests and consistent shapes)
2. Broker notify payload + follow-up run (unblocks rework mechanically)
3. Connector `data` param (unblocks specialist emission)
4. Inbound formatting + orchestrator prompt (unblocks routing)
5. Persona bundle prompts
6. README oracle + manual validation

### System-Wide Impact

- **Orchestrator inbound path** — `inject-agent-message.ts` is the orch's view of pipeline signals; changes affect every `run_result_notify`.
- **Broker send path** — follow-up run minting touches persistent agent lifecycle; must not break non-pipeline `send_task` flows.
- **Persona dist** — YAML changes require `npm run build:extension` (or package build) so `dist/personas` picks up edits.
- **No scheduler / task graph** — `TaskReadinessEvaluator` and `dependsOn` remain unused.

### Risks & Dependencies

| Risk | Mitigation |
|---|---|
| Orch ignores rework routing | Explicit footer in inbound notify when `rework-requested`; README oracle P2–P5 |
| Specialist omits `data` on publish | Persona prompts with copy-paste JSON examples; connector `promptGuidelines` |
| Follow-up run breaks idempotency | Unit tests for idle persistent + existing result + orch send |
| Unlimited rework loops | KTD3 soft cap in orch prompt |

---

## Implementation Units

### U1. Shared run-result data types

**Goal:** Define documented `stage-manifest` and `rework-requested` shapes with type guards for broker, connector, and inject paths.

**Requirements:** R8, R9, KTD2, KTD4

**Dependencies:** none

**Files:**
- `packages/contracts/src/wire/run-result-data.ts` (create)
- `packages/contracts/src/wire/run-result-data.test.ts` (create)
- `packages/contracts/src/index.ts` (export)

**Approach:** Add `StageManifestData`, `ReworkRequestedData`, `isStageManifest`, `isReworkRequested` helpers. Keep shapes as documentation-only — no broker validation.

**Patterns to follow:** `packages/contracts/src/wire/agent-message-wire.ts`

**Test scenarios:**
- `isReworkRequested` returns true for valid rework payload with `targetStage` and `feedback`
- `isReworkRequested` returns false for `stage-manifest` or missing `kind`
- `isStageManifest` accepts minimal scout manifest with only `keyPaths`

**Verification:** `npm run test -- packages/contracts/src/wire/run-result-data.test.ts` passes.

---

### U2. Broker notify payload carries structured result fields

**Goal:** Include `artifactIds` and `data` in `run_result_notify` body text and metadata.

**Requirements:** R4, R9, KTD5, SC2

**Dependencies:** U1

**Files:**
- `packages/broker-core/src/application/broker.ts` (`deliverRunResultNotify`)
- `packages/broker-core/src/application/run-result-publish.test.ts` (extend or add notify assertion)

**Approach:** Extend notify `body.text` with optional `artifactIds:` and `data:` JSON lines when present. Mirror in `metadata` for programmatic consumers.

**Execution note:** Add a failing unit test asserting notify metadata includes `data` before changing broker.

**Test scenarios:**
- Publish with `data: { kind: "rework-requested", ... }` → notify metadata contains serialized `data`
- Publish with `artifactIds: ["art-1"]` → notify includes artifactIds
- Publish without `data` → notify shape unchanged aside from optional fields omitted

**Verification:** broker run-result tests pass; notify assertions green.

---

### U3. Follow-up run minting on persistent specialist rework

**Goal:** Allow upstream specialists to publish again after orchestrator `send_task` during rework loops.

**Requirements:** R11, AE2, AE3, KTD6

**Dependencies:** U2

**Files:**
- `packages/broker-core/src/application/broker.ts` (`send` path)
- `packages/broker-core/src/infrastructure/task/materialize-follow-up-run.ts` (create, or colocate helper)
- `packages/broker-core/src/application/follow-up-run.test.ts` (create)

**Approach:** Before delivering orch `send` to recipient: if agent is `idle`, `persistent`, has `activeRunId` with existing terminal `RunResult`, mint new `activeRunId`, emit run-started audit event, update agent record. Do not mint for non-persistent or agents without prior publish.

**Patterns to follow:** `materialize-initial-task.ts` for run/task id minting patterns

**Test scenarios:**
- Idle persistent scout with completed run + orch instruction → new `activeRunId`; second `publishRunResult` succeeds
- Live busy agent + send → no mint (existing behavior)
- Temporary non-persistent agent + send → no mint
- Covers AE2. scout re-publish after rework `send_task`

**Verification:** new follow-up-run test file passes; existing `run-result-publish.test.ts` unaffected.

---

### U4. Connector `data` parameter on publish

**Goal:** Specialists can attach structured `stage-manifest` and `rework-requested` payloads when publishing.

**Requirements:** R7, R8, R9, KTD7

**Dependencies:** U1

**Files:**
- `packages/multi-agent-v2/src/connector/index.ts`
- `packages/multi-agent-v2/src/connector/specialist-system-prompt.ts` (optional one-line mention)

**Approach:** Add optional `data` object to `agent_publish_result` tool schema; forward to `publishRunResult` RPC. Extend `promptGuidelines` with JSON examples for both kinds.

**Test scenarios:**
- Test expectation: none — connector tool schema change; covered by broker publish tests and manual oracle

**Verification:** extension builds; manual smoke that connector passes `data` through (or lightweight connector unit test if harness exists).

---

### U5. Orchestrator inbound formatting and pipeline prompt

**Goal:** Orchestrator sees structured publish payloads and follows pipeline choreography including rework routing.

**Requirements:** R1, R2, R3, R4, R10, R11, R12, KTD2, KTD3

**Dependencies:** U1, U2

**Files:**
- `packages/multi-agent-v2/src/inject-agent-message.ts`
- `packages/multi-agent-v2/src/inject-agent-message.test.ts`
- `packages/multi-agent-v2/src/orch-system-prompt.ts`
- `packages/multi-agent-v2/personas/orchestrator.yaml` (abbreviated mirror)
- `packages/multi-agent-v2/src/orchestrator-tools.ts` (`spawn_specialist` promptGuidelines — optional)

**Approach:**
- Import type guards from contracts; extend `formatInboundAgentMessage` to render `artifactIds` and `data` lines.
- When `isReworkRequested(data)`, append explicit pipeline footer: do not advance, do not release publisher, `send_task` to `targetStage`.
- Add pipeline section to `ORCHESTRATOR_SYSTEM_APPEND`: stage order, `persistent=true`, workspace rules, rework routing, 3-round cap, allowed rework edges (worker→scout, reviewer→worker).
- Document `standingInstructions` template for plan embedding at scout spawn.

**Test scenarios:**
- Notify with `data.kind=rework-requested` → formatted text includes `targetStage` and pipeline footer
- Notify with `completed` + `stage-manifest` → includes `data` JSON line, no rework footer
- Covers AE2. inbound text sufficient for orch to route without `get_task_status`

**Verification:** `inject-agent-message.test.ts` passes.

---

### U6. Specialist persona bundle and rework prompts

**Goal:** Each pipeline persona enforces bundle outputs and correct rework publish shape.

**Requirements:** R5, R6, R7, R8, R9, R10, KTD4

**Dependencies:** U4

**Files:**
- `packages/multi-agent-v2/personas/scout.yaml`
- `packages/multi-agent-v2/personas/worker.yaml`
- `packages/multi-agent-v2/personas/reviewer.yaml`

**Approach:** Add pipeline bundle blocks to each `systemPrompt`:
- **scout:** register `report`; `completed` + `stage-manifest` (`keyPaths`, `openQuestions`); may `rework-requested` only if receiving from reviewer (N/A — scout is upstream); use `failed` for tool errors not `partial` without rework kind
- **worker:** register `patch`; `rework-requested` → `targetStage: scout` when scout bundle insufficient; `stage-manifest` with `decisions`, `blockers` on completed
- **reviewer:** register `review`; `rework-requested` → `targetStage: worker`; `stage-manifest` with `openQuestions` on completed

Explicit rule: never bare `partial` for insufficient upstream — must include `rework-requested`.

**Patterns to follow:** existing publish instructions in scout.yaml L12–17

**Test scenarios:**
- Test expectation: none — YAML prompt content; validated by manual oracle and build copy to `dist/personas`

**Verification:** `npm run build:extension` copies updated personas; broker boot loads them.

---

### U7. Pipeline regression oracle documentation

**Goal:** Document manual P1–P8 oracle proving happy path, rework loop, and resume per R13/SC1.

**Requirements:** R13, SC1, SC3, AE1, AE2

**Dependencies:** U5, U6

**Files:**
- `packages/multi-agent-v2/README.md`

**Approach:** Add **Pipeline + rework oracle (P1–P8)** section after workspace smoke (W1–W4). Include standingInstructions template, example user prompts, pass criteria for rework loop (worker publishes rework, scout re-publishes, same worker resumes), and fail-fast notes for missing `data` in notify.

**Test scenarios:**
- Covers AE1. P1 happy-path three-stage advance on one workspace
- Covers AE2. P2–P5 worker→scout rework and resume

**Verification:** human runs P1–P8 on `MA2_LIVE=1 pi` after full build; all pass criteria met.

---

## Verification Contract

**Unit tests (CI):**

```bash
npm run test -- packages/contracts/src/wire/run-result-data.test.ts
npm run test -- packages/broker-core/src/application/run-result-publish.test.ts
npm run test -- packages/broker-core/src/application/follow-up-run.test.ts
npm run test -- packages/multi-agent-v2/src/inject-agent-message.test.ts
```

**Build:**

```bash
npm run build:extension
```

**Manual regression (required for done):**

Run README pipeline oracle P1–P8 under `MA2_LIVE=1 pi` in a git project with worker persona enabled. Use `MA2_DEBUG_DELIVERY=1` on first run if notify formatting is unclear.

**Quality gates:**

- No new broker scheduler or M7 enforcement code
- Existing scout/worker smoke oracles (steps 1–7, W1–W4) still pass
- Product Contract requirements R1–R13 addressed by units above

---

## Definition of Done

**Global:**

- [ ] U1–U7 implemented and unit tests green
- [ ] `npm run build:extension` succeeds
- [ ] README P1–P8 oracle documented and manually executed successfully once
- [ ] Existing regression oracle (scout spawn + worker worktree) still passes
- [ ] No abandoned experimental broker scheduler code in diff

**Per unit:**

| Unit | Done when |
|---|---|
| U1 | Type guards exported and tested |
| U2 | Notify carries `data` + `artifactIds` |
| U3 | Follow-up run test proves second publish on persistent scout |
| U4 | Connector forwards `data` to broker |
| U5 | Inject tests + orch prompt include pipeline/rework rules |
| U6 | Three persona YAMLs updated; dist personas refreshed |
| U7 | README P1–P8 present; manual run recorded (PR description or commit note) |
