# Migration 002 — Extract Connection Identity

**Status:** Done (wired into production BrokerServer — see 002b-004b-production-wire.md)  
**Date:** 2026-07-19 (updated 2026-07-20)

## Goal

Separate **connection identity** (who is connected: unauthenticated → orchestrator or agent)
from **BrokerServer** dispatch so privileged RPC methods can be guarded consistently and
identity is bound only at authenticate/register/reconnect — never from message payloads (M1.6 #3).

## What we created

| New artifact | Location | Role |
|---|---|---|
| Port contract | `packages/contracts/src/ports/connection-identity.ts` | `ConnectionPrincipal`, `ConnectionIdentityState`, `ConnectionIdentityRegistry`, `ConnectionMethodGuard`, `BROKER_METHOD_ACCESS` |
| In-memory registry | `packages/broker-core/src/infrastructure/connection-identity/in-memory-connection-identity-registry.ts` | Transport-agnostic identity store keyed by connection id |
| Method guard | `packages/broker-core/src/infrastructure/connection-identity/broker-connection-method-guard.ts` | Enforces orchestrator/agent/any-auth/public/read access per RPC method |
| Socket bridge | `packages/broker-core/src/infrastructure/connection-identity/socket-connection-bridge.ts` | Maps Node `Socket` ↔ string connection id for gradual BrokerServer adoption |
| Unit tests | `packages/broker-core/src/infrastructure/connection-identity/connection-identity.test.ts` | Registry + guard behavior |
| Runnable demo | `scripts/connection-identity/demo.ts` | Identity presentation only (`present_identity` message — no broker RPCs) |
| npm script | `package.json` → `identity:demo` | Convenience entry point |

## What stays unchanged (for now)

| Existing code | Location | Identity logic today |
|---|---|---|
| `ConnectionPrincipal` (private) | `packages/broker-core/src/application/broker-server.ts` | Inline type + `contexts` Map |
| `requireOrchestrator`, `principalForSend` | `broker-server.ts` | Private methods on `BrokerServer` |
| Principal binding | `broker-server.ts` `invoke()` | Set on `authenticate` / `register` / `reconnect` |
| `liveSockets`, `socketToAgent` | `broker-server.ts` | Delivery enrollment (separate concern; not moved yet) |
| `MessagePrincipal` | `packages/contracts/src/ports/broker-client.ts` | Unchanged; conversion now also available via registry |

**Nothing was deleted.** Production still uses inline identity in `BrokerServer`.

## Method access rules (mirrors broker-server today)

| Access | Methods |
|---|---|
| **Public** | `acquireOrchestratorLease` |
| **Orchestrator bind** | `authenticate` |
| **Agent bind** | `register`, `reconnect` |
| **Orchestrator required** | `requestSpawn`, `requestRelease`, `reconcile`, `recover`, `retryOrphanedTasks` |
| **Agent required** | `publishRunResult`, `registerArtifact` |
| **Any authenticated** | `send`, `heartbeat`, `disconnect`, `acknowledge`, `ingestLifecycle` |
| **Read (unauthenticated)** | `listAgents`, `getTask`, `getSpawn`, `getRun`, `getRunResult`, `listTaskRuns`, `getTaskResult`, `getEvents`, `getAgent`, `getMessage`, `subscribe`, `unsubscribe` |

**Future tightening:** `ingestLifecycle` should require agent auth when `event.agentId` matches the bound agent (documented, not enforced yet).

## Responsibility split (target architecture)

```text
ConnectionIdentityRegistry   ← NEW (this migration)
    bind / require / toMessagePrincipal per connection id

ConnectionMethodGuard        ← NEW (this migration)
    assertAllowed(method, identityState) before dispatch

SocketConnectionBridge       ← NEW (adapter)
    Socket ↔ connectionId for Node transport

BrokerServer                 ← existing (next step 002b)
    compose registry + guard; drop inline contexts/principal helpers
```

## How to run the demo

Terminal 1 — start server:

```bash
npm run identity:demo -- server /tmp/ma2-identity.sock
```

Terminal 2 — orchestrator client (presents identity, stays connected):

```bash
npm run identity:demo -- client orchestrator /tmp/ma2-identity.sock
```

Terminal 3 (optional) — agent client:

```bash
npm run identity:demo -- client agent /tmp/ma2-identity.sock
```

Expected server output when identity is valid:

- `connection opened: <id> (no identity yet)`
- `identity accepted: kind=orchestrator projectId=demo ...`
- `staying connected`

Expected client output:

- `identity accepted: kind=orchestrator ...`
- `staying connected — Ctrl+C to exit`

The demo uses a dedicated `present_identity` wire message — not broker RPC method names.

Run tests:

```bash
npm test -- packages/broker-core/src/infrastructure/connection-identity/connection-identity.test.ts
```

## Next migration step (002b — done)

See [002b-004b-production-wire.md](./002b-004b-production-wire.md). Production
`BrokerServer` now uses the registry, guard, and bridge.

## Contract notes

- Registry keys are opaque string connection ids (transport-agnostic); the socket bridge is Node-specific.
- `toMessagePrincipal` lives in the identity layer so BrokerServer does not duplicate principal shaping.
- Bind methods (`authenticate`, `register`, `reconnect`) are allowed on unauthenticated connections; privileged methods are rejected until identity is bound.
