# Broker Decomposition — Agent Handoff

**Branch:** `fix/pi-extension-production-ready`  
**Last updated:** 2026-07-19  
**Strategy:** Parallel build — extracted players have contracts, implementations, tests, and runnable demos. Production `broker.ts` / `broker-server.ts` are mostly unchanged until integration (`Xb` wiring step).

---

## Purpose

This document inventories every **player** extracted during the broker breakdown so a follow-up agent can:

1. Know what already exists and where it lives
2. Run demos to verify each slice in isolation
3. Decide what to wire into production next
4. Avoid re-implementing work that is already done

---

## Two files, two jobs

When people say "broker" they usually mean both layers. Treat them separately for decomposition:

| File | Role today | Extraction status |
|------|------------|-------------------|
| `packages/broker-core/src/application/broker-server.ts` | Unix socket I/O, JSON-RPC dispatch, connection principals, live push, pending queue, event subscriptions | **Mostly targeted** — identity + delivery have drop-in replacements |
| `packages/broker-core/src/application/broker.ts` | Domain logic: authorize, spawn, release, send policy, lifecycle, recovery, reconciler | **Partially started** — registration + task manager wired; spawn path still monolithic |
| `packages/broker-transport-unix/` | Socket file lifecycle + JSON-RPC framing (`UnixSocketServer`) | **Partial** — endpoint extracted, server not yet composed |

**Important:** Most demos run **outside** the production broker path. Nothing has been deleted from `broker-server.ts` or `broker.ts` yet except where noted (registration + task manager delegation).

---

## Architecture overview

```text
Client (orchestrator / agent)
         │
         ▼
┌──────────────────────────────────────────────────────────┐
│ 001 UnixSocketEndpoint     ← extracted, demo works       │
│    └─ UnixSocketServer     ← production, not refactored  │
├──────────────────────────────────────────────────────────┤
│ 002 ConnectionIdentity     ← extracted, demo works       │
│ 003 LiveConnectionDirectory← extracted, demo works       │
│ 004 ClientMessageDelivery  ← extracted, demo works       │
│ 008 MessagingPolicy        ← extracted, demo works       │
│    └─ broker-server.ts     ← still has inline versions   │
├──────────────────────────────────────────────────────────┤
│ Spawn path (demos only, not fully wired):                │
│   009 WorkspaceManager  010 SurfaceManager               │
│   011 ProcessPiCli      012 PersonaManager               │
├──────────────────────────────────────────────────────────┤
│ broker.ts (partially decomposed):                        │
│   013 AgentRegistrationService  ← WIRED                  │
│   014 TaskManager               ← WIRED                  │
│   still monolithic: spawn, release, send policy,         │
│   recovery, reconciler, orchestrator lease, artifacts    │
└──────────────────────────────────────────────────────────┘
```

---

## Player inventory (in build order)

### Transport & connection layer (from `broker-server.ts`)

#### 001 — Unix Socket Endpoint

| | |
|---|---|
| **What it does** | Socket file lifecycle only (bind, listen, connect, unlink). No JSON-RPC, no identity, no messages. |
| **Contract** | `packages/contracts/src/ports/unix-socket-endpoint.ts` |
| **Implementation** | `packages/broker-transport-unix/src/node-unix-socket-endpoint.ts` |
| **Tests** | `packages/broker-transport-unix/src/unix-socket-endpoint.test.ts` |
| **Demo** | `scripts/unix-socket-endpoint/demo.ts` |
| **Migration doc** | `docs/architecture/migrations/001-unix-socket-endpoint.md` |
| **Replaces** | Inline `unlinkSync` + `createServer` + `connect` in `UnixSocketServer` / `UnixSocketClient` |
| **Status** | Demo ready — not wired into production `UnixSocketServer` |

```bash
npm run socket:demo -- server /tmp/ma2-demo.sock
npm run socket:demo -- client /tmp/ma2-demo.sock hello
```

---

#### 002 — Connection Identity

