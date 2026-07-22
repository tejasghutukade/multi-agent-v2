import type { AgentMessage } from "../../packages/contracts/src/messages.js";
import {
  parseAgentMessageNotification,
  type SendAgentMessageResponse,
  serializeSendAgentMessageRequest,
} from "../../packages/contracts/src/wire/agent-message-wire.js";
import type { NodeUnixSocketEndpointClient } from "../../packages/broker-transport-unix/src/node-unix-socket-endpoint.js";

export async function sendAgentMessage(
  client: NodeUnixSocketEndpointClient,
  message: AgentMessage,
): Promise<SendAgentMessageResponse> {
  const id = `send-${Date.now()}`;
  client.write(serializeSendAgentMessageRequest(id, message));

  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("timed out waiting for send response")), 5000);
    const onData = (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        const response = JSON.parse(line) as SendAgentMessageResponse;
        if (response.id === id) {
          clearTimeout(timer);
          resolve(response);
        }
      }
    };
    client.onData(onData);
  });
}

export function waitForAgentMessage(
  client: NodeUnixSocketEndpointClient,
  timeoutMs: number,
): Promise<AgentMessage> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for agent_message notification")),
      timeoutMs,
    );
    const onData = (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        try {
          const message = parseAgentMessageNotification(line);
          clearTimeout(timer);
          resolve(message);
        } catch {
          // ignore non-message lines (identity responses, etc.)
        }
      }
    };
    client.onData(onData);
  });
}
