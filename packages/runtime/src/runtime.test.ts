import { describe, expect, it } from "vitest";

import { parseSessionId, parseAgentId, parsePersonaId, parseProjectId, type SessionId } from "@contracts/ids";
import type { RuntimeDelivery, ResolvedLaunchConfig } from "@contracts/ports/pi-runtime-adapter";
import { PiRuntimeAdapter } from "./pi-runtime-adapter";

class FakePiCli {
  launches: ResolvedLaunchConfig[] = [];
  deliveries: RuntimeDelivery[] = [];
  shutdowns: SessionId[] = [];
  aborts: SessionId[] = [];
  async launch(input: ResolvedLaunchConfig): Promise<{ sessionId: SessionId }> {
    this.launches.push(input);
    return { sessionId: parseSessionId(`sess-${input.agentId}`) };
  }
  async deliver(input: RuntimeDelivery): Promise<void> {
    this.deliveries.push(input);
  }
  async shutdown(sessionId: SessionId): Promise<void> {
    this.shutdowns.push(sessionId);
  }
  async abort(sessionId: SessionId): Promise<void> {
    this.aborts.push(sessionId);
  }
}

describe("PiRuntimeAdapter", () => {
  it("launches a session and emits an event", async () => {
    const cli = new FakePiCli();
    const adapter = new PiRuntimeAdapter(cli);
    const events: string[] = [];
    adapter.subscribe((event) => events.push(event.type));
    const handle = await adapter.launch({
      agentId: parseAgentId("p:reviewer:1"),
      personaId: parsePersonaId("reviewer"),
      projectId: parseProjectId("p"),
    });
    expect(handle.sessionId).toBe(parseSessionId("sess-p:reviewer:1"));
    expect(cli.launches).toHaveLength(1);
    expect(events).toContain("sessionStarted");
  });

  it("delivers a message and emits an event", async () => {
    const cli = new FakePiCli();
    const adapter = new PiRuntimeAdapter(cli);
    const events: string[] = [];
    adapter.subscribe((event) => events.push(event.type));
    await adapter.deliver({
      sessionId: parseSessionId("sess-1"),
      messageId: "m1",
      text: "hello",
      requestedMode: "nextTurn",
    });
    expect(cli.deliveries).toHaveLength(1);
    expect(events).toContain("messageDelivered");
  });

  it("shuts down a session and stops emitting after unsubscribe", async () => {
    const cli = new FakePiCli();
    const adapter = new PiRuntimeAdapter(cli);
    const events: string[] = [];
    const unsubscribe = adapter.subscribe((event) => events.push(event.type));
    unsubscribe();
    await adapter.shutdown(parseSessionId("sess-1"));
    expect(cli.shutdowns).toHaveLength(1);
    expect(events).toHaveLength(0);
  });

  it("defaults to the safe cli", async () => {
    const adapter = new PiRuntimeAdapter();
    const handle = await adapter.launch({
      agentId: parseAgentId("p:reviewer:1"),
      personaId: parsePersonaId("reviewer"),
      projectId: parseProjectId("p"),
    });
    expect(handle.sessionId).toBeDefined();
  });
});
