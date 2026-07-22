import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "node:net";

import { parseAgentId, parseMessageId, parseProjectId } from "@contracts/ids";
import type { AgentMessage, MessageReceipt } from "@contracts/messages";
import { UnixSocketServer } from "./unix-socket-server";
import { UnixSocketClient } from "./unix-socket-client";
import { UnixSocketBrokerTransport } from "./unix-socket-broker-transport";

function sampleMessage(): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId("m1"),
    idempotencyKey: "idem-1",
    correlationId: "c1",
    projectId: parseProjectId("p"),
    from: parseAgentId("p:o"),
    to: parseAgentId("p:s"),
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text: "hi" },
    createdAt: "2024-01-01T00:00:00.000Z",
  };
}

describe("Unix socket broker transport", () => {
  let dir: string;
  let socketPath: string;
  let server: UnixSocketServer | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "broker-"));
    socketPath = join(dir, "broker.sock");
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  it("round-trips a generic request/response", async () => {
    server = new UnixSocketServer(socketPath, async (request) => ({
      id: request.id,
      ok: true,
      result: { echoed: request.method },
    }));
    await server.start();
    const client = new UnixSocketClient(socketPath);
    await client.connect();
    const response = await client.request({ method: "ping" });
    expect(response.ok).toBe(true);
    expect((response.result as { echoed: string }).echoed).toBe("ping");
    await client.disconnect();
  });

  it("serves BrokerTransport.send over a real unix socket", async () => {
    server = new UnixSocketServer(socketPath, async (request) => {
      if (request.method === "send") {
        const receipt: MessageReceipt = {
          messageId: (request.params as AgentMessage).messageId,
          status: "delivered",
        };
        return { id: request.id, ok: true, result: receipt };
      }
      return {
        id: request.id,
        ok: false,
        error: { code: "unknown_method", message: request.method },
      };
    });
    await server.start();
    const transport = new UnixSocketBrokerTransport({ socketPath });
    await transport.connect();
    const receipt = await transport.send(sampleMessage());
    expect(receipt.status).toBe("delivered");
    expect(receipt.messageId).toBe(parseMessageId("m1"));
    await transport.disconnect();
  });

  it("removes the socket file on stop", async () => {
    server = new UnixSocketServer(socketPath, async (request) => ({
      id: request.id,
      ok: true,
    }));
    await server.start();
    expect(existsSync(socketPath)).toBe(true);
    await server.stop();
    expect(existsSync(socketPath)).toBe(false);
  });

  it("buffers notifications that arrive before a handler is registered", async () => {
    const received: string[] = [];
    let peerSocket: Socket | undefined;
    // Capture the peer socket so the server can push a notification in
    // response to a request, before the client registers its handler.
    server = new UnixSocketServer(
      socketPath,
      async (request, socket) => {
        const srv = server!;
        peerSocket = socket;
        if (request.method === "notify") {
          srv.push(socket, { id: "n1", method: "message", params: { v: 1 } });
          return { id: request.id, ok: true, result: {} };
        }
        return { id: request.id, ok: true };
      },
    );
    await server.start();
    const client = new UnixSocketClient(socketPath);
    await client.connect();

    // Trigger a server push while no handler is yet registered; the
    // notification frame should be buffered, not dropped.
    await client.request({ method: "notify" });
    server.push(peerSocket!, { id: "n2", method: "message", params: { v: 2 } });
    // Let the n2 frame reach the client and join the buffer before handler set.
    await new Promise((resolve) => setTimeout(resolve, 10));

    client.onNotification((req) => received.push(String((req.params as { v: number }).v)));
    // Buffered n1 plus live n2 must both arrive, in order, and none dropped.
    expect(received).toEqual(["1", "2"]);
    await client.disconnect();
  });
});
