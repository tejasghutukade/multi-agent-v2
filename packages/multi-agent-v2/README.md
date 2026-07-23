# multi-agent-v2 — Pi Extension Package

A single Pi **package** that ships the `multi-agent-v2` orchestration platform as two
Pi extension entry points in one package:

- **Orchestrator surface** — `src/index.ts` (registered into the orchestrator or session that
  drives the broker).
- **Specialist connector** — `src/connector/index.ts` (loaded into every spawned specialist
  Pi session).

This package is the **thin-bridge implementation** produced by WB-0062 (coordinating
WB-0063..WB-0071). It wraps the existing external broker over its Unix-socket transport;
the broker remains the sole authority on lease, fencing, agent/run state, and
reconciliation. The extension only spawns/attaches the broker process, forwards lifecycle
events, and invokes RPCs.

## Layout

```
multi-agent-v2/
├── package.json                      # declares pi.extensions (orchestrator + connector)
├── src/
│   ├── index.ts                     # ENTRY: orchestrator tools/commands + daemon supervisor
│   ├── config.ts                    # project-local broker paths + derived project id (WB-0082)
│   ├── daemon.ts                    # WB-0064: boot/attach broker on session_start; cleanup on shutdown
│   ├── lease.ts                     # WB-0066: acquire/renew orchestrator lease via broker RPC
│   ├── orchestrator-tools.ts        # WB-0066: spawn_specialist, send_task, release_agent, ...
│   ├── commands.ts                  # WB-0067: /orchestrate + /release (M8 seam)
│   ├── integration.test.ts          # WB-0070: end-to-end spawn → release over the socket
│   └── connector/
│       ├── index.ts                # ENTRY: specialist-side; register/heartbeat/publish/lifecycle
│       └── lifecycle-forwarder.ts  # WB-0069: Pi hooks → StructuredLifecycleEvent → broker
└── README.md
```

## Locked decisions honored (WB-0051 §8.1)

- **Q#2 Project-level connector.** The connector ships with the extension package
  (`dist/connector/index.js`). With `pi install -l`, the daemon sets
  `MA2_CONNECTOR_EXT` to that absolute path. Copy installs still land under
  `.pi/extensions/multi-agent-v2/` as a fallback for ProcessPiCli.
- **Q#3 Project-local broker DB.** The broker SQLite/WAL database lives under
  `.pi/multi-agent-v2/db.sqlite` (one canonical path; WAL enabled by `openSqlite`).
- **Q#4 Project Pi session boots the broker.** The first project Pi session to start
  (the orchestrator session) boots the broker on `session_start` via the daemon
  supervisor (lazy first-session start).
- **Q#1 One broker per project.** The daemon supervisor uses attach-if-running and
  tracks ownership (PID file): it launches only if no project broker is running, and on
  `session_shutdown` stops the broker only if this session started it.

## Broker authority

The broker process (`apps/broker/src/main.ts`, or the installable
`@broker/cli` `ma2-broker` bin from WB-0077) is the only component that boots
`createBrokerCompositionRoot` + `startBroker` + `createBrokerServer`. The extension-facing
RPCs delegate to broker-core methods/state machines:

