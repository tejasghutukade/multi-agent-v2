import { createServer, type Server, type Socket } from "node:net";
import { existsSync, unlinkSync } from "node:fs";

import { encodeFrame, LineBuffer } from "./framing";
import type { JsonRpcRequest, JsonRpcResponse } from "./protocol";

export type RequestHandler = (request: JsonRpcRequest, socket: Socket) => Promise<JsonRpcResponse>;

export class UnixSocketServer {
  private server: Server | null = null;

  constructor(
    private readonly socketPath: string,
    private readonly handle: RequestHandler,
    private readonly onDisconnect?: (socket: Socket) => void,
  ) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
      const server = createServer((socket) => this.onConnection(socket));
      this.server = server;
      server.on("error", reject);
      server.listen(this.socketPath, () => resolve());
    });
  }

  private onConnection(socket: Socket): void {
    const lineBuffer = new LineBuffer();
    socket.setEncoding("utf8");
    socket.on("data", async (chunk: string) => {
      for (const line of lineBuffer.push(chunk)) {
        if (!line) continue;
        const request = JSON.parse(line) as JsonRpcRequest;
        const response = await this.handle(request, socket);
        // The client may have exited (e.g. a released agent closing its socket)
        // between handling and writing the response; tolerate a broken pipe.
        try {
          socket.write(encodeFrame(response));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
        }
      }
    });
    // A write to a client that already disconnected surfaces as an EPIPE error
    // event (not a synchronous throw); swallow it so a released agent exiting
    // its socket does not crash the server.
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") throw error;
    });
    socket.on("close", () => this.onDisconnect?.(socket));
  }

  async stop(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
  }

  /**
   * Server-initiated push to a connected socket (e.g. message delivery).
   * Returns `true` if the frame was written, `false` if the write failed
   * (socket gone/broken) so the caller can requeue rather than losing it.
   */
  push(socket: Socket, request: JsonRpcRequest): boolean {
    try {
      socket.write(encodeFrame(request));
      return true;
    } catch (error) {
      // Client may have disconnected before the push landed; report failure
      // so the caller can re-queue the message instead of dropping it.
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
      return false;
    }
  }
}
