# Production spine status — agent handoff

**Last updated:** 2026-07-21  
**Audience:** Follow-up agents picking up multi-agent-v2 work  
**Related older doc:** [`broker-decomposition-handoff.md`](./broker-decomposition-handoff.md) (player inventory / extraction demos — still useful, but **not** the current product spine)

---

## TL;DR

The working product path is **production** `multi-agent-v2` + broker, shaped by a thin **prototype** (`apps/prototype`) that proved the loop, then grafted back into production.

**Known-good loop today:**

`MA2_LIVE=1 pi` → orch spawn → cmux split + specialist with connector → task inject → `agent_publish_result` → orch inbound notify → `list_agents` / `send_task` / `release_agent`

**Regression oracle:** [`packages/multi-agent-v2/README.md`](../../packages/multi-agent-v2/README.md) § “Known-good regression oracle”. Run it after every graft.

**Session kinds:**

| Start | Marker | Behavior |
|-------|--------|----------|
| plain `pi` | neither | Extension **full no-op** (regular Pi) |
| `MA2_LIVE=1 pi` | `MA2_LIVE` | **Orchestrator** — broker + tools + prompt |
| Spawned pane | `MA2_AGENT_ID` (+ project/socket) | **Specialist** — connector only |

---

## Strategy we settled on

1. Build a minimal end-to-end **prototype** that works with real cmux + Pi.
2. Graft features one at a time into the prototype (and keep testing manually).
3. Once confident, **align production** to the prototype’s architecture (not grow the prototype forever; not rewrite `broker.ts` blindly).
4. Polish the happy path before more “old broker parity” grafts.
5. Treat the README oracle as the bar: if it fails, fix before grafting further.

Prototype remains a reference / demo; **manual testing and day-to-day use are on production** via `packages/multi-agent-v2`.

---

## What is working (done)

### Prototype spine (`apps/prototype`)

Built and manually verified:

- Unix socket RPC server + thin Pi extension tools (`proto_spawn_agent`, `proto_send_message`, `proto_list_agents`, …)
- Identity + mailbox delivery + **ack** (no redelivery after ack)
- Live roster from socket presence
- Release closes pane (`SurfaceManager.close`)
- Task materialize on spawn + `proto_publish_result` + status

### Production grafts (happy path)

| Area | What landed |
|------|-------------|
| Identity + delivery + ack | `BrokerServer` uses connection identity + `pushLive` after Broker persist; clients ack after successful inject |
| Connector path | Daemon sets `MA2_CONNECTOR_EXT` absolute path → `pi install -l` works |
| Spawn / surface / persona / Pi launch | YAML personas, `buildPiLaunchCommand`, `--no-extensions/--no-skills/--no-prompt-templates`, connector `-e`, cmux **`new-split` to the right**, tab title = agent identity |
| Task done story | Specialist `agent_publish_result` → broker auto **`run_result_notify`** to orch; **no poll** for completion; `get_task_status` inspection-only |
| Settle backstop | On `agent_settled` without publish, connector nudges specialist to publish |
| Release + live roster | `list_agents` shows `live`/`offline`; `release_agent` default **immediate** pane close |
| Orch UX | Fire-and-forget spawn; end turn so inbound results can surface; orch system prompt appended via `before_agent_start` |
| Idle-gated inject | Shared `IdleGatedInjectQueue` / `injectText` — wait for idle, inject, **ack only after accept**; 3× retry / 2s; rewire inbound on broker client replace |
| Build freshness | `npm run build:extension` rebuilds broker-cli + extension + copies `dist/bin/ma2-broker` + stamp |
| Orchestrator mode | Without `MA2_LIVE=1`, orch entry is no-op; SAFE **user mode removed**; `SafePiCli` kept as **test double only** |
| Persistent spawn | `spawn_specialist({ persistent?: boolean })` → broker `SpawnRequest.persistent`; list shows `persistent`/`temporary` |
| Writers on LIVE | `allowWriterAgents: live` in broker boot; personas `worker` / `poc` with `git-worktree` |
| Persona seed upsert | YAML/JSON seed upserts into SQLite on every broker boot (stale DBs pick up new writers); unknown persona spawn is rejected |
| Worktrees | Allocations under `repo/.worktrees/<name\|workspaceId>`; optional `worktreeName`; collision rejects |
| Orch workspace control | `workspaceMode`, `attachWorkspaceId`, `preserveWorkspace` on release; sequential preserve→attach handoff |
| Standing instructions | Optional `standingInstructions` on spawn → launch system prompt + AgentRecord / list_agents |
| Launch cwd for worktrees | `git-worktree` specialists cwd into the worktree path (not artifact root) |

