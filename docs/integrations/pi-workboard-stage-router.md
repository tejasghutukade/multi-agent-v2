# pi-workboard ↔ multi-agent-v2 integration guide

**Audience:** Agents / engineers implementing the pi-workboard auto-manager (ticket stage router).

**Purpose:** Tell workboard exactly how to put a specialist to work on a ticket stage, how to read completion / send-back signals, and what stays owned by each project.

**Product authority:** `docs/plans/2026-07-22-001-feat-dual-router-stage-support-surface-plan.md`

---

## 1. Ownership split (read this first)

| Concern | Owner |
|---|---|
| Tickets, columns, WIP, ticket-type pipelines, auto-advance, cross-stage send-back | **pi-workboard** |
| Spawn / run a persona for one stage, artifacts, structured publish, follow-up runs, correlatable completion | **multi-agent-v2 (MA2)** |
| Multi-agent jobs with no board (orch plans stages + orch rework loops) | **MA2 orchestrator** (separate path; do not rely on it for board tickets) |

MA2 does **not** know about ticket ids, columns, or ticket types. Workboard-specific values travel only in opaque fields (`externalReference`, `RunResult.data`).

Do **not** call MA2’s Pi tools (`spawn_specialist`, `send_task`, …) from workboard. Those tools belong to the MA2 orchestrator session. Workboard talks to the **same project broker** over the Unix socket as an external **stage_router** (peer privileged role, concurrent with MA2 orch).

```text
Ticket column change / timer / publish signal
        │
        ▼
  workboard router (your code)
        │  BrokerClient: stage_router lease → requestSpawn / send / release / subscribe
        ▼
  MA2 broker (per project) ──► cmux pane + specialist Pi + connector
        │
        ▼
  RunResult + events (your subscribe handler)
        │
        ▼
  workboard advances / sends back the ticket
```

---

## 2. Prerequisites

1. **MA2 extension installed** in the project (built `packages/multi-agent-v2/dist` under `.pi/extensions/multi-agent-v2` or equivalent). Personas (`scout`, `worker`, `reviewer`, …) must be loadable by the broker.
2. **Broker running** for that project. Today the MA2 Pi session boots it on `session_start` and listens on:

   ```text
   <projectCwd>/.pi/multi-agent-v2/broker.sock
   ```

   DB: `<projectCwd>/.pi/multi-agent-v2/db.sqlite`

3. **Project id** is derived from absolute cwd:

   ```text
   ma2- + sha256(resolve(cwd)).hex.slice(0, 10)
   ```

   Same formula as MA2 (`projectIdForCwd`). Workboard must use the same `projectId` for lease/spawn.

4. **Peer lease slots (concurrent with orch).** Each project has two control-plane lease slots: `orchestrator` (MA2 orch) and `stage_router` (workboard). Workboard acquires the **stage_router** lease via `acquireStageRouterLease` — not the orch lease. Both routers may `requestSpawn` / `send` / `requestRelease` at the same time. Orch-only ops (`reconcile`, `recover`, `retryOrphanedTasks`) stay with MA2. Convention: each router should only release agents it spawned (v1 does not enforce spawn-owner tracking).

---

## 3. Connect and authenticate

Use `SocketBrokerClient` (or any client implementing `BrokerClient`) against the project socket.

```ts
import { SocketBrokerClient } from "@broker-core/application/broker-client";
import { stageRouterAgentId } from "@contracts/ids";
// or your vendored equivalent that speaks the same JSON-RPC over the unix socket

const socketPath = join(projectCwd, ".pi/multi-agent-v2/broker.sock");
const client = new SocketBrokerClient(socketPath);
await client.connect(); // if your client requires an explicit connect

const projectId = /* same as MA2 projectIdForCwd(projectCwd) */;
const holderAgentId = stageRouterAgentId(projectId); // `{projectId}:stage-router`
const holderInstanceId = /* unique per workboard manager process, e.g. wb-mgr-<uuid> */;

const lease = await client.acquireStageRouterLease(projectId, holderAgentId, holderInstanceId);
const auth = {
  projectId,
  kind: "stage_router" as const,
  holderAgentId,
  holderInstanceId,
  fencingToken: lease.fencingToken,
};
await client.authenticate(auth);
```

