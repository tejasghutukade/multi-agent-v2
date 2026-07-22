/**
 * Runnable demo for the extracted Unix socket endpoint layer.
 *
 * Usage:
 *   npm run socket:demo -- server [socketPath]
 *   npm run socket:demo -- client [socketPath] [message]
 *
 * Examples:
 *   npm run socket:demo -- server /tmp/ma2-demo.sock
 *   npm run socket:demo -- client /tmp/ma2-demo.sock hello
 *
 * Terminal 1: start server (creates socket file, echoes messages)
 * Terminal 2: run client (connects, sends message, prints echo)
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  NodeUnixSocketEndpoint,
  NodeUnixSocketEndpointClient,
} from "../../packages/broker-transport-unix/src/node-unix-socket-endpoint.js";

const DEFAULT_SOCKET = join(process.cwd(), ".pi", "multi-agent-v2", "demo.sock");

function usage(): never {
  console.log(`
Unix socket endpoint demo (transport layer only — no broker RPC)

  npm run socket:demo -- server [socketPath]
  npm run socket:demo -- client [socketPath] [message]

Default socket path: ${DEFAULT_SOCKET}
`);
  process.exit(1);
}

async function runServer(socketPath: string): Promise<void> {
  const endpoint = new NodeUnixSocketEndpoint({ socketPath });
  await endpoint.listen((connection) => {
    console.log(`[server] client connected: ${connection.id}`);
    connection.onData((chunk) => {
      const text = chunk.trim();
      console.log(`[server] received: ${text}`);
      connection.write(`echo:${text}\n`);
    });
    connection.onClose(() => {
      console.log(`[server] client disconnected: ${connection.id}`);
    });
  });

  console.log(`[server] listening on ${socketPath}`);
  console.log(`[server] socket file exists: ${existsSync(socketPath)}`);
  console.log("[server] waiting for clients (Ctrl+C to stop)");

  const shutdown = async () => {
    console.log("\n[server] closing...");
    await endpoint.close();
    console.log(`[server] socket file exists after close: ${existsSync(socketPath)}`);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function runClient(socketPath: string, message: string): Promise<void> {
  if (!existsSync(socketPath)) {
    console.error(`[client] socket file not found: ${socketPath}`);
    console.error("[client] start the server first");
    process.exit(1);
  }

  const client = new NodeUnixSocketEndpointClient({ socketPath });
  await client.connect();
  console.log(`[client] connected to ${socketPath}`);

  const reply = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for echo")), 5000);
    client.onData((chunk) => {
      clearTimeout(timer);
      resolve(chunk.trim());
    });
    client.onError(reject);
    client.write(`${message}\n`);
  });

  console.log(`[client] sent: ${message}`);
  console.log(`[client] reply: ${reply}`);
  await client.disconnect();
  console.log("[client] disconnected");
}

async function main(): Promise<void> {
  const [, , mode, pathArg, messageArg] = process.argv;
  if (!mode || (mode !== "server" && mode !== "client")) usage();

  const socketPath = resolve(pathArg ?? DEFAULT_SOCKET);

  if (mode === "server") {
    await runServer(socketPath);
    return;
  }

  const message = messageArg ?? "hello";
  await runClient(socketPath, message);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
