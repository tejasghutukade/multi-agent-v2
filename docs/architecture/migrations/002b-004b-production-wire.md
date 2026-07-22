# Migration 002b + 004b — Wire identity + delivery into production BrokerServer

**Status:** Done (production `BrokerServer` uses extracted identity + delivery)  
**Date:** 2026-07-20

## Goal

Replace inline `contexts` / `liveSockets` / `pending` in production
[`broker-server.ts`](../../../packages/broker-core/src/application/broker-server.ts)
with:

1. **Connection identity** — `InMemoryConnectionIdentityRegistry` +
   `BrokerConnectionMethodGuard` + `SocketConnectionBridge`
2. **Client message delivery** — `BrokerClientMessageDeliveryService` for live
   enroll, DB unacked flush on connect, and push-only sink after `Broker.send`

Keep production RPC names: `authenticate` / `register` / `reconnect` / `send` /
`acknowledge`. Do **not** change `Broker.send` persistence or messaging policy.

## Key design notes

| Concern | Approach |
|---------|----------|
| Double-persist | `Broker.send` already saves via `MessageBroker`. Sink calls **`pushLive`** (no save). |
| Double-replay on reconnect | `AgentRegistrationService.reconnect` still reports `replayedMessageIds` but **does not** `deliverySink`-push. Push happens in `onClientConnected` after live bind. |
| Ack | Still `broker.acknowledge` (audit). Connector already acks after each push. |

## Manual verification (smoke)

Single process, numbered steps (safe mode, no cmux):

```bash
npm run broker:identity-delivery-smoke
```

Expected steps:

1. Boot BrokerServer (identity + delivery wired)
2. Orchestrator `authenticate`
3. Agent `register` then disconnect (offline)
4. Orchestrator `send` while offline → message stored unacked
5. Agent re-`register` → mailbox flush via `onClientConnected`
6. Agent `acknowledge`
7. Live `send` → immediate push → ack
8. `disconnect` + `reconnect` → **no replay** of acked messages

## Optional Pi path

With the real broker / Pi extension:

1. Spawn a specialist; confirm the task arrives once.
2. Reload the specialist session (reconnect).
3. Confirm the same task is **not** redelivered if the connector acked.

Note: the orchestrator daemon does not yet ack inbound specialist replies
(prototype daemon does). That is a later graft; this smoke covers orch→agent
ack explicitly.

## Prototype freeze

```bash
npm run prototype:demo
```

Must still pass. Shared API change is additive (`pushLive` only).

## Related unit tests

```bash
npx vitest run packages/broker-core/src/application/client-message-delivery-service.test.ts
npx vitest run packages/broker-core/src/infrastructure/message-delivery/store-and-forward-delivery.test.ts
npx vitest run packages/broker-core/src/application/agent-registration-service.test.ts
npx vitest run packages/broker-core/src/application/reconnect.test.ts
```