| | |
|---|---|
| **What it does** | Every connection presents identity (`present_identity`). Server validates, binds to registry, prints identity. Client stays connected on success. No broker RPC method names in the demo. |
| **Contract** | `packages/contracts/src/ports/connection-identity.ts` |
| **Implementation** | `packages/broker-core/src/infrastructure/connection-identity/` |
| | — `in-memory-connection-identity-registry.ts` |
| | — `broker-connection-method-guard.ts` |
| | — `socket-connection-bridge.ts` |
| **Demo** | `scripts/connection-identity/demo.ts` |
| **Migration doc** | `docs/architecture/migrations/002-connection-identity.md` |
| **Replaces in `broker-server.ts`** | `ConnectionPrincipal` type, `contexts` Map, `requireOrchestrator()`, `principalForSend()` |
| **Status** | Demo ready — not wired into production `BrokerServer` |

```bash
npm run identity:demo -- server /tmp/ma2-identity.sock
npm run identity:demo -- client orchestrator /tmp/ma2-identity.sock
npm run identity:demo -- client agent /tmp/ma2-identity.sock
```

---

### Messaging pipeline (from `broker-server.ts` + storage)

#### 003 — Live Message Delivery

| | |
|---|---|
| **What it does** | Maps `AgentId` → connection id. Push if recipient is online; queue in memory if offline. Flush queue when recipient connects. |
| **Contract** | `packages/contracts/src/ports/message-delivery.ts` |
| **Implementation** | `packages/broker-core/src/infrastructure/message-delivery/` |
| | — `in-memory-live-connection-directory.ts` |
| | — `in-memory-message-delivery.ts` |
| **Tests** | `packages/broker-core/src/infrastructure/message-delivery/message-delivery.test.ts` |
| **Demo** | `scripts/message-delivery/demo.ts` |
| **Migration doc** | `docs/architecture/migrations/003-message-delivery.md` |
| **Replaces in `broker-server.ts`** | `liveSockets`, `socketToAgent`, `pending`, `deliver()`, `enqueuePending()`, `flushPending()` |
| **Status** | Demo ready — not wired into production |

```bash
# Terminal 1
npm run message:demo -- server /tmp/ma2-message.sock
# Terminal 2 (start before orchestrator sends)
npm run message:demo -- client agent /tmp/ma2-message.sock
# Terminal 3
npm run message:demo -- client orchestrator /tmp/ma2-message.sock "Do the review"
```

---

#### 004 — Store-and-Forward Delivery

| | |
|---|---|
| **What it does** | Recipient offline → save via `MessageRepository`. Recipient connects → drain unacknowledged and push. Uses production storage contract, not a demo-only mailbox. |
| **Contract** | `packages/contracts/src/ports/message-repository.ts` (existing) |
| **Implementation** | `packages/broker-core/src/infrastructure/message-delivery/store-and-forward-delivery.ts` |
| **Tests** | `packages/broker-core/src/infrastructure/message-delivery/store-and-forward-delivery.test.ts` |
| **Demo** | `scripts/message-mailbox/demo.ts` |
| **Status** | Demo ready — not wired into production |

```bash
npm run mailbox:demo -- server /tmp/ma2-mailbox.sock
npm run mailbox:demo -- client orchestrator /tmp/ma2-mailbox.sock "Waiting for you"
npm run mailbox:demo -- client agent /tmp/ma2-mailbox.sock
```

---

#### 005 — Message Repository (contract formalized)

| | |
|---|---|
| **What it does** | Durable message storage: save, find by id/recipient, find unacknowledged, mark acknowledged, idempotency keys. |
| **Contract** | `packages/contracts/src/ports/message-repository.ts` |
| **Implementations** | `InMemoryMessageRepository` (tests/demo), `SqliteMessageRepository` (production) |
| **Tests** | `npm run message-repo:test` |
| **Demo** | `scripts/message-repository/demo.ts` |
| **Status** | Production contract exists; used by store-and-forward and broker today |

```bash
npm run message-repo:test
npm run message-repo:demo
```

---

#### 006 — Client Message Delivery Service

