import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";

import type {
  UnixSocketConnection,
  UnixSocketConnectionHandler,
  UnixSocketEndpoint,
  UnixSocketEndpointClient,
  UnixSocketEndpointOptions,
} from "@contracts/ports/unix-socket-endpoint";

function ensureParent(socketPath: string): void {
  const parent = dirname(socketPath);
  if (parent && !existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
}

function unlinkIfExists(socketPath: string): void {
  if (existsSync(socketPath)) unlinkSync(socketPath);
}

function wrapSocket(socket: Socket): UnixSocketConnection {
  const id = randomUUID();
  socket.setEncoding("utf8");
  return {
    id,
    write(data) {
      try {
        socket.write(data);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPIPE") return false;
        throw error;
      }
    },
    end() {
      socket.end();
    },
    onData(handler) {
      socket.on("data", handler);
    },
    onClose(handler) {
      socket.on("close", handler);
    },
    onError(handler) {
      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EPIPE") return;
        handler(error);
      });
    },
  };
}

export class NodeUnixSocketEndpoint implements UnixSocketEndpoint {
  private server: Server | null = null;
  private isListening = false;

  constructor(private readonly options: UnixSocketEndpointOptions) {}

  get socketPath(): string {
    return this.options.socketPath;
  }

  get listening(): boolean {
    return this.isListening;
  }

  listen(onConnection: UnixSocketConnectionHandler): Promise<void> {
    if (this.isListening) {
      return Promise.reject(new Error(`unix socket already listening: ${this.socketPath}`));
    }
    if (this.options.ensureParentDir !== false) {
      ensureParent(this.socketPath);
    }
    unlinkIfExists(this.socketPath);

    return new Promise((resolve, reject) => {
      const server = createServer((socket) => onConnection(wrapSocket(socket)));
      this.server = server;
      server.on("error", (error) => {
        this.isListening = false;
        reject(error);
      });
      server.listen(this.socketPath, () => {
        this.isListening = true;
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    this.isListening = false;
    unlinkIfExists(this.socketPath);
  }
}

export class NodeUnixSocketEndpointClient implements UnixSocketEndpointClient {
  private socket: Socket | null = null;
  private isConnected = false;

  constructor(private readonly options: UnixSocketEndpointOptions) {}

  get socketPath(): string {
    return this.options.socketPath;
  }

  get connected(): boolean {
    return this.isConnected;
  }

  connect(): Promise<void> {
    if (this.isConnected) {
      return Promise.reject(new Error(`unix socket client already connected: ${this.socketPath}`));
    }
    return new Promise((resolve, reject) => {
      const socket = connect(this.socketPath);
      this.socket = socket;
      socket.setEncoding("utf8");
      socket.on("error", (error) => {
        if (!this.isConnected) reject(error);
      });
      socket.on("connect", () => {
        this.isConnected = true;
        resolve();
      });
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
      this.isConnected = false;
      socket.end(() => resolve());
    });
  }

  write(data: string | Uint8Array): boolean {
    if (!this.socket) {
      throw new Error("unix socket client is not connected");
    }
    try {
      this.socket.write(data);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPIPE") return false;
      throw error;
    }
  }

  onData(handler: (chunk: string) => void): void {
    this.socket?.on("data", handler);
  }

  onClose(handler: () => void): void {
    this.socket?.on("close", handler);
  }

  onError(handler: (error: Error) => void): void {
    this.socket?.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EPIPE") return;
      handler(error);
    });
  }
}
