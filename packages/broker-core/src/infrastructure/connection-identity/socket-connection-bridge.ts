import type { Socket } from "node:net";

import type { ConnectionIdentityRegistry } from "@contracts/ports/connection-identity";

export class SocketConnectionBridge {
  private readonly socketToId = new Map<Socket, string>();
  private readonly idToSocket = new Map<string, Socket>();
  private nextSeq = 0;

  constructor(private readonly registry: ConnectionIdentityRegistry) {}

  enroll(socket: Socket): string {
    const existing = this.socketToId.get(socket);
    if (existing) return existing;
    const connectionId = `conn-${++this.nextSeq}`;
    this.socketToId.set(socket, connectionId);
    this.idToSocket.set(connectionId, socket);
    return connectionId;
  }

  connectionIdFor(socket: Socket): string | undefined {
    return this.socketToId.get(socket);
  }

  socketFor(connectionId: string): Socket | undefined {
    return this.idToSocket.get(connectionId);
  }

  release(socket: Socket): void {
    const connectionId = this.socketToId.get(socket);
    if (!connectionId) return;
    this.socketToId.delete(socket);
    this.idToSocket.delete(connectionId);
    this.registry.clear(connectionId);
  }
}
