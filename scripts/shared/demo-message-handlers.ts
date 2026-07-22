import type { AgentId } from "../../packages/contracts/src/ids.js";
import type { AgentMessage } from "../../packages/contracts/src/messages.js";
import type { ClientMessageDeliveryResult } from "../../packages/contracts/src/ports/client-message-delivery.js";
import { MessageValidationError } from "../../packages/contracts/src/errors.js";
import {
  parseSendAgentMessageRequest,
  type SendAgentMessageResponse,
  withTrustedSender,
} from "../../packages/contracts/src/wire/agent-message-wire.js";
import type { InMemoryConnectionIdentityRegistry } from "../../packages/broker-core/src/infrastructure/connection-identity/in-memory-connection-identity-registry.js";

export async function handleSendAgentMessage(
  line: string,
  connectionId: string,
  registry: InMemoryConnectionIdentityRegistry,
  deliver: (message: AgentMessage) => Promise<"delivered" | "saved" | "queued">,
  resolveSender: (connectionId: string) => AgentId,
): Promise<string> {
  return handleSendAgentMessageWithResult(
    line,
    connectionId,
    registry,
    async (message) => {
      const delivery = await deliver(message);
      return { ok: true as const, delivery };
    },
    resolveSender,
  );
}

export async function handleSendAgentMessageWithResult(
  line: string,
  connectionId: string,
  registry: InMemoryConnectionIdentityRegistry,
  deliver: (message: AgentMessage) => Promise<ClientMessageDeliveryResult>,
  resolveSender: (connectionId: string) => AgentId,
): Promise<string> {
  let requestId = "unknown";
  try {
    if (registry.get(connectionId).status !== "authenticated") {
      return JSON.stringify({
        id: requestId,
        ok: false,
        error: "send requires an authenticated connection",
      } satisfies SendAgentMessageResponse);
    }

    const request = parseSendAgentMessageRequest(line);
    requestId = request.id;
    const trusted = withTrustedSender(request.message, resolveSender(connectionId));
    const result = await deliver(trusted);
    if (!result.ok) {
      return JSON.stringify({
        id: request.id,
        ok: false,
        receipt: result.receipt,
      } satisfies SendAgentMessageResponse);
    }
    return JSON.stringify({
      id: request.id,
      ok: true,
      delivery: result.delivery,
      message: trusted,
    } satisfies SendAgentMessageResponse);
  } catch (error) {
    const message =
      error instanceof MessageValidationError
        ? error.message
        : error instanceof Error
          ? error.message
          : "send failed";
    return JSON.stringify({
      id: requestId,
      ok: false,
      error: message,
    } satisfies SendAgentMessageResponse);
  }
}
