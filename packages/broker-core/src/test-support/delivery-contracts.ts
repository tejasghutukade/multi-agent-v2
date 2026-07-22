import { describe, expect, it } from "vitest";

import { parseAgentId, parseMessageId, parseProjectId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { Clock } from "@contracts/ports/clock";
import type { LiveConnectionDirectory } from "@contracts/ports/message-delivery";
import type { MessageRepository } from "@contracts/ports/message-repository";

import { StoreAndForwardDelivery } from "../infrastructure/message-delivery/store-and-forward-delivery.js";

const PROJECT = parseProjectId("proj");
const ORCH = parseAgentId("proj:o");
const CHILD = parseAgentId("proj:s");

function makeMessage(messageId: string, text: string): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(messageId),
    idempotencyKey: `idem-${messageId}`,
    correlationId: "c1",
    projectId: PROJECT,
    from: ORCH,
    to: CHILD,
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text },
    createdAt: "2024-01-01T00:00:00.000Z",
  };
}

export interface StoreAndForwardFixture {
  delivery: StoreAndForwardDelivery;
  directory: LiveConnectionDirectory;
  messages: MessageRepository;
  clock: Clock;
  pushed: AgentMessage[];
}

export function describeStoreAndForwardDeliveryContract(
  create: () => StoreAndForwardFixture,
): void {
  describe("StoreAndForwardDelivery contract", () => {
    it("saves to MessageRepository when recipient is offline", async () => {
      const { delivery, messages } = create();
      const message = makeMessage("m-offline", "waiting");
      expect(await delivery.route(message)).toBe("saved");
      const found = await messages.findById(message.messageId);
      expect(found?.message.body.text).toBe("waiting");
      expect(await messages.findUnacknowledged(CHILD)).toHaveLength(1);
    });

    it("pushes live when recipient is connected", async () => {
      const { delivery, directory, pushed } = create();
      directory.bind(CHILD, "conn-1");
      const message = makeMessage("m-live", "now");
      expect(await delivery.route(message)).toBe("delivered");
      expect(pushed).toEqual([message]);
    });

    it("replays unacknowledged messages when recipient connects", async () => {
      const { delivery, directory, pushed } = create();
      const message = makeMessage("m-replay", "replay me");
      expect(await delivery.route(message)).toBe("saved");
      expect(pushed).toEqual([]);

      directory.bind(CHILD, "conn-1");
      expect(await delivery.onRecipientConnected(CHILD)).toBe(1);
      expect(pushed).toEqual([message]);
    });
  });
}
