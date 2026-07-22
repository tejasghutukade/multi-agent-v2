# Spike WB-0051 — Feasibility of packaging `multi-agent-v2` as a Pi extension

> **Type:** Research spike (no code changes).
> **Deliverable:** This document (`docs/spikes/pi-extension-feasibility.md`).
> **Question:** Can `multi-agent-v2` be delivered *as a Pi extension* (rather than only a
> standalone control-plane that connects to Pi)? If so, what is the shape, and is it a go?
>
> **Constraint honored:** This spike *refirms* the existing V1 runtime decision
> (blueprint §26: *Runtime = Pi CLI + orchestration extension*; M6R-1: Option A) and the
> already-present Pi-side broker-connection bridge. It does **not** re-litigate the whole
> runtime choice. It reconciles that decision with the *new* question of making the *whole
> platform* a Pi extension.

---

## 1. Summary & go/no-go recommendation (up front)

**Recommendation: GO — but as a *thin Pi extension that wraps the existing standalone
broker*, not as a broker running in-process inside the extension runtime.**

Package `multi-agent-v2` as a **Pi extension package** that:

1. Ships the broker (the control-plane) as a long-running **external process** that the
   extension launches/daemonizes and supervises.
2. Provides the **orchestrator-facing agent-connector** (today `packages/runtime/src/agent-connector.ts`)
   as the *same* Pi extension (or a sibling extension bundled in the package) so every spawned
   specialist is automatically a Pi session with the connector wired in — exactly the V1
   bridge the blueprint already assumes.
3. Exposes a small, well-scoped **tool/command surface** (`/orchestrate`, `spawn_specialist`,
   `get_task_status`, `register_artifact`, `release`, etc.) that the orchestrator LLM calls to
   drive the broker over its existing Unix-socket transport.
4. Forwards Pi **lifecycle events** emitted by specialist sessions through the existing
   `lifecycle-event-mapper.ts` so broker agent/run state machines stay authoritative.

This is `GO` because it requires **zero re-architecture of the broker** — it reuses the
Unix-socket transport, SQLite/WAL persistence, lease+fencing, cmux pane integration, and the
connector bridge that are already coded and tested. The extension becomes the *distribution and
launch shell* plus the *LLM-facing control surface*, not a rewrite of the control-plane.

It is **not** a GO for the *in-process broker* variant (see §5). Running the broker inside the
extension's own Node event loop contradicts the V1 isolation rationale (ADR-0005), complicates
WAL/lease fencing, and breaks cmux's native-process visibility. That option is explicitly
rejected by this spike.

**Confidence:** High for the *thin-extension* topology (it is essentially what ADR-0005 + the
existing connector already imply). Medium for a few runtime-control gaps (daemon lifetime inside a
Pi session, cross-session broker sharing) that need one follow-up spike (WB-0052, proposed).

---

## 2. Current-state analysis

### 2.1 What `multi-agent-v2` is today (verified)

The repo is a **standalone, durable control-plane broker** plus a runtime bridge to Pi. There is
**no extension manifest, no `pi.registerTool`/`registerCommand`, and no extension entry point**
anywhere in the code (verified by `grep` across `packages/` and `apps/`). Concretely:

| Layer | Package | Role today |
|---|---|---|
| Contracts | `packages/contracts` | Shared branded ids, port interfaces, messages, events. |
| Domain/app | `packages/broker-core` | Agent/task/run state machines, orchestrator lease + fencing, `broker.ts` spawn/release flow, `lifecycle-event-mapper.ts`. |
| Transport | `packages/broker-transport-unix` | JSON-RPC over a Unix domain socket (`send`, `register`, `heartbeat`, `publishRunResult`, `acknowledge`, …). |
| Persistence | `packages/persistence-sqlite` | SQLite with WAL; `run_results` + durable agent/run state. |
| Runtime | `packages/runtime` | `ProcessPiCli` spawns a real `node` child running `agent-connector-bin.ts`; `SafePiCli` is the no-spawn test double. `PiRuntimeAdapter` emits normalized `sessionStarted`/`messageDelivered`/`sessionStopped`/`sessionAborted`. |
| Presentation | `packages/cmux` | `CmuxSurfaceManager` creates one pane per agent via `CmuxCli`. |
| Demo | `apps/demo` | `npm run demo` (in-memory fakes) and `npm run demo -- --live` (real Pi in cmux). |

Runtime paths (verified in code):

- `broker.ts:869 requestSpawn` → allocates workspace → `surfaces.create` (cmux pane) →
  `runtime.launch(launchConfig)` → `registry.register` → optionally sends `initialTask` as a
  `task` message → emits `agent.spawned` + (if a run) `RunStarted` lifecycle events.
