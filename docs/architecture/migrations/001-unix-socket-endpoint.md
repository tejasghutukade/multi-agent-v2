# Migration 001 — Extract Unix Socket Endpoint

**Status:** In progress (parallel build — original code kept)  
**Date:** 2026-07-19

## Goal

Separate **Unix socket lifecycle** (create socket file, bind, listen, connect, unlink) from
**JSON-RPC broker transport** so the broker can be decomposed piece by piece behind reusable contracts.

## What we created

| New artifact | Location | Role |
|---|---|---|
| Port contract | `packages/contracts/src/ports/unix-socket-endpoint.ts` | `UnixSocketEndpoint`, `UnixSocketEndpointClient`, `UnixSocketConnection` |
| Node implementation | `packages/broker-transport-unix/src/node-unix-socket-endpoint.ts` | `NodeUnixSocketEndpoint`, `NodeUnixSocketEndpointClient` |
| Unit tests | `packages/broker-transport-unix/src/unix-socket-endpoint.test.ts` | Socket file create/remove + echo round-trip |
| Runnable demo | `scripts/unix-socket-endpoint/demo.ts` | Manual server/client test (no broker) |
| npm script | `package.json` → `socket:demo` | Convenience entry point |

## What stays unchanged (for now)

| Existing code | Location | Socket logic today |
|---|---|---|
| `UnixSocketServer` | `packages/broker-transport-unix/src/unix-socket-server.ts` | Inline `unlinkSync` + `createServer` + `listen(socketPath)` |
| `UnixSocketClient` | `packages/broker-transport-unix/src/unix-socket-client.ts` | Inline `connect(socketPath)` |
| `BrokerServer` | `packages/broker-core/src/application/broker-server.ts` | Wraps `UnixSocketServer` (unchanged) |
| Broker boot | `apps/broker/src/main.ts`, `packages/broker-cli/src/cli.ts` | Calls `createBrokerServer` → `startBroker` → `server.start()` |

**Nothing was deleted.** The production path still uses `UnixSocketServer` directly.

## Responsibility split (target architecture)

```text
UnixSocketEndpoint          ← NEW (this migration)
    bind / listen / connect / unlink socket file only

UnixSocketServer            ← existing (next migration)
    JSON-RPC framing + request dispatch (composes Endpoint)

BrokerServer                ← existing
    connection principals, live delivery, pending queue

Broker                      ← existing (future split)
    domain logic only
```

## How to run the demo

Terminal 1 — start server (creates socket file):

```bash
npm run socket:demo -- server /tmp/ma2-demo.sock
```

Terminal 2 — connect and send a message:

```bash
npm run socket:demo -- client /tmp/ma2-demo.sock hello
```

Expected output:

- Server logs `listening on /tmp/ma2-demo.sock` and `socket file exists: true`
- Client logs `connected`, `sent: hello`, `reply: echo:hello`
- Server logs `received: hello`

Run tests:

```bash
npm test -- packages/broker-transport-unix/src/unix-socket-endpoint.test.ts
```

## Next migration step (not done yet)

1. Refactor `UnixSocketServer` to compose `NodeUnixSocketEndpoint` internally (delete duplicate bind/unlink code from `unix-socket-server.ts`).
2. Refactor `UnixSocketClient` to compose `NodeUnixSocketEndpointClient` for connect/disconnect only.
3. Once tests pass, remove duplicated socket lifecycle code from the old files.
4. `BrokerServer` stays unchanged — it only depends on `UnixSocketServer` API.

## Contract notes

- `UnixSocketEndpoint` is transport-only; it knows nothing about broker RPC methods.
- `ensureParentDir` defaults to `true` so `.pi/multi-agent-v2/` is created automatically (matches broker boot behavior in `apps/broker/src/main.ts`).
- EPIPE errors on write are swallowed (same behavior as existing `UnixSocketServer.push`).
