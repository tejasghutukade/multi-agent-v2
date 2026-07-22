import type { AgentMessage, MessageReceipt } from "@contracts/messages";
import type { BrokerTransport } from "@contracts/ports/broker-transport";
import { UnixSocketClient } from "./unix-socket-client";

export interface UnixSocketBrokerTransportOptions {
  socketPath: string;
}

export class UnixSocketBrokerTransport implements BrokerTransport {
  private client: UnixSocketClient | null = null;

  constructor(private readonly options: UnixSocketBrokerTransportOptions) {}

  async connect(): Promise<void> {
    this.client = new UnixSocketClient(this.options.socketPath);
    await this.client.connect();
  }

  async send(message: AgentMessage): Promise<MessageReceipt> {
    if (!this.client) {
      throw new Error("transport not connected");
    }
    const response = await this.client.request({ method: "send", params: message });
    if (!response.ok) {
      throw new Error(response.error?.message ?? "message send failed");
    }
    return response.result as MessageReceipt;
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.disconnect();
      this.client = null;
    }
  }
}