### Key files (production)

| Concern | Path |
|---------|------|
| Orch entry / gate | `packages/multi-agent-v2/src/index.ts`, `orchestrator-mode.ts` |
| Daemon / broker boot / inbound | `packages/multi-agent-v2/src/daemon.ts` |
| Orch tools | `packages/multi-agent-v2/src/orchestrator-tools.ts` |
| Orch prompt | `packages/multi-agent-v2/src/orch-system-prompt.ts` |
| Inject + idle queue | `packages/multi-agent-v2/src/inject-agent-message.ts` |
| Connector | `packages/multi-agent-v2/src/connector/index.ts`, `lifecycle-forwarder.ts` |
| Personas | `packages/multi-agent-v2/personas/*.yaml` (`scout`, `reviewer`, `worker`, `poc`, …) |
| Workspace paths | `packages/broker-core/.../workspace-paths.ts` (`.worktrees/`) |
| Pi launch | `packages/broker-core/.../build-pi-launch-command.ts`, `packages/runtime/src/pi-cli.ts` |
| Cmux split | `packages/cmux/src/cmux-cli.ts` |
| Delivery | `packages/broker-core/.../client-message-delivery-service.ts`, message-delivery infra |
| Broker notify on publish | `packages/broker-core/src/application/broker.ts` (`deliverRunResultNotify` / notified run ids) |

---

## Product rules (do not regress)

1. **Done = publish + orch notify**, not `agent_settled`. Settle never completes a run (WB-0037).
2. **Ack after successful inject** (or successful side-effect for scripted tool messages). Failed inject → leave unacked for replay.
3. **Orchestrator ends turn after spawn** so follow-ups can surface without Esc.
4. **Plain `pi` ≠ orchestrator.** Only `MA2_LIVE=1` activates orch surface.
5. **Specialist membership = `MA2_AGENT_ID` from spawn env**, not user-set `MA2_LIVE`.
6. After code changes: **`npm run build:extension`**, quit Pi / kill old `ma2-broker`, then retest.

---

## Manual test (short)

```bash
# monorepo
npm run build:extension
# quit Pi / kill stale ma2-broker

# target project with link install
MA2_LIVE=1 pi
```

Expect toast: `multi-agent-v2: broker started (orchestrator)` (or `attached`).

Then follow the README **Known-good regression oracle** table (scout loop + **worker version-bump / `.worktrees/`** smoke).

Also: plain `pi` with extension installed → no broker toast / no orch tools.

Non-`main` default branch: set `MA2_BASE_BRANCH` before starting orch (daemon forwards it to the broker).

---

## Explicitly deferred / not done

Do **not** assume these are finished:

| Item | Notes |
|------|--------|
| Delete/simplify registration SM, lease, fencing for happy path | High risk/value — deferred on purpose |
| Full old-broker parity | Reconcile, artifacts UX, recovery, task retry as product features, control-plane polish, etc. |
| Concurrent RO bind on a live writer's worktree | Sequential preserve→attach only for now |
| Mapping `requestedDelivery` → Pi `steer` / `nextTurn` | Stay idle-first inject |
| New broker RPCs for queued/processing/delivery-failed | Ack = durable done for now |
| Prototype idle-gate / SAFE docs parity | Production is the spine |
| Deleting `SafePiCli` | Still used by broker-core / extension integration tests (`live: false`) |

Older inventory of extracted “players” and demos: [`broker-decomposition-handoff.md`](./broker-decomposition-handoff.md).

---

## Suggested next grafts (when picking up)

Prefer one feature at a time; re-run the README oracle after each:

1. Whatever the user prioritizes from deferred parity (artifacts reuse / artifacts / recovery / SM simplification).
2. If touching messaging: keep idle-gate + ack-after-inject.
3. If touching spawn: keep persistent flag + cmux split + connector path + no global extensions.

---

## Glossary

| Term | Meaning |
|------|---------|
| LIVE / orchestrator mode | `MA2_LIVE=1` — this session is the orch |
| Socket live | Connected to broker delivery (`list_agents` → `live`) |
| Persistent agent | `spawn_specialist({ persistent: true })` — stay reusable after settle |
| Temporary agent | Default — release when done |
| `run_result_notify` | Broker push to orch after successful publish |
| Idle-gated inject | Extension queues inbound until Pi idle, then inject + ack |
| `.worktrees/` | Project-local git worktree root for isolated specialists |
| `standingInstructions` | Optional immutable spawn context (system prompt) |
| `attachWorkspaceId` | Spawn reuses a preserved worktree instead of allocating |
