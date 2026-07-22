import { describe, expect, it } from "vitest";
import { parseProjectId } from "@contracts/ids";
import type { SystemEvent } from "@contracts/events";
import { RecordingAuditLogger } from "./recording-audit-logger";

function ev(type: string): SystemEvent {
  return {
    eventId: type,
    sequence: 0,
    projectId: parseProjectId("p"),
    type,
    payload: {},
    occurredAt: "2024-01-01T00:00:00.000Z",
  };
}

describe("RecordingAuditLogger subscription (M6R-5)", () => {
  it("AC-1: subscribers are notified for every recorded event", async () => {
    const log = new RecordingAuditLogger();
    const seen: string[] = [];
    log.subscribe((e) => seen.push(e.type));

    await log.record(ev("agent.registered"));
    await log.record(ev("message.accepted"));

    expect(seen).toEqual(["agent.registered", "message.accepted"]);
    expect(log.recorded().map((e) => e.type)).toEqual(["agent.registered", "message.accepted"]);
  });

  it("AC-2: unsubscribe stops further notifications", async () => {
    const log = new RecordingAuditLogger();
    const seen: string[] = [];
    const unsub = log.subscribe((e) => seen.push(e.type));

    await log.record(ev("a"));
    unsub();
    await log.record(ev("b"));

    expect(seen).toEqual(["a"]);
    expect(log.recorded().map((e) => e.type)).toEqual(["a", "b"]);
  });

  it("a faulty subscriber does not break recording for others", async () => {
    const log = new RecordingAuditLogger();
    const seen: string[] = [];
    log.subscribe(() => {
      throw new Error("boom");
    });
    log.subscribe((e) => seen.push(e.type));

    await log.record(ev("ok"));

    expect(seen).toEqual(["ok"]);
    expect(log.recorded()).toHaveLength(1);
  });
});
