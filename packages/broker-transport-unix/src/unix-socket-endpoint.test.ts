import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  NodeUnixSocketEndpoint,
  NodeUnixSocketEndpointClient,
} from "./node-unix-socket-endpoint";

describe("NodeUnixSocketEndpoint", () => {
  let dir: string;
  let socketPath: string;
  let server: NodeUnixSocketEndpoint | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("creates the socket file on listen and removes it on close", async () => {
    dir = mkdtempSync(join(tmpdir(), "ma2-endpoint-"));
    socketPath = join(dir, "broker.sock");

    server = new NodeUnixSocketEndpoint({ socketPath });
    await server.listen(() => undefined);

    expect(server.listening).toBe(true);
    expect(existsSync(socketPath)).toBe(true);

    await server.close();
    expect(server.listening).toBe(false);
    expect(existsSync(socketPath)).toBe(false);
  });

  it("round-trips bytes between server and client", async () => {
    dir = mkdtempSync(join(tmpdir(), "ma2-endpoint-"));
    socketPath = join(dir, "broker.sock");

    const received: string[] = [];
    server = new NodeUnixSocketEndpoint({ socketPath });
    await server.listen((connection) => {
      connection.onData((chunk) => {
        received.push(chunk);
        connection.write(`echo:${chunk}`);
      });
    });

    const client = new NodeUnixSocketEndpointClient({ socketPath });
    await client.connect();
    expect(client.connected).toBe(true);

    const reply = await new Promise<string>((resolve) => {
      client.onData(resolve);
      client.write("ping");
    });
    expect(reply).toBe("echo:ping");
    expect(received).toEqual(["ping"]);

    await client.disconnect();
  });
});
