# Migration 003 — Extract Message Delivery

**Status:** In progress (parallel build — original code kept)  
**Date:** 2026-07-19

## Goal

Separate **live message routing** (resolve `message.to` → connection → push, or queue until online)
from `BrokerServer` so delivery is a composable port, not inline `liveSockets` / `pending` maps.

## What we created

| New artifact | Location | Role |
|---|---|---|
| Port contract | `packages/contracts/src/ports/message-delivery.ts` | `LiveConnectionDirectory`, `MessageDelivery`, `MessageDeliverySink`, `DeliveryOutcome` |
| Live directory | `packages/broker-core/src/infrastructure/message-delivery/in-memory-live-connection-directory.ts` | `AgentId` → connection id |
| Delivery engine | `packages/broker-core/src/infrastructure/message-delivery/in-memory-message-delivery.ts` | Deliver or queue; flush on reconnect |
| Unit tests | `packages/broker-core/src/infrastructure/message-delivery/message-delivery.test.ts` | Deliver, queue, flush, write-failure re-queue |
| Runnable demo | `scripts/message-delivery/demo.ts` | Orchestrator + agent authenticate, send, reply |
| npm script | `package.json` → `message:demo` | Convenience entry point |

## What stays unchanged (for now)

| Existing code | Location | Delivery logic today |
|---|---|---|
| `liveSockets`, `socketToAgent` | `broker-server.ts` | Inline `Map<AgentId, Socket>` |
| `pending` queue | `broker-server.ts` | Inline `Map<AgentId, AgentMessage[]>` |
| `deliver`, `enqueuePending`, `flushPending` | `broker-server.ts` | Private methods |
| `setDeliverySink` hook | `broker.ts` / `broker-client.ts` | Callback from broker to server |

**Nothing was deleted.** Production still uses inline delivery in `BrokerServer`.

## Responsibility split (target architecture)

```text
LiveConnectionDirectory     ← NEW (this migration)
    bind / unbind / resolve AgentId → connectionId

MessageDelivery             ← NEW (this migration)
    deliver(message) → delivered | queued
    flushPending(agentId) on register/reconnect

ConnectionIdentityRegistry  ← migration 002
    who is on this connection (sender for outbound)

BrokerServer                ← existing (next step 003b)
    compose identity + directory + delivery; drop liveSockets/pending
```

## How to run the demo

Terminal 1 — server:

```bash
npm run message:demo -- server /tmp/ma2-message.sock
```

Terminal 2 — agent (start before orchestrator sends):

```bash
npm run message:demo -- client agent /tmp/ma2-message.sock
```

Terminal 3 — orchestrator (sends message, waits for reply):

```bash
npm run message:demo -- client orchestrator /tmp/ma2-message.sock "Do the review"
```

Expected flow:

1. Both clients `present_identity` (same wire shape as identity demo).
2. Server binds each principal's agent id in `LiveConnectionDirectory`.
3. Orchestrator `send_message` → server routes by `message.to` → agent receives `incoming_message`.
4. Agent auto-replies → orchestrator receives `incoming_message`.

Run tests:

```bash
npm test -- packages/broker-core/src/infrastructure/message-delivery/message-delivery.test.ts
```

## Next migration step (003b — not done yet)

Wire `BrokerServer` to use the new layer:

1. Add `InMemoryLiveConnectionDirectory` + `InMemoryMessageDelivery` as `BrokerServer` fields.
2. On `authenticate` / `register` / `reconnect`, call `directory.bind(agentId, connectionId)` + `delivery.flushPending(agentId)`.
3. Replace `setDeliverySink` callback body with `delivery.deliver(message)`.
4. On disconnect, `directory.unbind(agentId)`.
5. Remove `liveSockets`, `socketToAgent`, `pending`, `deliver`, `enqueuePending`, `flushPending` from `broker-server.ts`.

**Lines in broker-server.ts targeted for 003b:** `liveSockets` / `socketToAgent` (~49–51), `pending` (~54–55), `deliver` (~277–292), `enqueuePending` / `flushPending` (~294–306), enrollment in `authenticate`/`register`/`reconnect` (~112–114, 126–128, 144–146), disconnect cleanup (~375–378).
