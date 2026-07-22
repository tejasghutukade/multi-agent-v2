/**
 * Runnable walkthrough of the MessageRepository contract (no socket, no broker).
 *
 * Usage:
 *   npm run message-repo:demo
 */

import { parseAgentId, parseMessageId, parseProjectId } from "../../packages/contracts/src/ids.js";
import type { StoredMessage } from "../../packages/contracts/src/messages.js";
import type { MessageRepository } from "../../packages/contracts/src/ports/message-repository.js";
import { InMemoryMessageRepository } from "../../packages/broker-core/src/infrastructure/in-memory/in-memory-message-repository.js";
import { FakeClock } from "../../packages/broker-core/src/infrastructure/in-memory/fake-clock.js";
import { InMemoryLiveConnectionDirectory } from "../../packages/broker-core/src/infrastructure/message-delivery/in-memory-live-connection-directory.js";
import { StoreAndForwardDelivery } from "../../packages/broker-core/src/infrastructure/message-delivery/store-and-forward-delivery.js";

const PROJECT = parseProjectId("demo");
const ORCH = parseAgentId("demo:orchestrator");
const CHILD = parseAgentId("demo:reviewer:1");

function sample(text: string, messageId: string): StoredMessage {
  return {
    message: {
      schemaVersion: 1,
      messageId: parseMessageId(messageId),
      idempotencyKey: `idem-${messageId}`,
      correlationId: "demo",
      projectId: PROJECT,
      from: ORCH,
      to: CHILD,
      type: "instruction",
      requestedDelivery: "nextTurn",
      urgency: "normal",
      expectsReply: false,
      body: { text },
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    status: "delivered",
    deliveredAt: "2026-01-01T00:00:00.000Z",
    acknowledgedAt: null,
  };
}

async function exerciseRepository(repo: MessageRepository): Promise<void> {
  console.log("\n=== MessageRepository contract ===\n");

  const stored = sample("Hello from orchestrator", "msg-1");
  await repo.save(stored);
  console.log(`save()           → stored messageId=${stored.message.messageId}`);

  const byId = await repo.findById(stored.message.messageId);
  console.log(`findById()       → "${byId?.message.body.text}"`);

  const byRecipient = await repo.findByRecipient(CHILD);
  console.log(`findByRecipient()→ ${byRecipient.length} message(s) for ${CHILD}`);

  const unacked = await repo.findUnacknowledged(CHILD);
  console.log(`findUnacknowledged() → ${unacked.length} waiting for ack`);

  await repo.markAcknowledged(stored.message.messageId, "2026-01-01T00:00:01.000Z");
  console.log(`markAcknowledged() → done`);

  const afterAck = await repo.findUnacknowledged(CHILD);
  console.log(`findUnacknowledged() → ${afterAck.length} after ack`);

  await repo.recordKey("spawn-key-1");
  const dup = await repo.isDuplicateKey("spawn-key-1");
  console.log(`isDuplicateKey("spawn-key-1") → ${dup}`);
}

async function exerciseStoreAndForward(): Promise<void> {
  console.log("\n=== StoreAndForwardDelivery (uses MessageRepository) ===\n");

  const directory = new InMemoryLiveConnectionDirectory();
  const messages = new InMemoryMessageRepository();
  const clock = new FakeClock();
  const pushed: string[] = [];

  const delivery = new StoreAndForwardDelivery(
    directory,
    messages,
    (_connectionId, message) => {
      pushed.push(message.body.text);
      return true;
    },
    clock,
  );

  const offline = sample("Saved while agent offline", "msg-2");
  const outcome = await delivery.route(offline.message);
  console.log(`route() while offline → ${outcome}`);
  console.log(`findUnacknowledged()  → ${(await messages.findUnacknowledged(CHILD)).length} message(s)`);

  directory.bind(CHILD, "conn-1");
  const replayed = await delivery.onRecipientConnected(CHILD);
  console.log(`onRecipientConnected() → pushed ${replayed} message(s): ${pushed.join(", ")}`);
}

async function main(): Promise<void> {
  const repo = new InMemoryMessageRepository();
  await exerciseRepository(repo);
  await exerciseStoreAndForward();
  console.log("\nDone. Run `npm run message-repo:test` for automated contract tests.\n");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