| | |
|---|---|
| **What it does** | Single intermediary API the broker server will call: `onClientConnected` (bind + push owed), `onClientDisconnected` (unbind), `deliver` (push or persist). Composes live directory + store-and-forward + `MessageRepository`. |
| **Contract** | `packages/contracts/src/ports/client-message-delivery.ts` |
| **Implementation** | `packages/broker-core/src/application/client-message-delivery-service.ts` |
| **Tests** | `packages/broker-core/src/application/client-message-delivery-service.test.ts` |
| **Demo** | `scripts/client-message-delivery/demo.ts` |
| **Migration doc** | `docs/architecture/migrations/004-client-message-delivery-service.md` |
| **Status** | Demo ready — not wired into production `BrokerServer` |

```bash
npm run delivery:demo -- server /tmp/ma2-delivery.sock
npm run delivery:demo -- client orchestrator /tmp/ma2-delivery.sock "Message waiting for you"
npm run delivery:demo -- client agent /tmp/ma2-delivery.sock
```

---

#### 007 — Agent Message Wire Format

| | |
|---|---|
| **What it does** | Serialize/parse `AgentMessage` notifications and send requests. Same shape on socket, in storage, and in delivery — no ad-hoc demo types. |
| **Implementation** | `packages/contracts/src/wire/agent-message-wire.ts` |
| **Shared demo transport** | `scripts/shared/demo-*-transport.ts` |
| **Tests** | `npm run message-wire:test` |
| **Status** | Tests ready |

```bash
npm run message-wire:test
```

---

#### 008 — Messaging Policy

| | |
|---|---|
| **What it does** | Pluggable who-can-message-whom rules. Policy file defines allowed pairs. Gated delivery checks `from → to` before save or push. Denied sends return structured rejection receipt. |
| **Contract** | `packages/contracts/src/ports/agent-routing-policy.ts` |
| **Policy file (demo)** | `scripts/messaging-policy/policy.json` |
| **Implementation** | `packages/broker-core/src/infrastructure/messaging-policy/static-agent-routing-policy.ts` |
| **Gated service** | `packages/broker-core/src/application/policy-gated-client-message-delivery-service.ts` |
| **Demo** | `scripts/messaging-policy/demo.ts` |
| **Status** | Demo ready — not wired into production broker send path |

```bash
npm run policy:demo -- server /tmp/ma2-policy.sock
npm run policy:demo -- client orchestrator /tmp/ma2-policy.sock reviewer "hello"
npm run policy:demo -- client coder /tmp/ma2-policy.sock reviewer "blocked"
npm run policy:demo -- client reviewer /tmp/ma2-policy.sock
```

---

### Spawn pipeline players (infrastructure `broker.ts` depends on)

These services existed before the decomposition effort. Standalone demos and clearer contracts were added. **Not fully wired into the production spawn path yet** (broker still uses hardcoded personas and `ProcessPiCli` sends bare `pi`).

#### 009 — Workspace Manager

| | |
|---|---|
| **What it does** | Allocate/release git worktrees, attach agents, collect/preserve workspace state. No broker, no socket. |
| **Contract** | `packages/contracts/src/ports/workspace-manager.ts` |
| **Implementations** | `SqliteWorkspaceManager` + `GitCliBackend` (production), in-memory fakes (tests) |
| **Demo** | `scripts/workspace-manager/demo.ts` |
| **State dir** | `.pi/multi-agent-v2/workspace-demo/` |
| **Status** | Used by broker in production; standalone demo added |

```bash
npm run workspace:demo                    # full walkthrough
npm run workspace:demo -- init
npm run workspace:demo -- allocate-readonly
npm run workspace:demo -- allocate-writer
npm run workspace:demo -- list
npm run workspace:demo -- release <workspaceId>
```

---

#### 010 — Surface Manager + Surface Backend