Keep the lease alive (renew / re-authenticate as your process model requires). Stale fencing tokens cause privileged calls to be rejected.

Subscribe **before** spawning so you do not miss publish/terminal events:

```ts
const unsub = client.subscribe((event) => {
  // filter by type / taskId / externalReference — see §6
});
```

---

## 4. Put an agent to work on a ticket stage

### 4.1 Map column → persona

v1: **one persona per ticket stage**. Example mapping (yours to define per ticket type):

| Board column / stage | Persona id |
|---|---|
| Refinement / research | `scout` |
| Implementation | `worker` |
| Review | `reviewer` |

Persona ids must exist in the broker’s persona catalog at boot. Built-ins ship in MA2’s package `personas/`. **Custom / workboard personas:** see §4.1.1.

### 4.1.1 Registering workboard (or other) personas

MA2 does not call into workboard to discover personas. Configure directories once; MA2 merges them with package personas when the broker starts.

1. Ship YAML files (same shape as [`packages/multi-agent-v2/personas/worker.yaml`](../../packages/multi-agent-v2/personas/worker.yaml) / `PersonaDefinition` in `packages/contracts/src/persona.ts`) under a folder you own, e.g. `.pi/extensions/pi-workboard/personas/`.
2. Add paths to the project `.pi/settings.json`:

```json
{
  "packages": ["…"],
  "multi-agent-v2": {
    "personaDirectories": [".pi/extensions/pi-workboard/personas"]
  }
}
```

3. Restart the MA2 broker / Pi session (quit Pi or kill `ma2-broker`). New or changed YAML is not hot-reloaded.
4. `requestSpawn({ persona: "<id>", ... })` with your persona id.

**Rules**

- Paths are relative to project cwd (or absolute). Missing dirs are skipped with a warning.
- Load order: package personas first, then each `personaDirectories` entry in order; **later same `id` wins**.
- Malformed YAML: that file is skipped (broker log: `skipping malformed persona`); other files still load; broker still boots.
- Prefer unique ids (`refinement`, …). Overriding a built-in id replaces the package persona.
- Board specialists still need `agent_publish_result` / `agent_register_artifact` (and connector) for stage signals.
- Escape hatch for CI: set `MA2_PERSONAS_DIRS` (path-delimiter-separated absolute dirs) instead of the settings list; the daemon still prepends the package personas dir.

### 4.2 `requestSpawn` (this is “spawn_agent”)

There is no separate `spawn_agent` RPC. The API is **`requestSpawn`**.

```ts
const idempotencyKey = `wb-${ticketId}-${stage}-${attempt}`; // durable; retries safe

const receipt = await client.requestSpawn(auth, {
  projectId,
  persona: "worker", // or scout / reviewer / custom
  idempotencyKey,
  persistent: false, // or true — see §4.4
  externalReference: {
    system: "pi-workboard",
    entityType: "ticket",
    entityId: String(ticketId),
    // optional:
    executionId: String(stageRunId),
    metadata: {
      column: "in-progress",
      ticketType: "feature",
      stage: "implementation",
    },
  },
  initialTask: {
    title: `Ticket ${ticketId}: ${stageTitle}`,
    description: [
      ticketBody,
      priorBundleSummary, // from earlier stage RunResult.summary / artifacts
      "When done, publish with agent_publish_result.",
      'On success use outcome completed and data {"kind":"stage-manifest",...}.',
      'If a prior stage must redo work, use outcome partial and data',
      '{"kind":"needs-prior-stage","targetPersona":"<persona>","feedback":"..."}.',
      "Do not use rework-requested on the board path.",
    ].join("\n\n"),
  },
  // Workspace continuity across stages (recommended):
  // attachWorkspaceId: previousStageWorkspaceId,  // XOR with workspaceMode
  // standingInstructions: boardPathStandingInstructions, // optional, immutable
});
```

