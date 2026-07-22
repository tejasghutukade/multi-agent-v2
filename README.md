# Multi-Agent Orchestration (multi-agent-v2)

Local-first platform for coordinating multiple AI coding agents through a durable
control-plane broker, the [Pi](https://github.com/earendil-works/pi-coding-agent)
agent runtime, and cmux terminal panes.

An orchestrator session spawns persona-configured specialists in isolated panes,
delivers tasks over a Unix-socket broker, and receives structured run results.
State lives in project-local SQLite under `.pi/multi-agent-v2/`.

**Status:** early public / research software. Useful for local multi-agent
workflows; not a hosted production service.

## What works

- **Orchestrator workflow** — spawn specialists, deliver tasks, get
  `run_result_notify` push callbacks, send follow-ups, release agents
- **Durable broker** — project-scoped `ma2-broker` with agent/task/run state,
  orchestrator lease + fencing, SQLite/WAL persistence across restarts
- **Persona teams** — YAML personas (scout, reviewer, worker, orchestrator, …)
  configure model, tools, and launch
- **Reliable messaging** — connection identity, live push delivery, and
  store-and-forward mailbox with ack-after-inject
- **Isolated writer workspaces** — git worktrees under `.worktrees/` so
  code-changing agents do not collide on the main checkout
- **Shippable Pi extension** — `packages/multi-agent-v2` bundles orchestrator
  tools + specialist connector; `@broker/cli` ships a portable `ma2-broker` binary

## Repository layout

```
packages/
  contracts/              # shared types, branded ids, ports
  broker-core/            # domain + application + infrastructure
  broker-transport-unix/  # Unix socket endpoint
  persistence-sqlite/     # SQLite repositories
  runtime/                # Pi launch / runtime adapters
  cmux/                   # cmux surface helpers
  broker-cli/             # installable ma2-broker binary
  multi-agent-v2/         # Pi extension (orchestrator + connector)
apps/
  broker/                 # broker process entry
  demo/                   # in-memory vertical-slice demo
  prototype/              # decomposition demos / smoke harness
docs/
  decisions/              # ADRs
  architecture/           # broker decomposition + migration notes
```

Dependency direction (enforced): `contracts` ← domain ← application ←
infrastructure / composition. No cycles.

## Prerequisites

- **Node.js** ≥ 22.5 (uses the built-in `node:sqlite` module)
- **npm** (workspaces)
- For live multi-agent sessions: **Pi** coding agent and **cmux**

## Commands

```bash
npm install
npm test                 # Vitest suite
npm run typecheck
npm run demo             # in-memory control-plane demo
npm run build:extension  # build broker CLI + Pi extension bundle
npm run quality          # typecheck + lint + format + depcruise + sizecheck + coverage
```

Install the Pi extension from a built package (see
[packages/multi-agent-v2/README.md](packages/multi-agent-v2/README.md)):

```bash
npm run build:extension
# then pi install -l packages/multi-agent-v2  (or your preferred install path)
MA2_LIVE=1 pi            # start an orchestrator session
```

## Architecture

The broker is the control plane (identity, authorization, routing, tasks,
lifecycle). Pi executes work. cmux hosts human-visible terminal panes. Ports and
adapters keep domain logic free of transport and persistence details.

Further reading:

- [packages/multi-agent-v2/README.md](packages/multi-agent-v2/README.md) — extension install and orchestrator mode
- [docs/architecture/](docs/architecture/) — broker decomposition and migrations
- [docs/decisions/](docs/decisions/) — architecture decision records

## License

[MIT](LICENSE) © 2026 Tejas Ghutukade