| | |
|---|---|
| **What it does** | Create/close/exists/list/reconcile terminal panes. Decoupled from cmux via `SurfaceBackend` interface. `broker-core` no longer imports `@broker/cmux` — cmux wired at app layer only. |
| **Contracts** | `packages/contracts/src/ports/surface-manager.ts`, `packages/contracts/src/ports/surface-backend.ts` |
| **Implementations** | `DelegatingSurfaceManager`, `SafeSurfaceBackend` (in-memory), `ProcessCmuxCli` implements `SurfaceBackend` (cmux adapter) |
| **Control methods** | `sendInput`, `sendKey`, `runCommand` on `SurfaceBackend` |
| **Demo** | `scripts/surface-manager/demo.ts` |
| **State dir** | `.pi/multi-agent-v2/surface-demo/` |
| **Status** | Used by broker in production; standalone demo added; cmux decoupled |

```bash
npm run surface:demo                      # full walkthrough (safe/in-memory)
npm run surface:demo -- create reviewer
npm run surface:demo -- list
npm run surface:demo -- exists <surfaceId>
npm run surface:demo -- reconcile
npm run surface:demo -- close <surfaceId>
npm run surface:demo -- init --live       # real cmux
npm run surface:demo -- create reviewer --live
```

---

#### 011 — Surface Runtime (`ProcessPiCli`)

| | |
|---|---|
| **What it does** | Launch Pi inside a surface pane via `SurfaceBackend` (not direct cmux calls). Shares one backend instance with surface manager. Currently sends bare `pi` command; pane cwd set by surface manager. |
| **Implementation** | `packages/runtime/src/pi-cli.ts` (`ProcessPiCli`) |
| **Demo** | `scripts/surface-runtime/demo.ts` |
| **Status** | Decoupled from cmux; persona launch command not yet consumed by `ProcessPiCli` in production |

```bash
npm run surface-runtime:demo              # safe mode (prints what would be typed)
npm run surface-runtime:demo:live           # real cmux pane + pi
npm run surface-runtime:demo -- --live --title reviewer
```

**Live prerequisites:** cmux daemon running, `pi` on PATH, connector at `.pi/extensions/multi-agent-v2`.

---

#### 012 — Persona Manager

| | |
|---|---|
| **What it does** | Read-only catalog of pre-built personas loaded from YAML. Broker should consume these at spawn time but not assemble them. Also builds copy-pasteable `pi` launch commands. |
| **Contract** | `packages/contracts/src/ports/persona-manager.ts` |
| **Implementation** | `packages/broker-core/src/infrastructure/persona/yaml-persona-manager.ts` |
| **YAML parser** | `parse-simple-yaml.ts`, `parse-persona-yaml.ts` |
| **Launch config mapper** | `persona-launch-config.ts` → `ResolvedLaunchConfig` |
| **Pi command builder** | `build-pi-launch-command.ts` (extensions/tools/skills passed verbatim from YAML; supports `append-system-prompt`) |
| **Mock personas** | `scripts/persona-manager/personas/orchestrator.yaml`, `scout.yaml`, `planner.yaml` |
| **Demo** | `scripts/persona-manager/demo.ts` |
| **Status** | Demo only — broker boot still uses hardcoded `DEFAULT_PERSONAS` / SQLite seed |

```bash
npm run persona:demo                      # list + get + launch config + command
npm run persona:demo -- get scout
npm run persona:demo -- command scout
npm run persona:demo -- command scout --append "Focus on auth."
npm run persona:test
```

**Key design note:** Extensions, tools, and skills are passed **verbatim** from YAML (no path resolution). `append-system-prompt` is exposed for extra system prompt text.

---

### Extracted from `broker.ts` and wired in

#### 013 — Agent Registration Service ✅ WIRED

| | |
|---|---|
| **What it does** | Agent lifecycle after spawn: register connector, heartbeats, disconnect, reconnect, get/list agents. |
| **Implementation** | `packages/broker-core/src/application/agent-registration-service.ts` |
| **Tests** | `packages/broker-core/src/application/agent-registration-service.test.ts`, `reconnect.test.ts` |
| **Demo** | `scripts/agent-registration/demo.ts` |
| **Broker delegation** | `broker.ts` calls `this.registration.register/heartbeat/disconnect/reconnect/getAgent/listAgents` |
| **Status** | **Extracted and wired into `broker.ts`** |