- `ProcessPiCli.launch` spawns `process.execPath` running `agent-connector-bin.ts` with
  `--socket --project --agent --persona --token --task/--run --workspace* --resource-policy
  --external-ref --persistent --cwd`, i.e. a **real OS process** that dials the broker socket.
- `agent-connector.ts` (`runAgentConnector`) connects, `register`s the pre-allocated agent,
  acks inbound messages, forwards an `agent_publish_result` tool call to the broker's
  `publishRunResult` RPC, and settles/exits on a `release` instruction.

### 2.2 The existing Pi-side "broker-connection" bridge (the part people forget)

The blueprint's **§9.3 "Pi extension responsibilities"** and README:83 ("Pi extension broker
connection") already assume a Pi extension exists on *each specialist's* side. That extension is
**today partially realized as `agent-connector.ts`** — it is the code that "establishes the
broker connection at session start, authenticates with the preallocated agent identity, maps Pi
lifecycle events to normalized runtime events, receives broker deliveries and injects them into Pi,
publishes progress/result/artifact messages, and reconnects after interruption." ADR-0005 confirms
this is **Option A: Pi CLI + broker-connected Pi extension**.

What is *missing* to call it a real Pi extension:

- `agent-connector.ts` is launched as a raw `node` child, **not** as a Pi extension
  (`pi -e`/`.pi/extensions/`). It does not yet use `ExtensionAPI`, `pi.on(...)`,
  `pi.sendUserMessage`, or `pi.registerTool`. It hand-rolls socket JSON-RPC instead of riding
  Pi's lifecycle hooks.
- There is **no orchestrator-side extension** — nothing registers `/orchestrate` or exposes
  `spawn_specialist`. Today the orchestrator is just another spawned agent; it has no tool surface.

### 2.3 `lifecycle-event-mapper.ts` — the existing Pi→broker bridge point

`packages/broker-core/src/application/lifecycle-event-mapper.ts` is **the single centralized
bridge** (M6R-3, blueprint §9.3). Verified surface:

- Input: a `StructuredLifecycleEvent { type, agentId, runId?, sessionId? }` where `type` is one
  of `session.initialized | agent.ready | agent.idle | run.started | run.working | run.settling
  | agent.settled | run.failed | agent.disconnected | session.terminated`.
- Output: a minimal `LifecycleIntent[]` (`{ kind:"agent", agentId, to }` or
  `{ kind:"run", runId, to }`).
- Each event maps to a target `AgentStatus`/`RunStatus` via the canonical
  `AGENT_TRANSITIONS`/`RUN_TRANSITIONS` tables; transitions are validated by
  `canTransitionAgent`/`canTransitionRun` so **illegal transitions are never emitted**.
- **Invariant (WB-0037):** `agent.settled` carries **no** run transition — the run is never
  completed by settling; completion requires an explicit structured result event (M6R-4).

This mapper is the exact seam a Pi extension feeds: the connector turns Pi's native lifecycle
hooks into `StructuredLifecycleEvent`s and ships them to the broker, which runs them through this
pure mapper. The broker never infers state from terminal/process output.

---

## 3. Pi extension capability model (per `docs/extensions.md`)

Grounding from the installed pi-coding-agent extension spec. The capability surface a Pi extension
can expose:

| Capability | API (verified in spec) | Relevant to this platform? |
|---|---|---|
| **Lifecycle hooks** | `pi.on("session_start"\|"agent_start"\|"agent_end"\|"agent_settled"\|"turn_start"\|"turn_end"\|"session_shutdown"\|"before_agent_start"\|…)` | **Yes** — map these to `StructuredLifecycleEvent`. |
| **Custom tools** | `pi.registerTool({ name, label, description, parameters, execute })` | **Yes** — orchestrator control surface (`spawn_specialist`, …). |
| **Custom commands** | `pi.registerCommand("name", { description, handler })` | **Yes** — `/orchestrate`, `/release`. |
| **User-message injection** | `pi.sendUserMessage(text, { deliverAs })` / `pi.sendMessage(...)` | **Yes** — deliver broker `task`/`instruction` messages into the specialist LLM. |
| **Runtime controls** | `pi.exec`, `pi.setModel`, `pi.setThinkingLevel`, `pi.setActiveTools`, `pi.shutdown`, `ctx.waitForIdle`, `ctx.newSession`/`fork`/`switchSession`, `ctx.abort` | **Partial** — `pi.exec` for daemon mgmt; `setModel`/`setThinkingLevel` mirror `ResolvedLaunchConfig` fields; `setActiveTools` gates the connector's agency tools. |
| **Event interception** | `pi.on("tool_call")` (can block), `on("input")`, `on("tool_result")` | **Yes** — permission/fencing gate before a specialist calls `agent_publish_result`. |
| **Session persistence** | `pi.appendEntry(customType, data)` + `registerEntryRenderer` | **Yes** — persist broker session/credentials for reconnect. |
| **State mgmt** | Reconstruct from `ctx.sessionManager.getBranch()` tool-result `details`. | **Yes** — restore in-flight orchestration state. |
| **Custom UI** | `ctx.ui.*`, `ctx.ui.custom()`, widgets, footer. | Optional — status of running tasks. |
| **Provider / model** | `pi.registerProvider`, `pi.setModel`. | Out of scope (broker resolves model from persona). |
| **Packaging** | `~/.pi/agent/extensions/` (global), `.pi/extensions/` (project), or `settings.json` `extensions`/`packages`; npm/git "pi packages" via `pi install`. | **Yes** — how the extension is distributed. |

