# @broker/cli — portable multi-agent-v2 broker

Installable, **self-contained** broker CLI (`ma2-broker`) that boots a
multi-agent-v2 broker in **any** project — no monorepo, no `tsx`, no
`tsconfig` path aliases at runtime (WB-0077).

The bundle inlines every `@broker/*` and `@contracts/*` source, so installing
this single package is enough; it needs no sibling `@broker/*` in the target
project's `node_modules`. Runtime deps are limited to:

- `node:sqlite` (Node ≥ 22.5 builtin — **no native binary to install or bundle**),
- the external `pi` / `cmux` CLIs the broker spawns (resolved from `PATH`,
  exactly as `apps/broker` does).

## Bin

```
ma2-broker
```

## Environment (same contract as `apps/broker/src/main.ts`)

| Var | Required | Meaning |
| --- | --- | --- |
| `MA2_PROJECT_ID` | yes | project id |
| `MA2_SOCKET_PATH` | yes | absolute Unix socket path |
| `MA2_DB_PATH` | yes | absolute SQLite db path |
| `MA2_LIVE` | no | `"true"` for real Pi/cmux specialists (orchestrator always passes true; default `false` is for tests / direct CLI boots) |
| `MA2_PERSONA_SEED` | no | path to a JSON file of `PersonaDefinition[]` |
| `MA2_INSTANCE_ID` | no | instance id (default `ma2-orchestrator-instance`) |
| `MA2_RECONNECT_MS` | no | recovery reconnect wait (default `0`) |
| `MA2_HEARTBEAT_MS` | no | heartbeat staleness threshold (default `5000`) |

## Build

```
tsup   # -> dist/cli.js (self-contained ESM, #!/usr/bin/env node)
npm pack # -> broker-cli-<ver>.tgz
```

The package resolves the monorepo `tsconfig.json` `paths` during the build so
the `@broker/*` / `@contracts/*` aliases map to local sources, then inlines
them. The produced tarball is the unit you install into a clean project.

## How the orchestrator finds it

The daemon supervisor (`packages/multi-agent-v2/src/daemon.ts`) discovers the
broker in this order:

1. `MA2_BROKER_BIN` env (explicit override),
2. `<project>/node_modules/.bin/ma2-broker` (project-local install),
3. `npx --no-install @broker/cli` (installed package),
4. **dev fallback** (monorepo only): `tsx apps/broker/src/main.ts`.
