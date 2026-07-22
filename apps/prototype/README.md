# ma2-prototype

Side prototype: **socket → identity → mailbox → spawn → deliver**.

Does not modify the production broker (`broker.ts` / `broker-server.ts` / `multi-agent-v2`).

---

## Try it on Pi (step by step)

### Prerequisites

1. **This monorepo** checked out and dependencies installed:

   ```bash
   cd /path/to/multi-agent-v2
   npm install
   ```

2. **`pi` on your PATH** (Pi coding agent CLI).

3. **`cmux` on your PATH** and its daemon running (needed for real panes). If cmux is missing, you can still run the smoke demo in safe mode (see below), but spawn will not open a real terminal pane.

4. A **target project directory** where you want to run the orchestrator (can be this repo or another project).

### Step 1 — Build the extension

From the monorepo root:

```bash
npm run prototype:build
```

This writes self-contained bundles to `apps/prototype/dist/`:

- `index.js` — orchestrator extension
- `connector.js` — specialist connector
- `broker.js` — prototype broker (spawned with plain `node`, no `tsx` required)

### Step 2 — Install into your project only (local link)

Run this **from the project that should get the extension** (e.g. `pi-telegram`), not from the monorepo root:

```bash
cd /Users/tejasghutukade/Projects/pi-telegram
pi install -l /Users/tejasghutukade/Projects/multi-agent-v2/apps/prototype
```

`-l` does **not** copy files into `.pi/extensions/`. It adds a local package path to that project’s `.pi/settings.json`, for example:

```json
{
  "packages": [
    "../../multi-agent-v2/apps/prototype"
  ]
}
```

Pi then loads `dist/index.js` / `dist/connector.js` / `dist/broker.js` straight from the monorepo package. So:

- **Do not** manually copy `dist/` into `.pi/extensions/`
- After `npm run prototype:build` in the monorepo, the linked project picks up the new build automatically
- Confirm the build exists in the monorepo:

```bash
ls /Users/tejasghutukade/Projects/multi-agent-v2/apps/prototype/dist/{index,connector,broker}.js
ls /Users/tejasghutukade/Projects/multi-agent-v2/apps/prototype/personas/
```

And that the project settings reference it:

```bash
cat /Users/tejasghutukade/Projects/pi-telegram/.pi/settings.json
```

### Step 3 — Start Pi as the orchestrator (LIVE)

From **that same project** (e.g. `pi-telegram`):

```bash
cd /Users/tejasghutukade/Projects/pi-telegram
MA2_LIVE=1 pi
```

On session start Pi emits `session_start`, then `resources_discover`. The prototype treats **`resources_discover` as “Pi is ready”**:

1. Wait `MA2_READY_DELAY_MS` (default 5s)
2. Orchestrator: start the broker socket (`node dist/broker.js`)
3. Specialist: connect + present identity (mailbox flush / inject)

You should then see **ma2-prototype: broker connected** (and the `[prototype] listening…` lines).

Optional overrides:

| Env | Purpose | Default |
|-----|---------|---------|
| `MA2_LIVE=1` | Real cmux panes + real Pi launches | off (safe / no real panes) |
| `MA2_PROTOTYPE_SOCKET` | Unix socket path | `<project>/.pi/multi-agent-v2/prototype.sock` |
| `MA2_PROJECT_LOCATION` | Working directory for new panes | your Pi session cwd |
| `MA2_READY_DELAY_MS` | Settle wait after `resources_discover` before broker boot / connector connect | `5000` |

### Step 4 — List available personas (and who’s live)

Prototype tools are prefixed with `proto_` so they do not clash with production `multi-agent-v2` tools (`list_agents`, etc.) when both are installed.

In the Pi chat, ask the orchestrator to list prototype agents, or invoke:

- Tool: **`proto_list_agents`**

You should get the YAML catalog:

- `reviewer`
- `scout`
- `worker`

each with name / role / description and a **socket presence** flag: `live` or `offline`. This is delivery/`isConnected` presence (who has presented identity on the prototype socket), not durable registration state.

Before anyone has connected, all rows show `offline`. Use only these ids for spawn.

### Step 5 — Spawn an agent with a task

Ask something like:

> Use proto_spawn_agent to spawn the reviewer and ask it to review the auth module.

Or invoke:

- Tool: **`proto_spawn_agent`**
  - `persona`: `reviewer` (or `scout` / `worker`)
  - `message`: e.g. `Review auth.ts and list risks`

What should happen:

1. Broker **materializes a TaskRecord** + active run binding, then saves/delivers the task message (includes `taskId` + instruction to publish).
2. Surface manager opens a **new cmux pane** in the project directory.
3. ProcessPiLauncher types `MA2_*=... pi --extension ...` (command built from the persona YAML) into that pane.
4. Specialist Pi boots, connector presents identity as `reviewer`.
5. Broker flushes the mailbox → the specialist receives the task as a follow-up message.

The spawn tool result includes **`taskId`** and **`runId`** — keep them for status.

If `reviewer` is already connected, spawn does **not** open a second pane; it still materializes a new task/run and delivers the message.

After the specialist connects, run **`proto_list_agents`** again — `reviewer` should show **`live`**.

### Step 6 — Specialist publishes a result; orchestrator checks status

In the **specialist** pane, when work is done:

- Tool: **`proto_publish_result`**
  - `outcome`: `completed` (or `failed` / `cancelled` / `partial`)
  - `summary`: e.g. `Auth review: two risks, no blockers`

From the **orchestrator**:

- Tool: **`proto_get_task_status`**
  - `taskId`: from spawn (or `runId` / `agentId`)

Expect a published **RunResult**. That is the prototype “done” signal — `TaskRecord.status` may still be `assigned` (full broker completes the task on release/verify, which we skip here).