**Key behavioral facts from the spec that shape the design:**

- Extensions are **loaded via jiti** (TS with no compile step) and run with **full system
  permissions** of the Pi process. They are *not* a sandbox. (Blueprint §9.3 notes the same.)
- **Long-lived resources must NOT start in the factory.** The spec is explicit: *"Do not start
  background resources such as processes, sockets, file watchers, or timers from the factory.
  Defer background resource startup until `session_start` or the command/tool/event that needs
  the resource. Register an idempotent `session_shutdown` handler to close any session-scoped
  resources you start."* → This directly governs how the broker daemon and connector sockets are
  launched/lifetime-managed (see §5, §7).
- **Lifecycle granularity:** `agent_start`/`agent_end` fire per low-level run; `agent_settled`
  is the right hook for "Pi will not continue automatically." `session_start`/`session_shutdown`
  bracket the whole session. `before_agent_start` can inject a message and rewrite the system
  prompt. This maps cleanly onto the `StructuredLifecycleEvent` vocabulary.
- **Message injection modes:** `pi.sendUserMessage(text, { deliverAs: "steer"|"followUp" })`
  (during streaming) or immediate when idle; `deliverAs` mirrors the broker's
  `requestedDelivery: "steer"|"followUp"|"nextTurn"` normalization rule in blueprint §9.1.
- **Tools are first-class to the LLM:** `registerTool` makes a tool appear in the system prompt;
  `promptSnippet`/`promptGuidelines` control its discoverability; `setActiveTools` enables/disables
  at runtime. Tools can throw to signal `isError`; return `terminate:true` to end the turn.
- **Modes:** `"tui" | "rpc" | "json" | "print"`. `ctx.hasUI` guards dialogs. An extension must
  work in non-interactive (`json`/`print`) mode too — relevant because the broker daemon and
  connectors may run headless.

---

## 4. Capability → `multi-agent-v2` feature mapping

This table is the core of the spike: every multi-agent-v2 capability is realized by a Pi
extension capability, with the existing code that would back it.

| multi-agent-v2 feature | Pi extension capability | Backing code / target |
|---|---|---|
| **Orchestrator spawns a specialist** | `pi.registerTool("spawn_specialist")` → calls broker `requestSpawn` over Unix socket | `broker.ts:requestSpawn`; `ResolvedLaunchConfig` |
| **Orchestrator exclusivity (lease + fencing)** | `pi.registerTool("acquire_orchestrator_lease")` + `tool_call` block if not holder | `OrchestratorLeaseService`; WB-0023 fencing |
| **Deliver task to specialist LLM** | `pi.sendUserMessage(text, { deliverAs })` from connector on broker `task` message | `agent-connector.handleMessage`; blueprint §9.1 delivery modes |
| **Steering a busy specialist** | `pi.sendUserMessage("…", { deliverAs:"steer" })` | `RuntimeDelivery.requestedMode` normalization |
| **Publish run result / artifact** | `pi.registerTool("agent_publish_result")` (connector-side) → `publishRunResult` RPC | `agent-connector.ts` tool branch; `RunResultRepository` |
| **Register artifact** | `pi.registerTool("register_artifact")` → broker `registerArtifact` | `artifact-store` port |
| **Release specialist (graceful/forced)** | `pi.registerCommand("release")` / `pi.registerTool("release_agent")` → broker `requestRelease` | `broker.ts:requestRelease` |
| **Get task/run status** | `pi.registerTool("get_task_status")` → broker read APIs (`getRun`, `getRunResult`, `listTaskRuns`) | `broker-client.ts` |
| **Query registered agents** | `pi.registerTool("list_agents")` → `registry.list` | `AgentRegistry` port |
| **Specialist lifecycle → broker state** | `pi.on("session_start"\|"agent_start"\|"agent_end"\|"agent_settled"\|"session_shutdown")` → `StructuredLifecycleEvent` | `lifecycle-event-mapper.ts` |
| **Reconnect after broker interruption** | `pi.on("session_start")` re-establishes socket; `appendEntry` persists credential | `reconnect.test.ts`; `agent-connector` reconnect loop |
| **cmux pane per agent** | Broker still calls `surfaces.create` (unchanged) — cmux is external to the extension | `CmuxSurfaceManager` (untouched) |
| **Abort / shutdown specialist** | `pi.exec`→`SIGKILL`/`SIGTERM` OR broker `requestRelease({mode:"immediate"})` | `ProcessPiCli.abort/shutdown` |
| **Set model / thinking per persona** | `pi.setModel`/`pi.setThinkingLevel` mirror `ResolvedLaunchConfig.model/thinkingLevel` | `persona-store`; ADR-0005 launch contract |
| **Gate dangerous specialist tools** | `pi.on("tool_call")` block unless `agent_publish_result` authorized | spec `tool_call` block semantics |
| **Idle/wait for settle** | `ctx.waitForIdle()` in `/orchestrate` flow | `ExtensionCommandContext.waitForIdle` |
| **Broker daemon lifetime** | `pi.on("session_start")` start/attach daemon; `session_shutdown` stop/keepalive; `pi.exec` | spec long-lived-resource rule (§5/§7) |
| **Persist orchestration state** | `pi.appendEntry("ma2-state", …)` + restore on `session_start` | spec state-management pattern |
| **Human-in-loop approvals** | `ctx.ui.confirm/select/input` in `/orchestrate` | `ctx.ui` (TUI/RPC) |