```bash
npm run registration:demo                 # full walkthrough
npm run registration:demo -- register
npm run registration:demo -- heartbeat <agentId> <connectionId>
npm run registration:demo -- disconnect <agentId>
npm run registration:demo -- reconnect <agentId>
npm run registration:demo -- get <agentId>
npm run registration:demo -- list
npm run registration:test
```

**Exposed methods:**

- `register(request)` — agent connects back after spawn
- `heartbeat(request)` — keepalive
- `disconnect(request)` — connection lost
- `reconnect(request)` — agent reconnects with credential
- `getAgent(agentId)` / `listAgents(filter?)` — read views

---

#### 014 — Task Manager ✅ WIRED

| | |
|---|---|
| **What it does** | Application-facing task storage: save, get, list `TaskRecord`s. Wraps `TaskRepository`. |
| **Contract** | `packages/contracts/src/ports/task-manager.ts` |
| **Implementation** | `packages/broker-core/src/infrastructure/task/repository-task-manager.ts` |
| **Initial task helper** | `packages/broker-core/src/infrastructure/task/materialize-initial-task.ts` (`buildInitialTaskRecord`) |
| **Tests** | `packages/broker-core/src/infrastructure/task/repository-task-manager.test.ts` |
| **Demo** | `scripts/task-manager/demo.ts` |
| **Broker delegation** | `broker.ts` uses `deps.taskManager` instead of `deps.tasks` directly |
| **Status** | **Extracted and wired into `broker.ts`** |

```bash
npm run task:demo
npm run task:test
```

**Spawn flow context:** When `requestSpawn` includes `initialTask`, broker calls `buildInitialTaskRecord` → `taskManager.save` → sends task message (delivery waits until agent registers).

---

## Status summary

| Status | Players |
|--------|---------|
| **Demo only** — not wired into production `broker-server.ts` | 001–008 (socket, identity, delivery, mailbox, message-repo, client delivery, wire, policy) |
| **Demo only** — broker spawn path not using new pieces | 009–012 (workspace, surface, runtime, persona) |
| **Extracted + wired into `broker.ts`** | 013 Registration, 014 Task Manager |

---

## What remains in `broker.ts` (not yet extracted)

High-level domains still monolithic in `packages/broker-core/src/application/broker.ts`:

| Domain | Examples |
|--------|----------|
| **Spawn orchestration** | `requestSpawn`, compensation, `ResolvedLaunchConfig` assembly, waiting for connector |
| **Release** | `requestRelease`, graceful/forced drain, workspace teardown |
| **Send / messaging policy** | `send`, reply routing, `BrokerAgentMessagingPolicy` (production policy, separate from demo `StaticAgentRoutingPolicy`) |
| **Orchestrator lease** | `acquireOrchestratorLease`, fencing |
| **Run results** | `publishRunResult`, settlement |
| **Artifacts** | `registerArtifact`, verification |
| **Recovery** | `recover`, `retryOrphanedTasks` |
| **Reconciliation** | `reconcile` (via `ReconcilerImpl`) |
| **Control plane** | `BrokerControlPlanePolicy` |

---

## What remains in `broker-server.ts` (inline code to delete after wiring)

Once 002 + 004 are integrated:

| Delete from `broker-server.ts` | Replace with |
|-------------------------------|--------------|
| `ConnectionPrincipal`, `contexts` Map | `ConnectionIdentityRegistry` + `SocketConnectionBridge` |
| `requireOrchestrator()`, `principalForSend()` | `ConnectionMethodGuard` + registry lookups |
| `liveSockets`, `socketToAgent`, `pending` | `BrokerClientMessageDeliveryService` |
| `deliver()`, `enqueuePending()`, `flushPending()` | `deliveryService.deliver()` + `onClientConnected()` |
| Principal binding in authenticate/register/reconnect | `registry.bind()` + `deliveryService.onClientConnected()` |
| Disconnect cleanup of live socket maps | `deliveryService.onClientDisconnected()` + `bridge.release()` |

---

## Recommended next steps (for follow-up agent)