**Save from the receipt / follow-up lookups:**

- `agentId`, `taskId`, `runId`, `workspaceId`
- Your `idempotencyKey` (also recoverable via `getSpawn(idempotencyKey)`)

`externalReference` is opaque to the broker. It round-trips on `getSpawn(...).externalRef` and is included on `task.terminal` when the task terminals — that is how your auto-manager correlates completion back to a ticket without scraping logs.

### 4.3 Follow-up instruction to a live agent

Same as MA2 orch’s `send_task`: use **`client.send`** with an orchestrator principal (not a new spawn).

```ts
await client.send(message, { kind: "orchestrator", auth });
```

Use this for:

- Within-stage continuation (same column, same persona, already published once)
- Steering / extra context mid-run

Do **not** spawn a second agent of the same persona for the same stage if one is still live — send instead.

### 4.4 Temporary vs persistent

| Mode | When | Completion story |
|---|---|---|
| `persistent: false` (default) | Typical board stage: one assignment then release | After publish, call `requestRelease`. Task can reach `task.terminal` with your `externalReference`. |
| `persistent: true` | Same pane reused for within-stage follow-ups | Publish does **not** mean task terminal. Observe via `getRunResult(runId)` / `release.result_published` / `run.completed`. Release when the stage (or ticket) is done. |

For within-stage resume on a persistent agent that already published: `send` a follow-up. MA2 mints a new active run so a second `agent_publish_result` is allowed.

### 4.5 Workspace continuity across ticket stages

MA2 has no ticket-workspace primitive. Workboard should:

1. First stage: let persona defaults allocate (e.g. `worker` → git worktree), capture `workspaceId`.
2. On release of a stage you still need: `preserveWorkspace: true` (default).
3. Next stage spawn: `attachWorkspaceId: <that workspaceId>` (mutually exclusive with `workspaceMode`).
4. When the ticket is fully done: release with `preserveWorkspace: false` and/or `releaseWorkspace`.

---

## 5. Structured `RunResult.data` (board path)

Broker never interprets `data`. Documented kinds live in `@contracts/wire/run-result-data` (guards: `isStageManifest`, `isNeedsPriorStage`, `isReworkRequested`).

### Board path — use these

**Stage complete**

```json
{
  "outcome": "completed",
  "summary": "…",
  "artifactIds": ["art-…"],
  "data": {
    "kind": "stage-manifest",
    "keyPaths": ["src/foo.ts"],
    "openQuestions": [],
    "decisions": ["…"],
    "blockers": []
  }
}
```

Optional arrays may be omitted. Treat `artifactIds` + `summary` as the handoff bundle; `stage-manifest` is structured metadata.

**Cross-stage send-back (board owns the column move)**

```json
{
  "outcome": "partial",
  "summary": "Need more implementation before review",
  "artifactIds": [],
  "data": {
    "kind": "needs-prior-stage",
    "targetPersona": "worker",
    "feedback": "Missing error handling on the auth path; see review notes."
  }
}
```

Your router should:

1. Read `data.targetPersona` + `data.feedback`
2. Move the ticket to the column that maps to that persona
3. Spawn (or send) that persona with the feedback in `initialTask` / message
4. **Not** ask MA2 to hold-and-resume a downstream agent across columns

### Board path — do **not** drive on this

```json
{ "kind": "rework-requested", "targetStage": "scout", "feedback": "…" }
```

That kind is for the **no-board MA2 orchestrator** path (orch `send_task` rework loops). Specialists’ prompts mention both; for board tickets, put standing / task text that prefers **`needs-prior-stage`**. If you ever see `rework-requested` on a board-driven run, treat it as a mis-signal or map it conservatively to a send-back — do not expect MA2 orch behavior.

### Recommended standing instructions (board)

Pass once at spawn via `standingInstructions`:

