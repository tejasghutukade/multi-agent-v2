import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

import {
  NodeUnixSocketEndpointClient,
} from "@broker/broker-transport-unix";
import type { AgentMessage } from "@contracts/messages";
import type { MessageId } from "@contracts/ids";
import {
  serializeSendAgentMessageRequest,
  type SendAgentMessageResponse,
  parseAgentMessageNotification,
} from "@contracts/wire/agent-message-wire";

export type WireResponse = {
  id: string;
  ok: boolean;
  identity?: unknown;
  agents?: Array<{
    id: string;
    name: string;
    role: string;
    description: string;
    live?: boolean;
  }>;
  spawned?: boolean;
  delivered?: string;
  released?: boolean;
  surfaceId?: string;
  agentId?: string;
  taskId?: string;
  runId?: string;
  command?: string;
  result?: unknown;
  task?: unknown;
  results?: unknown[];
  active?: unknown;
  error?: string;
};

export class PrototypeClient {
  private readonly client: NodeUnixSocketEndpointClient;
  private buffer = "";
  private readonly waiters = new Map<string, (response: WireResponse) => void>();
  private readonly messageHandlers = new Set<(message: AgentMessage) => void>();

  constructor(socketPath: string) {
    this.client = new NodeUnixSocketEndpointClient({ socketPath });
  }

  async connect(): Promise<void> {
    await this.client.connect();
    this.client.onData((chunk) => this.onData(chunk));
  }

  close(): void {
    void this.client.disconnect();
  }

  onAgentMessage(handler: (message: AgentMessage) => void): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  async presentIdentity(
    credentials:
      | {
          kind: "orchestrator";
          projectId: string;
          holderAgentId: string;
          holderInstanceId: string;
          fencingToken: number;
        }
      | {
          kind: "agent";
          projectId: string;
          agentId: string;
          connectionId: string;
        },
  ): Promise<WireResponse> {
    const id = `id-${randomUUID().slice(0, 8)}`;
    return this.request(id, { id, type: "present_identity", credentials });
  }

  async listAgents(): Promise<WireResponse> {
    const id = `list-${randomUUID().slice(0, 8)}`;
    return this.request(id, { id, type: "list_agents" });
  }

  async spawnAgent(persona: string, message: string): Promise<WireResponse> {
    const id = `spawn-${randomUUID().slice(0, 8)}`;
    return this.request(id, { id, type: "spawn_agent", persona, message });
  }

  async releaseAgent(agentId: string): Promise<WireResponse> {
    const id = `release-${randomUUID().slice(0, 8)}`;
    return this.request(id, { id, type: "release_agent", agentId });
  }

  async publishRunResult(input: {
    outcome: string;
    summary: string;
    artifactIds?: string[];
    warnings?: string[];
    nextActions?: string[];
    data?: Record<string, unknown>;
  }): Promise<WireResponse> {
    const id = `publish-${randomUUID().slice(0, 8)}`;
    return this.request(id, { id, type: "publish_run_result", ...input });
  }

  async getTaskStatus(query: {
    taskId?: string;
    runId?: string;
    agentId?: string;
  }): Promise<WireResponse> {
    const id = `status-${randomUUID().slice(0, 8)}`;
    return this.request(id, { id, type: "get_task_status", ...query });
  }

  async sendMessage(message: AgentMessage): Promise<SendAgentMessageResponse> {
    const id = `send-${randomUUID().slice(0, 8)}`;
    this.client.write(serializeSendAgentMessageRequest(id, message));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("send timed out")), 10_000);
      this.waiters.set(id, (response) => {
        clearTimeout(timer);
        resolve(response as SendAgentMessageResponse);
      });
    });
  }

  async acknowledge(messageId: MessageId | string): Promise<WireResponse> {
    const id = `ack-${randomUUID().slice(0, 8)}`;
    return this.request(id, { id, type: "acknowledge", messageId: String(messageId) });
  }

  private request(id: string, payload: unknown): Promise<WireResponse> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`request ${id} timed out`)), 30_000);
      this.waiters.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      this.client.write(`${JSON.stringify(payload)}\n`);
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf("\n");
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as WireResponse & { type?: string; message?: AgentMessage };
        if (parsed.type === "agent_message" || (parsed as { message?: unknown }).message) {
          try {
            const message = parseAgentMessageNotification(line);
            for (const handler of this.messageHandlers) handler(message);
            continue;
          } catch {
            // fall through to response handling
          }
        }
        if (parsed.id && this.waiters.has(parsed.id)) {
          const waiter = this.waiters.get(parsed.id)!;
          this.waiters.delete(parsed.id);
          waiter(parsed);
        }
      } catch {
        // ignore malformed lines
      }
    }
  }
}

export function socketExists(socketPath: string): boolean {
  return existsSync(socketPath);
}
