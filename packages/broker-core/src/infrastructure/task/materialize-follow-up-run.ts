import type { AgentStatus } from "@contracts/agents";
import type { RunId } from "@contracts/ids";
import { parseRunId } from "@contracts/ids";
import type { RunResult } from "@contracts/runs";

export interface ShouldMintFollowUpRunInput {
  status: AgentStatus;
  persistent: boolean;
  activeRunId: RunId | null;
  existingResult: RunResult | null;
}

export function shouldMintFollowUpRun(input: ShouldMintFollowUpRunInput): boolean {
  return (
    input.status === "idle" &&
    input.persistent &&
    input.activeRunId !== null &&
    input.existingResult !== null
  );
}

export function mintFollowUpRunId(generate: (prefix: string) => string): RunId {
  return parseRunId(`run-${generate("r")}`);
}
