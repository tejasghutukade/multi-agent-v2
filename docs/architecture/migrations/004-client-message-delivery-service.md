# Migration 004 — Client Message Delivery Service

**Status:** Done (wired into production BrokerServer — see 002b-004b-production-wire.md)  
**Date:** 2026-07-19 (updated 2026-07-20)

## Goal

One **intermediary service** the broker calls instead of wiring socket maps, storage,
and push logic inline. On connect: push owed messages. On deliver: push live or save.

## What we created

| Artifact | Location |
|---|---|
| Port | `packages/contracts/src/ports/client-message-delivery.ts` |
| Implementation | `packages/broker-core/src/application/client-message-delivery-service.ts` |
| Unit tests | `packages/broker-core/src/application/client-message-delivery-service.test.ts` |
| Demo | `scripts/client-message-delivery/demo.ts` |
| npm script | `delivery:demo` |

## API (what BrokerServer will call)

```typescript
interface ClientMessageDeliveryService {
  onClientConnected(agentId, connectionId): Promise<number>;  // bind + push owed
  onClientDisconnected(agentId): void;                        // unbind
  deliver(message): Promise<"delivered" | "saved">;           // push or persist
  isConnected(agentId): boolean;
}
```

Composes internally: `LiveConnectionDirectory` + `StoreAndForwardDelivery` + `MessageRepository`.

## How to run the demo

```bash
npm run delivery:demo -- server /tmp/ma2-delivery.sock
npm run delivery:demo -- client orchestrator /tmp/ma2-delivery.sock "Message waiting for you"
npm run delivery:demo -- client agent /tmp/ma2-delivery.sock
```

## Next step (004b — done)

See [002b-004b-production-wire.md](./002b-004b-production-wire.md). Production
`BrokerServer` uses `BrokerClientMessageDeliveryService` with `pushLive` as the
delivery sink (Broker.send still owns persistence).

Identity stays in `ConnectionIdentityRegistry`; policy/storage stays in `broker.ts`.