```text
You are executing a single board ticket stage. When upstream work is insufficient,
publish outcome partial with data.kind=needs-prior-stage (targetPersona + feedback).
Do not use rework-requested. On success publish completed with data.kind=stage-manifest
and register artifacts first.
```

---

## 6. How to observe completion (auto-manager)

Primary path for external routers: **events + getters**. Do not scrape specialist panes or broker logs.

### 6.1 Live subscribe

Interesting event types (`EventType` in `@contracts/events`):

| Event | Use |
|---|---|
| `release.result_published` | Specialist published a result (often earliest structured signal on release paths) |
| `run.completed` / `run.failed` | Run reached a terminal run status |
| `task.terminal` | Task fully done; payload may include `externalReference` — best correlation for temporary stage runs |

On signal:

```ts
const result = await client.getRunResult(runId);
// or
const result = await client.getTaskResult(taskId);
```

Inspect:

- `result.outcome` — `completed` | `failed` | `cancelled` | `partial`
- `result.summary`
- `result.artifactIds`
- `result.data` — use `isStageManifest` / `isNeedsPriorStage`

### 6.2 `task.terminal` payload (correlation)

When present:

```ts
{
  taskId,
  terminalStatus, // completed | failed | cancelled
  outcome,
  summary,
  artifactIds,
  runIds,
  finalRunId?,
  externalReference? // your opaque { system, entityType, entityId, ... }
}
```

Match `externalReference.entityId` (and optional `executionId` / `metadata`) to your ticket / stage-run. Then `getRunResult(finalRunId)` for full `data`.

### 6.3 Durable lookups (restart-safe)

- `getSpawn(idempotencyKey)` → `{ agentId, taskId, runId, externalRef }`
- `getEvents({ types: ["task.terminal"], taskId, ... })` for replay
- `listTaskRuns(taskId)` / `getTaskResult(taskId)`

### 6.4 Important timing note

Publishing a `RunResult` ≠ `task.terminal` while the agent/task is still open (especially `persistent: true`). For board auto-advance:

- Prefer reacting to **`getRunResult` after publish-related events**, then decide advance / send-back
- Call `requestRelease` when the stage assignment is finished so temporary tasks can terminal and emit `task.terminal` with correlation

---

## 7. Recommended workboard loops

### 7.1 Happy path (advance)

```text
1. Ticket enters column C mapped to persona P
2. requestSpawn(P, externalReference={ticket}, initialTask=…, attachWorkspace if needed)
3. Wait for publish (subscribe → getRunResult)
4. If outcome=completed and (no data or isStageManifest(data)):
     store artifactIds / summary / workspaceId on the ticket
     move ticket to next column for its type
5. requestRelease(preserveWorkspace=true) unless you keep the agent for more work
6. Repeat for next stage
```

### 7.2 Send-back

```text
1. Downstream stage publishes partial + needs-prior-stage
2. Workboard moves ticket to column for targetPersona
3. Spawn or send that persona with feedback (+ prior artifacts / workspace attach)
4. Do not keep the downstream agent “waiting” inside MA2 across columns
```

### 7.3 Within-stage retry (same column)

```text
1. Same persona, still live, already published once
2. client.send(follow-up)  // MA2 mints follow-up run if needed
3. Wait for second publish
```

This is **not** a column change. Use for “try again” / extra context without board send-back.

### 7.4 Failure

`outcome: failed` / `cancelled` → your ticket policy (block, retry stage, escalate). No MA2 column semantics.

---

## 8. Release

```ts
await client.requestRelease(auth, {
  projectId,
  agentId,
  mode: "immediate", // or "graceful" when you need full drain
  preserveWorkspace: true, // keep worktree for next stage
  reason: "stage complete",
});
```

Set `preserveWorkspace: false` only when the ticket no longer needs that tree.

---

## 9. What workboard must implement vs what MA2 already does