### Priority 1 — Wire messaging stack into `broker-server.ts`

Integrate 002 + 006 (+ optionally 008) so production uses the same path as `delivery:demo` and `policy:demo`. Then delete inline delivery code from `broker-server.ts`.

### Priority 2 — Wire spawn path

1. Boot broker with `YamlPersonaManager` instead of `DEFAULT_PERSONAS`
2. Use `buildPiLaunchCommand(persona)` in `ProcessPiCli` instead of bare `pi`
3. Ensure surface pane cwd is set by surface manager (already the design)

### Priority 3 — Continue `broker.ts` decomposition

Logical next extractions (in suggested order):

1. **Spawn service** — `requestSpawn` + compensation + initial task delivery
2. **Release service** — `requestRelease` + drain + workspace/surface cleanup
3. **Orchestrator lease service** — already exists as `orchestrator-lease-service.ts` but may need demo

---

## Key file index

```
packages/contracts/src/ports/
  unix-socket-endpoint.ts
  connection-identity.ts
  message-delivery.ts
  message-repository.ts
  client-message-delivery.ts
  agent-routing-policy.ts
  workspace-manager.ts
  surface-manager.ts
  surface-backend.ts
  persona-manager.ts
  task-manager.ts

packages/broker-core/src/
  application/
    broker.ts                          ← still monolithic (minus registration + tasks)
    broker-server.ts                   ← inline identity + delivery
    agent-registration-service.ts      ← WIRED
    client-message-delivery-service.ts
    policy-gated-client-message-delivery-service.ts
  infrastructure/
    connection-identity/
    message-delivery/
    persona/
    task/

packages/runtime/src/
  pi-cli.ts                            ← ProcessPiCli (uses SurfaceBackend)

scripts/
  unix-socket-endpoint/demo.ts         → socket:demo
  connection-identity/demo.ts          → identity:demo
  message-delivery/demo.ts             → message:demo
  message-mailbox/demo.ts              → mailbox:demo
  message-repository/demo.ts           → message-repo:demo
  client-message-delivery/demo.ts      → delivery:demo
  messaging-policy/demo.ts             → policy:demo
  workspace-manager/demo.ts            → workspace:demo
  surface-manager/demo.ts              → surface:demo
  surface-runtime/demo.ts              → surface-runtime:demo
  persona-manager/demo.ts              → persona:demo
  agent-registration/demo.ts           → registration:demo
  task-manager/demo.ts                 → task:demo

docs/architecture/
  migrations/001-unix-socket-endpoint.md
  migrations/002-connection-identity.md
  migrations/003-message-delivery.md
  migrations/004-client-message-delivery-service.md
  broker-decomposition.html            ← older visual map (covers 001–004 only)
  broker-decomposition-handoff.md      ← this document
```

---

## Verification commands

Run all demo tests before integrating:

```bash
npm run socket:demo -- client /tmp/ma2-demo.sock hello   # needs server in another terminal
npm run identity:demo -- client orchestrator /tmp/ma2-identity.sock
npm run message-repo:test
npm run message-wire:test
npm run workspace:demo
npm run surface:demo
npm run surface-runtime:demo
npm run persona:test && npm run persona:demo
npm run registration:test && npm run registration:demo
npm run task:test && npm run task:demo
```

Full broker-core test suite (after changes):

```bash
npx vitest run packages/broker-core/
npm run typecheck
```

---

## Design principles established during decomposition

1. **Parallel build** — new player gets contract + impl + tests + demo before deleting old inline code
2. **Push-only clients** — client connects and listens; broker pushes all messages (live or from storage)
3. **No tight coupling in demos** — identity demo does not call `requestSpawn`; each demo exercises one slice
4. **Pluggable backends** — `SurfaceBackend` swappable (Safe vs cmux), same pattern as workspace/git
5. **Persona is pre-built** — broker consumes personas; it does not assemble them
6. **ProcessPiCli is thin** — gets launch command from persona builder; only sends commands to surface pane
7. **Verbatim YAML values** — extensions, tools, skills passed as written in persona YAML (no path resolution)
