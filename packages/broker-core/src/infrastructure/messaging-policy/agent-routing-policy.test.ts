import { describe, expect, it } from "vitest";

import { parseAgentId } from "@contracts/ids";

import {
  checkAgentRoutingPolicy,
  createAgentRoutingPolicy,
} from "./agent-routing-policy.js";

const ORCH = parseAgentId("demo:orchestrator");
const REVIEWER = parseAgentId("demo:reviewer:1");
const CODER = parseAgentId("demo:coder:1");

const PAIRS: [string, string][] = [
  [String(ORCH), String(REVIEWER)],
  [String(ORCH), String(CODER)],
  [String(REVIEWER), String(CODER)],
];

describe("checkAgentRoutingPolicy", () => {
  it("allows configured from/to pairs", () => {
    expect(checkAgentRoutingPolicy(ORCH, REVIEWER, PAIRS)).toEqual({ allowed: true });
    expect(checkAgentRoutingPolicy(REVIEWER, CODER, PAIRS)).toEqual({ allowed: true });
  });

  it("blocks pairs not in the policy with a reason and detail", () => {
    expect(checkAgentRoutingPolicy(CODER, REVIEWER, PAIRS)).toEqual({
      allowed: false,
      reason: "PAIR_NOT_ALLOWED",
      detail: "demo:coder:1 is not permitted to message demo:reviewer:1",
    });
  });
});

describe("createAgentRoutingPolicy", () => {
  const canDeliver = createAgentRoutingPolicy(PAIRS);

  it("returns a reusable from/to checker", () => {
    expect(canDeliver(ORCH, REVIEWER)).toEqual({ allowed: true });
    expect(canDeliver(CODER, REVIEWER).allowed).toBe(false);
  });
});