**Important separation preserved:** the broker remains the **authority** on agent/run status, lease
fencing, and result publication. The extension only *forwards* events and *invokes* broker RPCs —
it never implements broker policy locally (blueprint §9.3: "The extension must not infer authority
from its system prompt"; ADR-0005: "the broker owns policy resolution").

---

## 5. Topology options + recommended option

The spike's central design question: **where does the broker process live relative to the Pi
extension runtime?**

### Option A — External broker + thin Pi extension bridge  *(RECOMMENDED)*

```
┌─────────────────────────── Pi (parent session) ───────────────────────────┐
│  multi-agent-v2 EXTENSION (orchestrator surface)                          │
│   • /orchestrate, spawn_specialist, get_task_status, release, …         │
│   • on session_start: launch/attach BROKER DAEMON (external node proc)  │
│   • tools call broker over Unix socket                                    │
└───────────────┬────────────────────────────────────────────────────────────┘
                │ Unix socket (existing transport)
                ▼
┌─────────────────────────── BROKER DAEMON (external process) ─────────────┐
│  broker-core + sqlite/WAL + cmux + lease/fencing + lifecycle-event-mapper │
└───┬───────────────────────────────┬───────────────────────────────────────┘
    │ spawn (ProcessPiCli)          │ spawn (ProcessPiCli)
    ▼                                ▼
┌──────────────┐            ┌──────────────────────────────────────────────┐
│ cmux pane A  │            │ Specialist Pi session w/ CONNECTOR extension   │
│ (real node)  │            │  • pi.on lifecycle → StructuredLifecycleEvent  │
│ runs connector│            │  • pi.sendUserMessage(task)                   │
│ extension     │            │  • agent_publish_result tool → publishRunResult│
└──────────────┘            └──────────────────────────────────────────────┘
```

- The **broker is a normal OS process** that the extension supervises (or attaches to if already
  running, e.g. shared across sessions).
- The **connector becomes a Pi extension** loaded into each specialist session; it rides Pi's
  lifecycle hooks instead of hand-rolling socket polling.
- Everything already built (transport, persistence, cmux, fencing, mapper) is **reused as-is**.

### Option B — In-process broker (broker runs *inside* the extension runtime)

- The broker's Node event loop is the Pi session's event loop. `broker-core` is imported and
  `start()` called from the extension factory/`session_start`.
- **Rejected.** Reasons:
  1. **Isolation regression.** ADR-0005 explicitly chose Option A for *process isolation* — "a
     crash, OOM, or runaway tool cannot take down the broker." In-process violates the core V1
     rationale (WB-0023).
  2. **WAL / SQLite contention.** WAL works across processes; running the broker in the same loop
     as a long-lived Pi session complicates locking and makes the broker die when Pi exits.
  3. **cmux visibility lost.** The whole point of `ProcessPiCli` is that each specialist is a native
     OS process visible in cmux. In-process spawning would require re-deriving that.
  4. **Fencing/lease semantics.** The lease model assumes independent process lifetimes; tying the
     broker to one Pi session's lifetime breaks multi-session orchestration and broker restart
     recovery (blueprint §25 "Broker restart — existing agents can reconnect").
  5. **Spec friction.** The extension spec says *do not* start long-lived resources in the factory,
     and the broker is exactly that. Forcing it in-process fights the model.

### Option C — Hybrid (broker in a *sibling* supervised child of the *same* Pi launch)

- Functionally a variant of A where the daemon is spawned by the extension's own `pi.exec` rather
  than an external supervisor. Acceptable and is the *practical* A, but the broker should still be
  an independent process whose lifetime is *not* strictly bound to a single Pi session (so it can
  serve multiple sessions / survive one session's exit). Covered by A's "attach if already
  running" rule.

**Recommendation: Option A (Option C as the launch mechanics).** It is the only topology that
preserves the V1 decision, reuses existing code, and satisfies the blueprint's acceptance tests
(§25) for isolation, reconnect, and broker restart.

---

## 6. Proposed extension shape (sketch)

### 6.1 Packaging / manifest

A **pi package** (npm or git) listed in the consumer's `settings.json` `packages`, OR placed at
`.pi/extensions/multi-agent-v2/` (project) / `~/.pi/agent/extensions/multi-agent-v2/`
(global). The directory ships:

```
multi-agent-v2/                      # pi package
├── package.json                     # { "pi": { "extensions": ["./src/index.ts"] }, "dependencies": { "@broker/...", "@contracts/..." } }
├── src/
│   ├── index.ts                    # ENTRY: registers orchestrator tools/commands + daemon supervisor
│   ├── orchestrator-tools.ts       # spawn_specialist, get_task_status, list_agents, release_agent, acquire_orchestrator_lease
│   ├── daemon.ts                   # start/attach broker process, healthcheck, session_shutdown cleanup
│   ├── broker-client.ts            # thin wrapper over @broker/broker-transport-unix (reuses existing transport)
│   ├── connector/                  # the §9.3 specialist-side extension
│   │   ├── index.ts               # pi.on lifecycle → StructuredLifecycleEvent; pi.sendUserMessage; agent_publish_result
│   │   └── lifecycle-forwarder.ts # maps pi events → StructuredLifecycleEvent → broker
│   └── state.ts                   # appendEntry/restore of broker session + credentials
└── README.md
```

`package.json` (sketch, non-normative):

```json
{
  "name": "multi-agent-v2",
  "version": "0.1.0",
  "type": "module",
  "dependencies": {
    "@broker/broker-transport-unix": "*",
    "@broker/broker-core": "*",
    "@contracts/*": "*",
    "typebox": "^0.x"
  },
  "pi": { "extensions": ["./src/index.ts", "./src/connector/index.ts"] }
}
```

> **Packaging decision deferred to WB-0052:** whether to ship as one package with two extension
> entry points (orchestrator + connector) or as two packages. The connector must be loadable into
> *spawned* specialist sessions, which means it must be discoverable wherever those sessions
> launch (global or per-project). This is an open question (§8).

### 6.2 Orchestrator-side tool/command list (the LLM control surface)

Registered by `src/index.ts` against the broker over the **existing** Unix socket:

| Name | Kind | Purpose | Broker call |
|---|---|---|---|
| `acquire_orchestrator_lease` | tool | Take project orchestrator lease (fencing token) | `OrchestratorLeaseService.acquire` |
| `spawn_specialist` | tool | Spawn persona as a specialist (creates cmux pane + Pi session + connector) | `requestSpawn` |
| `send_task` / `steer_specialist` | tool | Deliver/steer a message to an active agent | `broker.send` (`requestedDelivery`) |
| `get_task_status` | tool | Read run/result state | `getRun`, `getRunResult`, `listTaskRuns` |
| `list_agents` | tool | Enumerate registered agents + statuses | `registry.list` |
| `register_artifact` | tool | Persist a durable artifact | `artifact-store.registerArtifact` |
| `release_agent` | tool | Graceful release (drain→settle→publish→close) | `requestRelease({mode:"graceful"})` |
| `abort_agent` | tool | Forced release (SIGKILL + close pane) | `requestRelease({mode:"immediate"})` |
| `/orchestrate <goal>` | command | High-level flow: lease → decompose → spawn → wait/steer → collect → release | orchestrates the above via `ctx.waitForIdle` |
| `/release <agentId>` | command | Human trigger for release | `requestRelease` |

Parameter schemas use `Type`/`StringEnum` from `typebox`/`@earendil-works/pi-ai` (spec
mandates `StringEnum` for Google compatibility). Tools that mutate must participate in
`withFileMutationQueue` if they touch files (spec). All tools throw on broker RPC error so the LLM
sees `isError`.

### 6.3 Connector-side (specialist) surface — `src/connector/index.ts`

This is the realization of blueprint §9.3 inside Pi's extension model:

| Hook / tool | Behavior |
|---|---|
| `pi.on("session_start")` | Establish broker socket, `register` pre-allocated agent (reuse `agent-connector` connect+register), restore credential from `appendEntry` if reconnecting. |
| `pi.on("agent_start")` | Emit `StructuredLifecycleEvent { type:"run.started", runId }` when a run begins. |
| `pi.on("agent_settled")` | Emit `agent.settled` (note: **no run transition** — WB-0037 invariant preserved). |
| `pi.on("session_shutdown")` | Emit `session.terminated`; persist state; do **not** kill the broker (it is external). |
| `pi.on("tool_call")` | Gate: block any `agent_publish_result` unless the agent holds a valid run context (fencing at the tool layer). |
| `broker.onNotification("message")` | On inbound `task`/`instruction`/`question`: `pi.sendUserMessage(text, { deliverAs })` mapped from `requestedDelivery`. |
| `pi.registerTool("agent_publish_result")` | Forward the structured result to broker `publishRunResult` (today done inline in `agent-connector.ts`; lifts it into the LLM tool surface). |
| `pi.registerTool("register_artifact")` | Forward artifact to broker. |

### 6.4 Lifecycle-forwarding design referencing `lifecycle-event-mapper.ts`

The connector turns Pi's native hooks into the **exact** `StructuredLifecycleEvent` vocabulary the
existing mapper consumes — **no changes to `lifecycle-event-mapper.ts` are required**:

```
Pi native hook                 StructuredLifecycleEvent.type        Mapper target
─────────────────────────────────────────────────────────────────────────────────
pi.on("session_start")     →  session.initialized                agent: starting
agent registered/ready      →  agent.ready                       agent: ready
idle / no active run        →  agent.idle                        agent: idle
pi.on("agent_start")       →  run.started (+runId)              run: started  (RUN_TRANSITIONS)
turn working               →  run.working                       agent: working; run: active
settling/compacting       →  run.settling                      agent: settling; run: settling
pi.on("agent_settled")    →  agent.settled                     agent: settled  (run: NULL — invariant)
run failed                →  run.failed                         agent: failed; run: failed
disconnect/drop           →  agent.disconnected                agent: disconnected
pi.on("session_shutdown") →  session.terminated                agent: terminated
```

Forwarding pseudocode (connector side, reuses the pure mapper server-side):

```ts
// connector/lifecycle-forwarder.ts
import type { StructuredLifecycleEvent } from "@broker/broker-core/lifecycle-event-mapper";

// pi.on("agent_start", …) → run.started
function toEvent(hook: string, agentId, runId?): StructuredLifecycleEvent {
  const map: Record<string, StructuredLifecycleEvent["type"]> = {
    session_start: "session.initialized",
    agent_ready:   "agent.ready",
    agent_idle:    "agent.idle",
    agent_start:   "run.started",
    agent_working: "run.working",
    agent_settled: "agent.settled",   // runId IGNORED by mapper (WB-0037)
    agent_failed:  "run.failed",
    disconnected:  "agent.disconnected",
    shutdown:      "session.terminated",
  };
  return { type: map[hook], agentId, runId: runId ?? null };
}
// Then send over the socket; broker runs mapLifecycleEvent(event, currentState)
// → validated LifecycleIntent[] → applies to agent/run state machines.
```

The broker side already has `mapLifecycleEvent` (pure, validated by `canTransitionAgent`/
`canTransitionRun`). The only *new* broker work is an ingestion endpoint that accepts a
`StructuredLifecycleEvent` and calls the mapper — a thin addition to `broker.ts` lifecycle
emission, not a rewrite.

---

## 7. Gaps, risks, and rough effort

| # | Gap / risk | Impact | Mitigation | Rough effort |
|---|---|---|---|---|
| 1 | **Daemon lifetime inside a Pi session.** Spec forbids long-lived resources in the factory; broker must start on `session_start` and be cleaned on `session_shutdown`, but the broker should *outlive* a single session to serve multiple orchestrators / survive restart. | High — wrong lifetime = lost state or orphan processes. | "Attach-if-running" supervisor: `daemon.ts` checks a lock/health file; starts only if absent; on `session_shutdown` stops **only if it started it** (track ownership). | S (1–2 d) |
| 2 | **Persistence (SQLite/WAL) shared across sessions.** Multiple Pi sessions may touch the same broker DB. | Med — WAL handles concurrency, but path/cwd + `journal_mode` must be configured once. | Reuse `persistence-sqlite` as-is; single canonical DB path under user state dir (open Q#7 in blueprint). | S (already built) |
| 3 | **Fencing / lease across sessions.** Lease+fencing assumes independent process lifetimes; a Pi session dying mid-orchestration must not strand the lease. | Med — stranded lease blocks re-acquire until TTL. | Existing `OrchestratorLeaseService` TTL + renewal loop already handle this; connector `session_shutdown` emits `session.terminated` so broker can reconcile. | S (already built) |
| 4 | **cmux integration from the extension.** Today `ProcessPiCli`→`agent-connector-bin` and `CmuxSurfaceManager` are broker-internal. | Low — cmux stays broker-side; extension just triggers `spawn_specialist`. | No change to cmux; the connector becomes a Pi extension *instead of* `agent-connector-bin`, but the broker still spawns the Pi process via `ProcessPiCli` (now `pi -e connector`). | M (rewire spawn) |
| 5 | **Packaging / distribution.** How the extension reaches the spawned specialist sessions (global vs project `.pi/extensions`). | Med — connector must be discoverable wherever specialists launch. | Ship as a `pi install`-able package; document required `settings.json`. (Open Q in §8.) | S (packaging only) |
| 6 | **M8 (auto-orchestrator) impact.** Today no auto-orchestrator; WB-0046/WB-0047 (M7 deps/artifacts) coded but `ready`. | Med — the extension surface *is* the future M8 interface. | The `/orchestrate` command + tool set is the M8 seam; building the extension now de-risks M8 by fixing the control surface early. | Enables M8 |
| 7 | **Non-interactive mode.** `json`/`print` modes have `hasUI=false`; daemon start + tool calls must not require a TUI. | Med — CI/headless orchestration. | Guard `ctx.ui` behind `ctx.hasUI`; broker daemon uses `pi.exec` (works headless). | S |
| 8 | **Reconnect after interruption.** Connector must re-establish with same identity + replay unacked messages. | Med — blueprint §25 acceptance. | Reuse `reconnect.test.ts` path; `appendEntry` persists `connectionId`/credential; `session_start` restores. | S (already built) |
| 9 | **Tool-layer fencing.** A specialist must not publish a result for a run it doesn't own. | Med — privilege escalation (M6 "prevention of control-plane privilege escalation"). | `pi.on("tool_call")` gate (§6.3) + broker `publishRunResult` already resolves trusted run/task from the authenticated principal. | S |
| 10 | **Two-entry extension loading order.** Orchestrator tools vs connector must not collide on command names; both load per session. | Low — spec supports multiple same-named commands (`:1`/`:2` suffixes). | Namespace: orchestrator commands under `/ma2:*`, connector tools prefaced `agent_*`. | S |

**Total spike-to-first-cut effort estimate:** roughly **1 focused follow-up spike (WB-0052: daemon
supervisor + packaging)** plus **~1–2 engineer-weeks** to lift `agent-connector.ts` into a Pi
extension and add the orchestrator tool/command surface + the thin `StructuredLifecycleEvent`
ingestion endpoint. No broker-core domain logic changes.

---

## 8. Open questions

1. **Broker sharing vs per-session.** Should one broker daemon serve the whole machine/project
   (persistent, shared DB) or one per project session? Affects daemon supervisor ownership (gap #1).
2. **Connector discoverability.** Must the connector extension be global (`~/.pi/agent/extensions`)
   or can spawned specialist sessions reliably load a project-local/package-bundled extension? This
   determines the packaging answer.
3. **Broker DB location.** Blueprint open Q#7: artifacts/project state in the project or a
   user-level state dir? The extension's `daemon.ts` needs a canonical path.
4. **Who boots the broker first?** If the orchestrator extension attaches-to-existing, what starts
   the very first broker (a systemd/launchd unit, a manual `pi` flag, or lazy first-session
   start)? 
5. **M8 seam ownership.** Does `/orchestrate` live in the extension (recommended) or remain a
   separate orchestrator agent? This spike recommends the extension owns it.
6. **Lifecycle event ingestion endpoint.** Add a new broker RPC (`ingestLifecycle`) vs reuse
   `audit.record` + a mapper call inside `broker.ts`. Recommend a tiny dedicated endpoint.
7. **Trust gating.** Project-local extension requires project trust (spec `project_trust`). Should
   the connector auto-trust the spawned workspace, and how does that interact with
   `.pi/extensions` trust resolution?

### 8.1 Decisions locked (recorded from WB-0051 review)

The following open questions are resolved and now constrain the implementation tickets:

- **Q#2 Connector discoverability → PROJECT.** The connector extension ships at the project level
  (`.pi/extensions/multi-agent-v2/`), not global. Because specialist cmux panes spawn inside the
  project context, project-local extensions are discoverable by spawned sessions. Packaging = a
  single pi package exposing two extension entry points (orchestrator `src/index.ts` + connector
  `src/connector/index.ts`).
- **Q#3 Broker DB location → PROJECT-LOCAL.** The broker SQLite/WAL database lives under the
  project state dir (e.g. `.pi/multi-agent-v2/db.sqlite`), resolving blueprint open Q#7 in favor of
  project-local. One canonical path, `journal_mode=WAL`.
- **Q#4 Who boots the broker → THE PROJECT PI SESSION.** The first project Pi session to start (the
  orchestrator session) boots the broker on its `session_start` via the daemon supervisor (lazy
  first-session start). No external systemd/launchd unit required.
- **Q#1 Broker sharing → ONE BROKER PER PROJECT** (derived from Q#2–Q#4). The daemon supervisor
  uses attach-if-running and tracks ownership: it launches only if no project broker is running, and
  on `session_shutdown` stops the broker only if this session started it (otherwise it persists for
  other sessions). This preserves multi-session orchestration and broker-restart recovery
  (blueprint §25).

Unresolved (deferred, not blocking): Q#5 M8 seam ownership (recommended: extension owns
`/orchestrate`), Q#6 lifecycle ingestion endpoint shape (recommended: dedicated `ingestLifecycle`
RPC), Q#7 trust gating for project-local extension (auto-trust the spawned workspace).

---

## 9. References

**multi-agent-v2 (verified in repo):**
- `README.md` — standalone control-plane description; "Pi extension broker connection" (§Commands/Next milestone); `npm run demo` / `--live` paths.
- `multi-agent-orchestration-blueprint-v2-with-code-guidelines.md`:
  - §9.1 Pi Runtime Adapter (interfaces, `RuntimeDelivery`, normalization rules)
  - §9.2 Runtime implementations (A: Pi CLI + orchestration extension; B: Pi SDK worker)
  - §9.3 Pi extension responsibilities (the bridge contract)
  - §10.1 cmux Surface Manager
  - §25 Essential acceptance tests (lease, idempotent spawn, messaging, workspace isolation, graceful/forced release, disconnect/reconnect, broker restart)
  - §26 V1 architecture decisions (Runtime = **Pi CLI + orchestration extension**; terminal = one cmux pane/agent; agent-status authority = **structured Pi lifecycle events**)
  - §27 Open decisions (incl. decision #1: "Whether the Pi CLI extension provides every required control operation or a Pi SDK worker is needed")
  - §29 Implementation references → "Pi extension lifecycle, tools, commands, user-message injection, and runtime controls: **Pi Extensions documentation**"
- `packages/broker-core/src/application/lifecycle-event-mapper.ts` — existing Pi→broker lifecycle bridge (M6R-3, §9.3); `StructuredLifecycleEvent`, `LifecycleIntent`, `AGENT_TRANSITIONS`/`RUN_TRANSITIONS`, WB-0037 settle≠complete invariant.
- `packages/broker-core/src/application/broker.ts` — `requestSpawn` (surface→runtime→register→initial-task→lifecycle events), `requestRelease`, reconciliation.
- `packages/runtime/src/pi-runtime-adapter.ts`, `pi-cli.ts`, `agent-connector.ts` — current CLI+connector spawn/bridge (ADR-0005 Option A realization).
- `packages/cmux/src/cmux-surface-manager.ts` — pane-per-agent (external to extension).
- `packages/broker-transport-unix/` — JSON-RPC socket protocol (`send`, `register`, `heartbeat`, `publishRunResult`, `acknowledge`).
- `docs/decisions/0005-pi-runtime-strategy.md` (ADR-0005, M6R-1) — Option A adopted; refined `ResolvedLaunchConfig`; "broker owns policy resolution," "process isolation" rationale; explicitly *rejects* in-process SDK worker initially.

**Pi extension spec (installed pi-coding-agent):**
- `~/.nvm/.../pi-coding-agent/docs/extensions.md` — capability model: lifecycle events (`session_start`, `agent_start/end/settled`, `session_shutdown`, `before_agent_start`), `registerTool`, `registerCommand`, `sendUserMessage`/`sendMessage` (delivery modes), runtime controls (`exec`, `setModel`, `setThinkingLevel`, `setActiveTools`, `shutdown`, `waitForIdle`, `newSession`/`fork`/`switchSession`), `appendEntry`/`registerEntryRenderer` (state), `tool_call` interception/blocking, mode behavior (`tui`/`rpc`/`json`/`print`), packaging (`~/.pi/agent/extensions`, `.pi/extensions`, `settings.json` `extensions`/`packages`, pi packages), and the **explicit rule: do not start long-lived resources in the factory**.
- `~/.nvm/.../pi-coding-agent/examples/extensions/` — `tools.ts` (tool toggling UI), `send-user-message.ts` (injection), `dynamic-tools.ts`, `todo.ts` (stateful persistence), `event-bus.ts` (inter-extension comms), `plan-mode/` (full event/command/flag usage).

**Workboard context:**
- WB-0050 (getting-started docs — would document the extension path once decided)
- WB-0046 / WB-0047 (M7 deps/artifacts, coded but `ready`)
- ADR-0005 / M6R-1 (runtime strategy), M6R-2 (real Pi in cmux), M6R-3 (lifecycle mapper), M6R-5 (event subscriptions).

---

*Spike produced per WB-0051. No code or manifest changes were made; analysis is from source
reading + the Pi extension spec only. No demo or command was executed.*
