/**
 * Contract tests for message storage + store-and-forward delivery.
 *
 * Run:
 *   npm run message-repo:test
 */

import { InMemoryMessageRepository } from "./in-memory-message-repository.js";
import { FakeClock } from "./fake-clock.js";
import { InMemoryLiveConnectionDirectory } from "../message-delivery/in-memory-live-connection-directory.js";
import { StoreAndForwardDelivery } from "../message-delivery/store-and-forward-delivery.js";
import { describeMessageRepositoryContract } from "../../test-support/repository-contracts.js";
import { describeStoreAndForwardDeliveryContract } from "../../test-support/delivery-contracts.js";

describeMessageRepositoryContract(() => new InMemoryMessageRepository());

describeStoreAndForwardDeliveryContract(() => {
  const directory = new InMemoryLiveConnectionDirectory();
  const messages = new InMemoryMessageRepository();
  const clock = new FakeClock();
  const pushed: import("@contracts/messages").AgentMessage[] = [];
  const delivery = new StoreAndForwardDelivery(
    directory,
    messages,
    (_connectionId, message) => {
      pushed.push(message);
      return true;
    },
    clock,
  );
  return { delivery, directory, messages, clock, pushed };
});