- `acquireOrchestratorLease` → `OrchestratorLeaseService.acquireOrchestrator` (renewal when the
  orchestrator session owns the broker's instance id; split-brain prevented there).
- `ingestLifecycle` → `mapLifecycleEvent` + existing `registry.updateStatus`/`updateRunStatus`
  (WB-0037 settle≠complete invariant preserved by the mapper).
- `registerArtifact` → broker artifact store (create + record path/size/sha256 for on-disk refs),
  bound to the authenticated specialist's active task/run (WB-0082).

## Orchestrator mode

Three session kinds (extension may be installed in all of them):

| How you start | Marker | Role |
|---|---|---|
| plain `pi` | neither | Regular Pi — orch entry is a **full no-op** (no broker, no tools) |
| `MA2_LIVE=1 pi` | `MA2_LIVE` only | **Orchestrator** — broker + tools + commands + orch prompt |
| Spawned by orchestrator | `MA2_AGENT_ID` (+ project/socket/persona) | **Specialist in the multi-agent system** — connector only |

A hand-started `pi` in another terminal is **not** in the system, even with the
extension installed. Only spawn sets `MA2_AGENT_ID` / `MA2_PROJECT_ID` /
`MA2_SOCKET_PATH` via `ProcessPiCli`.

When the orchestrator boots the broker it always passes `MA2_LIVE=true` (real
cmux panes + `ProcessPiCli`). Each `spawn_specialist` creates a pane and launches
`pi` inside it with the connector via `--extension <absolute-path>`. The daemon
sets `MA2_CONNECTOR_EXT` to the package’s `dist/connector/index.js` (works with
`pi install -l`). If unset, ProcessPiCli falls back to
`<project>/.pi/extensions/multi-agent-v2` (copy install). `MA2_CONNECTOR_EXT`
still overrides the connector path.

Work loop: broker materializes the initial task into a durable task + active run,
delivers it on register, connector injects it as a user turn. Specialist calls
`agent_publish_result`; broker pushes `run_result_notify` to the orchestrator —
that inbound message is done (what `/orchestrate` waits for). Pi `agent_settled`
is lifecycle / release plumbing only — not run complete.

`SafePiCli` remains an internal **test double** (`ensureBroker(cwd, { live: false })`
in automated tests) — not a user-facing mode.

## Build (required before install)

The extension is **built and bundled** before install. Pi's extension loader does
not resolve the repo's `tsconfig` path aliases (`@broker/*`, `@contracts/*`), so
the bundle inlines those deps into a self-contained `dist/`:

```bash
npm run --workspace=packages/multi-agent-v2 build   # or: cd packages/multi-agent-v2 && npm run build
# -> emits dist/index.js + dist/connector/index.js (broker/contracts bundled in)
```

(DTS is intentionally not emitted — Pi loads the extension as runtime JS and only
calls its default-export factory; it does not consume the extension's type
declarations.)

## Install (project level only)

The extension bundle (`dist/`) is **self-contained** and also ships the broker
binary at `dist/bin/ma2-broker`. The daemon discovers that bundled bin first
(WB-0081), so **no separate `npm i` and no npm publish are required** — a single
`pi install` of the built extension package is enough to boot a broker in ANY
project.

### One-command local install (recommended)

From inside your target project:

```bash
# Build first (repo root): rebuilds broker-cli + extension and copies ma2-broker
cd /path/to/multi-agent-v2
npm run build:extension

# In your project:
pi install /path/to/multi-agent-v2/packages/multi-agent-v2
```

`pi install <local dir>` copies the built `dist/` (including `dist/bin/ma2-broker`)
and `package.json` into `.pi/extensions/multi-agent-v2`. That directory is
**auto-discovered** by pi — do NOT also add the source directory (e.g.
`packages/multi-agent-v2`) to `.pi/settings.json` `packages`, or pi loads the
extension twice and every tool errors with a name conflict. On the next
`session_start` the daemon boots the broker from the bundled bin — no
`node_modules` or registry needed.

> Re-installs: `pi install` copies at install time, so after rebuilding the
> extension you must refresh the copy (`rm -rf .pi/extensions/multi-agent-v2/dist
> && cp -R <repo>/packages/multi-agent-v2/dist .pi/extensions/multi-agent-v2/dist
> && cp <repo>/packages/multi-agent-v2/package.json .pi/extensions/multi-agent-v2/`)
> or re-run `pi install`.

### Local link install (`pi install -l`) — for iterative manual testing

Same pattern as the prototype: link the package instead of copying it, so rebuilds
are picked up without re-installing.

```bash
# 1. Build in the monorepo (single entry — always refreshes dist/bin/ma2-broker)
cd /path/to/multi-agent-v2
npm run build:extension
ls packages/multi-agent-v2/dist/bin/ma2-broker
cat packages/multi-agent-v2/dist/bin/ma2-broker.stamp.json

# 2. From the target project (e.g. pi-telegram), link the package
cd /path/to/your-project
pi install -l /path/to/multi-agent-v2/packages/multi-agent-v2
```

`-l` adds a local path to that project’s `.pi/settings.json` `packages[]`; it does
**not** copy into `.pi/extensions/`. The daemon still resolves
`…/packages/multi-agent-v2/dist/connector/index.js` and passes it to the broker as
`MA2_CONNECTOR_EXT`, so specialist spawn works without a project copy.

**Important:** if a broker is already running from an older session (without
`MA2_CONNECTOR_EXT`), quit Pi / stop that broker and start fresh:

```bash
MA2_LIVE=1 pi
```

Then spawn a specialist (`spawn_specialist` or `/orchestrate`). The pane command
should include `--extension '…/packages/multi-agent-v2/dist/connector/index.js'`.

Do **not** combine `-l` with a copy under `.pi/extensions/multi-agent-v2` for the
same package, or tools may register twice.

### Known-good regression oracle

Status handoff for other agents: [`docs/architecture/production-spine-status.md`](../../docs/architecture/production-spine-status.md).

Run this after every graft before claiming the spine still works. If any step fails, fix before grafting further. Do not invent alternate “done” paths (no polling `get_task_status` for completion).

**Setup (once per rebuild)**

```bash
# from monorepo root
npm run build:extension
# quit Pi / kill any old ma2-broker
# from the target project (e.g. pi-telegram), with link install already done:
MA2_LIVE=1 pi
```

Boot signal: one short toast `multi-agent-v2: broker started (orchestrator)` (or `attached`). Console may show `ma2-broker builtAt=…`. Optional faster connect: `MA2_READY_DELAY_MS=1000`.

**Delivery debug (double-inject / push races):** start with `MA2_DEBUG_DELIVERY=1 MA2_LIVE=1 pi`. Logs go to stderr as `[ma2-delivery:…]` on both the broker (orch terminal) and the specialist pane. Look for `tryPush PUSH` vs `DEDUPE`, `NOTIFY message`, `ENQUEUE` vs `SKIP duplicate enqueue`, and `INJECT start/ok`.

**Script (copy prompts into orch)**

| # | You say / do | Pass if |
|---|--------------|---------|
| 1 | `spawn a scout and ask it to reply with the repo name in a short result` | Orch calls `spawn_specialist`, prints `agentId` / `taskId` / `runId`, tells you the scout is working, **ends its turn** (no waiting/polling). |
| 2 | Watch cmux | New pane opens **to the right**; tab title is agent identity (`scout:…`). Launch is a **single line** with `--no-extensions --no-skills --no-prompt-templates`, `--extension '…/dist/connector/index.js'`, `--tools` including `agent_publish_result`, and `--system-prompt '/…/prompts/<agentId>.system-prompt.txt'` (path only — no multiline quote soup / `cmdand quote>`). |
| 3 | Watch specialist | Toast `connector: registered …`; Task inject **runs once** (same `messageId` not repeated); footer tells it to call `agent_publish_result` with `completed\|failed\|cancelled\|partial`. |
| 4 | Wait for publish | Specialist calls `agent_publish_result`; orch gets toast `result from …:` **and** an inbound run-result follow-up **without pressing Esc**. |
| 5 | `list the agents` | Scout line shows `live` (and task/run ids when present). Default roster is **live-only** — no terminated/offline temporary noise. |
| 6 | `ask that same scout what the README title is` | Orch uses `send_task` to the **existing** live agentId — **not** a second `spawn_specialist`. |
| 7 | After the second result (or skip if step 6 skipped) → `release that scout` | Pane closes; default `list_agents` **omits** the released temporary scout (use `includeTerminated: true` only for history). |

**Workspace / writer smoke (after the scout oracle, or alone)**

Prerequisites: target project is a **git repo** with base branch `main` (or set `MA2_BASE_BRANCH`); root `package.json` has a `"version"` field. Prefer gitignoring `.worktrees/`.

| # | You say / do | Pass if |
|---|--------------|---------|
| W1 | `spawn a worker and update the version number of this project` | Orch calls `spawn_specialist` with persona **`worker`**, returns `workspaceId`, ends turn. |
| W2 | Watch cmux / disk | Specialist pane opens; cwd is under **`<project>/.worktrees/<id-or-name>/`** (not only the main checkout). |
| W3 | Wait for publish | Worker publishes; orch gets inbound result without Esc. |
| W4 | Check disk | `ls .worktrees/` shows the new folder; **inside that folder** `package.json` (or equivalent) has the bumped version. Main checkout may be unchanged — expected. |

Optional checks: `workspaceMode=git-worktree` on a scout isolates under `.worktrees/`; `worktreeName=…` names the folder; release then spawn with `attachWorkspaceId` reuses the same path; `standingInstructions` appear in the specialist system prompt and survive `send_task`.

**Fail fast (common regressions)**

- Publish OK but no orch toast/follow-up → stale broker. Rebuild, quit Pi, kill `ma2-broker`, confirm spawn log / `dist/bin/ma2-broker.stamp.json` has a fresh `builtAt`.
- Task shows on specialist but does not run → inject/busy regression (idle-gate should hold until settle, then inject + ack).
- Initial task appears twice (same `messageId`) → live push vs register-replay race, or inject-queue dedupe regression; rebuild + kill stale broker.
- Pane launch shows `cmdand quote>` / truncated `--system-prompt` → prompt not materialized to a file for surface typing; rebuild `packages/runtime` + extension.
- Second spawn of the same persona while one is live → orch prompt/tool guidance regression.
- Pane opens as a hidden tab behind orch → cmux `new-split` / title regression.
- Worker spawn rejected / no `.worktrees/` → writers not enabled on LIVE, or missing `worker` persona / base branch. Broker log should list `worker` under `personas loaded`. Stale DBs are refreshed from YAML on each broker boot — quit Pi / kill `ma2-broker` after rebuild so the new seed upserts.
- `writer worktree cap (N) exceeded` → too many *active* (ready) writer trees, or stale DB rows after manual `.worktrees` deletes. Call `list_workspaces` then `release_workspace` on abandoned ids; or set `MA2_MAX_WRITER_WORKTREES`. Preserved trees no longer count toward the cap.
- Version changed only on main checkout → specialist did not cwd into the worktree (or persona was unknown and fell through to shared-readonly — fixed by requiring a known persona + upserting seed).
- Spawn fails with `Persona not found: worker` → `MA2_PERSONAS_DIRS` / package `personas/worker.yaml` missing from the installed package; or custom id not listed in `.pi/settings.json` `multi-agent-v2.personaDirectories`. Rebuild, reinstall, restart broker; check daemon log for `persona dirs`.

`release_agent` default is immediate pane close. Use `mode: "graceful"` only when you need full drain/settle/attest. `get_task_status` is inspection-only — not part of this oracle.

**No-board orch multi-stage + rework oracle (P1–P8)**

Use after the scout/worker smokes when validating dual-router stage support on the built-in orchestrator path (no workboard). Prefer a git project with scout/worker/reviewer personas enabled. Setup is the same `npm run build:extension` + `MA2_LIVE=1 pi` as above. Optional: `MA2_DEBUG_DELIVERY=1` on the first run if notify formatting is unclear.

Standing instructions template (embed at scout spawn when useful):

```text
Pipeline: scout → worker → reviewer on one shared workspace.
Use persistent=true; attachWorkspaceId for later stages; preserveWorkspace until the job is done.
On partial + data.kind=rework-requested: send_task the targetStage agent; do not advance or release the publisher.
Cap auto rework at 3 rounds per edge (worker→scout, reviewer→worker); then escalate to the user.
```

| # | You say / do | Pass if |
|---|--------------|---------|
| P1 | Ask orch to run a three-stage job (scout then worker then reviewer) on one feature | Orch spawns scout with `persistent=true`, ends turn; scout publishes `completed` + `data.kind=stage-manifest` with artifacts. |
| P2 | Watch orch after scout result | Orch spawns worker with `attachWorkspaceId` + `persistent=true` (same workspace); does not release scout yet if still needed for rework. |
| P3 | After worker result | Orch spawns reviewer with same `attachWorkspaceId` + `persistent=true`. |
| P4 | Force or observe worker→scout rework | Worker publishes `partial` + `data.kind=rework-requested` with `targetStage: scout` and feedback; orch inbound shows rework footer. |
| P5 | Orch handles rework | Orch `send_task`s the live scout (no new spawn); does not release the waiting worker. |
| P6 | Scout re-publishes | Scout receives follow-up run (new `activeRunId`); second `agent_publish_result` succeeds with updated manifest. |
| P7 | Resume worker | Orch `send_task`s the same worker; worker resumes and can publish again. |
| P8 | Reviewer completes | Reviewer publishes `completed` + `stage-manifest`; orch reports to user; releases with workspace cleanup when done. |

Fail fast: notify missing `data:` / `artifactIds:` lines → rebuild broker + extension. Second scout publish rejected → follow-up run mint regression. Orch treats `needs-prior-stage` as send-back → orch prompt regression (board-only signal).

**External-router signal proof (E1–E4)**

Board integration stays out of this repo. These steps prove the support surface an external router needs (correlation + structured publish). Prefer a small script or REPL against `BrokerClient`; pi-workboard is not required.

| # | Do | Pass if |
|---|----|---------|
| E1 | `requestSpawn` a temporary specialist with `externalReference` (`system` / `entityType` / `entityId`) and an idempotency key | Spawn succeeds; `getSpawn(key).externalRef` round-trips the same opaque reference. |
| E2 | Specialist publishes `completed` with `artifactIds` and `data: { kind: "stage-manifest", ... }` | `getRunResult(runId)` returns `data` + `artifactIds`; subscribe/`getEvents` observes `release.result_published` and/or `run.completed` for that run. |
| E3 | Release / settle until the task terminals | `task.terminal` payload includes the same `externalReference` (correlate via spawn key / taskId). |
| E4 | Separate run: publish `partial` + `data: { kind: "needs-prior-stage", targetPersona, feedback }` | `getRunResult` exposes that `data`; MA2 does not require orch hold-and-resume — the external router owns the column move. |

Automated coverage for E1–E3 lives in `packages/broker-core/src/application/external-correlation.test.ts` and notify tests in `run-result-publish.test.ts`. E4 is covered by notify + type-guard tests; live proof is optional.

### Manual copy install (equivalent)

```bash
mkdir -p .pi/extensions
rm -rf .pi/extensions/multi-agent-v2
cp -R packages/multi-agent-v2/dist .pi/extensions/multi-agent-v2/dist
cp packages/multi-agent-v2/package.json .pi/extensions/multi-agent-v2/package.json
# personas ship inside dist/personas (copied on build); no separate copy needed
```

The `package.json` `pi.extensions` entries point at the built JS
(`./dist/index.js`, `./dist/connector/index.js`), so Pi loads the bundled,
self-contained output — no `node_modules` or tsconfig aliases required.

Trust the project on first run. On `session_start` the daemon boots (or attaches) the
project broker automatically.

> Note: a raw source copy of the extension (without `dist/`) will fail to load in
> Pi with `Cannot find module '@contracts/...'` — always install the **built** output.
> The broker bin at `dist/bin/ma2-broker` is part of that built output.

### Broker discovery order (daemon.ts)

1. `MA2_BROKER_BIN` env (explicit override)
2. **bundled** `<extPackage>/dist/bin/ma2-broker` (ships with the extension; preferred so rebuilds are not shadowed)
3. project `node_modules/.bin/ma2-broker`
4. extension-local `node_modules/.bin/ma2-broker` (when pulled as a dep, WB-0080)
5. `npx @broker/cli`
6. dev fallback `tsx apps/broker` (monorepo only)

Rebuild with **`npm run build:extension`** from the repo root (rebuilds `@broker/cli`,
bundles the extension, copies `dist/bin/ma2-broker` + `.stamp.json`). Quit Pi / kill
any old `ma2-broker` after rebuild so the new binary is what starts.

## Command / tool reference

- `/orchestrate --persona <id> --goal '<text>' [--timeout N] [--no-wait]` — acquire lease,
  spawn a specialist, wait for its **published result notify** (push), then release.
  `--timeout N` is in **seconds** (default 120). Built-in personas: `orchestrator`, `reviewer`, `scout`,
  `worker`, `poc`. Extra persona YAML dirs: `.pi/settings.json` → `multi-agent-v2.personaDirectories`
  (merged with package `personas/` at broker boot; malformed files skipped). Escape hatch:
  `MA2_PERSONAS_DIRS` (path-delimiter-separated) or legacy `MA2_PERSONAS_DIR` / `MA2_PERSONA_SEED` JSON.
- `/release <agentId>` — release a specialist (immediate pane close; optional graceful via tool).
- Tools: `acquire_orchestrator_lease`, `spawn_specialist`, `send_task`, `get_task_status`
  (inspection only), `list_agents` (default **live-only**; optional `includePersistentOffline` / `includeTerminated`), `list_workspaces`, `release_workspace`, `release_agent` (default immediate),
  `abort_agent` (forced).
- Connector tools (specialist sessions): `agent_publish_result`, `agent_register_artifact`
  (both run over the specialist's registered broker connection; artifact registration
  persists to the broker artifact store, WB-0082). There is deliberately no
  orchestrator-side artifact tool: artifacts belong to a specialist's active run.

## Headless / non-interactive

Both entries guard UI notifications behind `ctx.hasUI`, so they load in `tui`, `rpc`,
`json`, and `print` modes. The daemon postpones any process startup to `session_start`
(extension spec rule: no long-lived resource in the factory). The integration test
(`integration.test.ts`) exercises the full path headlessly.

## Identity & fencing (WB-0082)

- **Project id** is derived from the project directory (`ma2-<sha256(cwd)[:10]>`), so two
  different projects never share a broker registry/lease namespace (previously every
  project was the hardcoded `ma2-project`).
- **Instance id** is unique per orchestrator session (`ma2-orc-<random>`) and passed to
  the spawned broker (`MA2_INSTANCE_ID`). The session's lease acquire is a renewal of
  the broker-held lease; a *second* Pi session on the same project is refused the lease
  with `OrchestratorLeaseConflictError` — one live orchestrator **and** one live
  stage_router per project (separate lease slots; they may run concurrently).

## Troubleshooting

- **Broker already running:** the supervisor attaches to the live socket; only the owner stops it.
- **DB path:** `.pi/multi-agent-v2/db.sqlite` (WAL). Delete it to reset project state.
- **Connector not loading in a specialist session:** ensure `MA2_*` env (projectId/agentId/
  personaId/socket) is supplied by the spawn flow and the project is trusted.
- **Specialist opens in a temp dir instead of the repo:** the broker had no project
  registration. The daemon passes `MA2_PROJECT_ROOT` (the project cwd) to the broker,
  which upserts the project at boot (WB-0084) so read-only workspaces resolve to the
  repo checkout. `MA2_BASE_BRANCH` overrides the base branch (default `main`).
- **Lease conflicts:** each orchestrator session has a unique instance id (WB-0082).
  A second session on the same project is fenced by M5-7 (`OrchestratorLeaseConflictError`);
  shut down the first session (or let its broker's lease lapse) to take over.
- **No broker / no orch tools:** you started plain `pi`. Use `MA2_LIVE=1 pi` for
  orchestrator mode. A second plain `pi` while orch is running stays outside the
  system (no `MA2_AGENT_ID`, no connector register).
- **Specialist never publishes / no pane appears:** confirm you are in orchestrator
  mode (`MA2_LIVE=1`), quit any stale broker, rebuild with `npm run build:extension`.