| You implement | MA2 already does |
|---|---|
| Ticket-type → stage/persona pipeline | Persona launch, pane, connector |
| Column auto-advance rules | Artifact register + run result persistence |
| Mapping `needs-prior-stage` → earlier column | Structured `data` kinds + notify for orch |
| Correlating `externalReference` → ticket | Persisting `externalReference`; `task.terminal` population |
| Subscribing and acting on events | Emitting events; `getRunResult` / `getSpawn` |
| Preferring `needs-prior-stage` in task/standing text | Specialist prompts that document both kinds |

---

## 10. Minimal integration checklist

- [ ] Resolve project socket + `projectId` the same way MA2 does
- [ ] If using custom personas: set `.pi/settings.json` → `multi-agent-v2.personaDirectories` and restart broker
- [ ] Acquire **stage_router** lease (`acquireStageRouterLease`) + authenticate with `kind: "stage_router"` (concurrent with MA2 orch)
- [ ] `subscribe` before spawn
- [ ] Every stage spawn sets unique `idempotencyKey` + `externalReference` for the ticket
- [ ] Task / standing text instructs `stage-manifest` / `needs-prior-stage` (not orch rework)
- [ ] On publish: `getRunResult` → branch on completed vs needs-prior-stage vs failed
- [ ] Advance or move ticket in **workboard**; never expect MA2 to change columns
- [ ] Chain stages with `attachWorkspaceId` + `preserveWorkspace`
- [ ] Release agents when the stage assignment ends; use `task.terminal` when you need durable correlation after settle
- [ ] Do not take the **orchestrator** lease — leave that slot for MA2 orch concurrent jobs

---

## 11. Type / code references (in this repo)

| Topic | Location |
|---|---|
| `SpawnRequest`, `ExternalReference`, `BrokerClient` | `packages/contracts/src/ports/broker-client.ts` |
| `RunResult` | `packages/contracts/src/runs.ts` |
| `stage-manifest` / `needs-prior-stage` / `rework-requested` | `packages/contracts/src/wire/run-result-data.ts` |
| `task.terminal` payload | `packages/contracts/src/events.ts` (`TaskTerminalEvent`, `EventType.TaskTerminal`) |
| Method access (spawn = privileged router) | `packages/contracts/src/ports/connection-identity.ts` |
| `stageRouterAgentId` | `packages/contracts/src/ids.ts` |
| Lease kinds / auth | `packages/contracts/src/leases.ts` |
| Socket paths / project id | `packages/multi-agent-v2/src/config.ts` |
| Persona directory config (settings → dirs) | `packages/multi-agent-v2/src/persona-directories.ts` |
| Orch tool shape (conceptual mirror only) | `packages/multi-agent-v2/src/orchestrator-tools.ts` (`spawn_specialist` → `requestSpawn`, `send_task` → `send`) |
| Live signal proof steps | `packages/multi-agent-v2/README.md` — External-router signal proof (E1–E4) |
| Automated correlation tests | `packages/broker-core/src/application/external-correlation.test.ts` |

---

## 12. Non-goals / out of scope

- Importing or vendoring pi-workboard into MA2
- Broker enums for ticket / column / approval
- MA2 owning ticket-type workflow templates
- One persona walking multiple board steps inside a single assignment (deferred)

If something is missing for auto-manager (e.g. a dedicated StageResult type), prefer composing `externalReference` + `RunResult.data` + events first — that is the supported extension surface.

---

## 13. Future improvement (parked) — same-session tools path

**Status:** deferred. v1 keeps the BrokerClient / socket / lease path above.

When both extensions share one project Pi session, workboard should not need its own lease or `broker.sock`. Preferred shape later:

1. Workboard calls MA2 tools (`spawn_specialist`, `send_task`, `release_agent`, …); MA2 already holds the orch lease inside those tools.
2. Expose `externalReference` (and any other correlation fields) on `spawn_specialist` so board tickets correlate without a raw broker client.
3. Give workboard a clean completion surface for auto-manager (structured notify / hook / tool), so it need not subscribe on the socket itself.

Revisit when hardening board auto-manager UX; do not block on this for the current BrokerClient integration.
