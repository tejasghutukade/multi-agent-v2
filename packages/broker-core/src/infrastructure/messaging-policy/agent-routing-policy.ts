import { readFileSync } from "node:fs";

import type { AgentId } from "@contracts/ids";

export type AgentRoutingPolicyResult =
  | { allowed: true }
  | { allowed: false; reason: string; detail: string };

export type AgentRoutingPolicyCheck = (from: AgentId, to: AgentId) => AgentRoutingPolicyResult;

type AgentRoutingPolicyFile = {
  allowedPairs: [string, string][];
};

function pairKey(from: AgentId, to: AgentId): string {
  return `${String(from)}->${String(to)}`;
}

export function checkAgentRoutingPolicy(
  from: AgentId,
  to: AgentId,
  allowedPairs: Iterable<[string, string]>,
): AgentRoutingPolicyResult {
  const allowed = new Set(
    [...allowedPairs].map(([sender, recipient]) => `${sender}->${recipient}`),
  );
  if (allowed.has(pairKey(from, to))) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: "PAIR_NOT_ALLOWED",
    detail: `${String(from)} is not permitted to message ${String(to)}`,
  };
}

export function createAgentRoutingPolicy(
  allowedPairs: [string, string][],
): AgentRoutingPolicyCheck {
  const allowed = new Set(allowedPairs.map(([from, to]) => `${from}->${to}`));
  return (from, to) => {
    if (allowed.has(pairKey(from, to))) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: "PAIR_NOT_ALLOWED",
      detail: `${String(from)} is not permitted to message ${String(to)}`,
    };
  };
}

export function loadAgentRoutingPolicy(path: string): AgentRoutingPolicyCheck {
  const config = JSON.parse(readFileSync(path, "utf8")) as AgentRoutingPolicyFile;
  return createAgentRoutingPolicy(config.allowedPairs);
}

export function parseAgentRoutingPolicyConfig(
  config: AgentRoutingPolicyFile,
): AgentRoutingPolicyCheck {
  return createAgentRoutingPolicy(config.allowedPairs);
}
