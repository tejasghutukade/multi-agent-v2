import { connect, type Socket } from "node:net";
import { randomUUID } from "node:crypto";

import { encodeFrame, LineBuffer } from "./framing";
import type { JsonRpcRequest, JsonRpcResponse } from "./protocol";

export class UnixSocketClient {
  private socket: Socket | null = null;
  private readonly lineBuffer = new LineBuffer();
  private readonly pending = new Map<string, (response: JsonRpcResponse) => void>();
  private notifyHandler?: (request: JsonRpcRequest) => void;
  /** Notifications that arrived before a handler was registered (never dropped). */
  private readonly notifyQueue: JsonRpcRequest[] = [];
  private connected = false;

  constructor(private readonly socketPath: string) {}

  /**
   * Register a handler for server→client push frames (method-carrying).
   * Any notifications received before this call are buffered and flushed in
   * order immediately, so a reply pushed in the window before registration is
   * never silently dropped (Heisenberg race fix).
   */
  onNotification(handler: (request: JsonRpcRequest) => void): void {
    this.notifyHandler = handler;
    const queued = this.notifyQueue.splice(0, this.notifyQueue.length);
    for (const frame of queued) handler(frame);
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.socketPath);
      this.socket = socket;
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        for (const line of this.lineBuffer.push(chunk)) {
          if (!line) continue;
          const frame = JSON.parse(line) as JsonRpcRequest & JsonRpcResponse;
          // Server→client push frames carry a `method`; responses carry `ok`.
          if ((frame as JsonRpcRequest).method !== undefined) {
            const notification = frame as JsonRpcRequest;
            if (this.notifyHandler) this.notifyHandler(notification);
            else this.notifyQueue.push(notification);
            continue;
          }
          const response = frame as JsonRpcResponse;
          const callback = this.pending.get(response.id);
          if (callback) {
            this.pending.delete(response.id);
            callback(response);
          }
        }
      });
      socket.on("error", (error: Error) => {
        if (!this.connected) reject(error);
      });
      socket.on("connect", () => {
        this.connected = true;
        resolve();
      });
    });
  }

  request(request: Omit<JsonRpcRequest, "id">): Promise<JsonRpcResponse> {
    const id = randomUUID();
    const frame: JsonRpcRequest = { id, ...request };
    return new Promise((resolve, reject) => {
      if (!this.socket) {
        reject(new Error("transport not connected"));
        return;
      }
      this.pending.set(id, resolve);
      this.socket.write(encodeFrame(frame));
    });
  }

  disconnect(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.socket) {
        resolve();
        return;
      }
      const socket = this.socket;
      this.socket = null;
      this.connected = false;
      socket.end(() => resolve());
    });
  }
}