Publishing a **different** summary for the same run fails (conflict). Same payload is idempotent.

Result publish is **not** the same as releasing the pane — use `proto_release_agent` when you want the cmux pane closed.

### Step 7 — Release an agent (close pane)

From the **orchestrator** session, when you are done with a specialist:

- Tool: **`proto_release_agent`**
  - `agentId`: `reviewer` (same as persona id)

What should happen:

1. Broker soft-interrupts the pane (`ctrl+c`), then **`SurfaceManager.close`** (cmux `close-surface` in live mode).
2. Live presence is cleared → `proto_list_agents` shows that agent **`offline`**.
3. Active run binding is cleared (further publish fails until next spawn); historical task/result remain queryable via `proto_get_task_status`.
4. Calling release again is idempotent (`released: false` if no tracked surface).

This is **pane close via SurfaceManager**, not full broker graceful settle / fencing / artifacts.

### Step 8 — Send a follow-up while they are live

From the **orchestrator** session:

- Tool: **`proto_send_message`**
  - `to`: `reviewer` (same as persona id)
  - `message`: e.g. `Also check the tests`

Expect a live push into the specialist session (notify + injected follow-up). Use this for agents that are already spawned; use `proto_spawn_agent` when first creating them.

### Step 9 — Specialist reply back to the orchestrator

In the **specialist** pane (e.g. reviewer), ask it to reply, or invoke:

- Tool: **`proto_send_message`** (same tool name; registered by the connector for specialists)
  - `to`: `orchestrator`
  - `message`: e.g. `ACK: auth looks ok; two risks listed`

Expect on the orchestrator session:

1. A UI notify (`reply from reviewer: …`)
2. An injected follow-up prefixed with `[Reply from reviewer via prototype broker …]`

### Step 10 — (Optional) Mailbox while offline

1. Quit the specialist Pi session (or `proto_release_agent`).
2. From the orchestrator, `proto_list_agents` → that persona is `offline`; `proto_send_message` to `reviewer` again → message is **saved**.
3. Spawn again (or reconnect a session with the same `MA2_AGENT_ID=reviewer`) → mailbox **flushes** on connect; list shows `live` again.

### Troubleshooting

| Symptom | What to check |
|---------|----------------|
| Tool `list_agents` conflicts with multi-agent-v2 | Rebuild + reinstall this package (tools are now `proto_*`). Or temporarily disable the other extension. |
| No “broker connected” / `spawn tsx ENOENT` | Rebuild + reinstall so `dist/broker.js` exists. Broker is started with `node`, not `tsx`. |
| `proto_spawn_agent` but no pane | `MA2_LIVE=1` set? `cmux` on PATH and daemon running? |
| Specialist boots but no task | Extension path: launch command should include `--extension '.../dist/connector.js'`; rebuild if you only have source |
| Specialist has no `proto_send_message` / `proto_publish_result` tool | Persona `--tools` is an allowlist — include both (see `personas/*.yaml`). Rebuild/respawn after changing YAML. |
| `proto_get_task_status` shows no result | Specialist must call `proto_publish_result` first; use `taskId` from spawn. |
| `proto_publish_result` fails with no active run | Spawn (or re-spawn) first; release clears the active binding. |
| Orchestrator never sees specialist reply | Rebuild so daemon injects inbound `agent_message`; confirm specialist used `to: orchestrator` |
| Same task again after specialist reload | Client must ack after each push (connector/daemon do this). Rebuild if still replaying. |
| `proto_release_agent` but pane stays open | Rebuild extension; confirm agent was spawned via prototype (tracked surface). In live mode need `cmux` working. |
| Wrong project cwd in pane | Start Pi from the project root, or set `MA2_PROJECT_LOCATION` |
| Both extensions loaded | Fine now (different tool names). Prototype uses `prototype.sock`; production uses `broker.sock`. |

---

## Orchestrator tools (reference)

| Tool | What it does |
|------|----------------|
| `proto_list_agents` | Persona catalog + socket `live`/`offline` (delivery presence, not registration SM) |
| `proto_spawn_agent({ persona, message })` | Materialize task/run + create pane (if needed) + launch Pi + deliver task |
| `proto_get_task_status({ taskId?, runId?, agentId? })` | Read TaskRecord + published RunResult (done = result present) |
| `proto_release_agent({ agentId })` | Close tracked pane (`SurfaceManager.close`) + clear live presence / active run |
| `proto_send_message({ to, message })` | Follow-up to an already-spawned agent (live or mailbox) |

## Specialist tools (reference)

| Tool | What it does |
|------|----------------|
| `proto_send_message({ to, message })` | Reply (typically `to: orchestrator`); sender is the bound specialist identity |
| `proto_publish_result({ outcome, summary })` | Persist RunResult for the active spawn binding |

---

## Smoke demo (no Pi UI)

From the monorepo, without installing into Pi:

```bash
npm run prototype:demo              # safe: task publish + list live + mailbox + send/reply + release
MA2_LIVE=1 npm run prototype:demo -- --live   # requires cmux
```

Broker only:

```bash
npm run prototype:start
MA2_LIVE=1 npm run prototype:start -- --live
```

---

## Players (architecture)

| Piece | Job |
|-------|-----|
| Unix socket + identity | Connections present identity; agents get mailbox flush on connect |
| Client message delivery | Live push or store-and-forward mailbox |
| YamlPersonaManager | Catalog + builds `pi` command from YAML |
| SurfaceManager | Creates cmux pane with project `cwd` |
| ProcessPiLauncher | Prepends `MA2_*` env only; runs persona command on the surface |

Personas live under `personas/reviewer.yaml`, `scout.yaml`, `worker.yaml`.
