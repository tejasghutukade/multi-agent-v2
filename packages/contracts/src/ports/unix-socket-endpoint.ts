/**
 * Transport-layer contract for a project-local Unix domain socket endpoint.
 *
 * This port covers ONLY socket lifecycle (bind, listen, connect, unlink) — not
 * JSON-RPC framing, broker RPC dispatch, or broker domain logic. Higher layers
 * (UnixSocketServer, BrokerServer) compose on top of this.
 */

export interface UnixSocketEndpointOptions {
  /** Absolute path where the socket file will be created. */
  socketPath: string;
  /** When true, create parent directories before binding (default true). */
  ensureParentDir?: boolean;
}

export interface UnixSocketConnection {
  readonly id: string;
  write(data: string | Uint8Array): boolean;
  end(): void;
  onData(handler: (chunk: string) => void): void;
  onClose(handler: () => void): void;
  onError(handler: (error: Error) => void): void;
}

export type UnixSocketConnectionHandler = (connection: UnixSocketConnection) => void;

/**
 * Server-side Unix socket endpoint: creates the socket file and accepts connections.
 */
export interface UnixSocketEndpoint {
  readonly socketPath: string;
  readonly listening: boolean;
  listen(onConnection: UnixSocketConnectionHandler): Promise<void>;
  close(): Promise<void>;
}

/**
 * Client-side Unix socket endpoint: attaches to an existing socket file.
 */
export interface UnixSocketEndpointClient {
  readonly socketPath: string;
  readonly connected: boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  write(data: string | Uint8Array): boolean;
  onData(handler: (chunk: string) => void): void;
  onClose(handler: () => void): void;
  onError(handler: (error: Error) => void): void;
}
