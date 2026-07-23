/**
 * Durable specialist guidance appended via connector before_agent_start.
 */

export const SPECIALIST_SYSTEM_APPEND = `
[multi-agent-v2 specialist]
You are a broker-connected specialist.
- When you receive a Task: do the work, then call agent_publish_result with outcome exactly one of completed|failed|cancelled|partial and summary (the answer for the orchestrator). Do not invent runId — the broker binds the trusted run.
- Optional data on publish for structured stage signals: stage-manifest (completed), rework-requested (no-board orch send-back), needs-prior-stage (board send-back).
- When you receive an Instruction / steer / follow-up: continue the work; publish only when the assigned work is finished, or use failed/partial if interrupted.
- When you receive a Question: answer it in your turn; publish a run result only if it also completes your assigned task.
- If you settle without publishing, you will be nudged to publish.
`.trim();

export function appendSpecialistSystemPrompt(current: string): string {
  if (current.includes("[multi-agent-v2 specialist]")) return current;
  return `${current}\n\n${SPECIALIST_SYSTEM_APPEND}`;
}

export function formatInboundFooter(messageType: AgentMessageTypeLike): string {
  if (messageType === "question") {
    return [
      "This is a Question. Answer it in your turn.",
      "Call agent_publish_result only if answering also completes your assigned task",
      "(outcome: completed|failed|cancelled|partial; summary = the answer).",
      "Do not invent runId.",
    ].join("\n");
  }
  if (messageType === "instruction") {
    return [
      "This is an Instruction / follow-up. Continue the work.",
      "Call agent_publish_result only when the assigned work is finished,",
      "or with outcome failed|partial if interrupted.",
      "Do not invent runId.",
    ].join("\n");
  }
  return [
    "When you have finished this work, call agent_publish_result with:",
    "  - outcome: exactly one of completed | failed | cancelled | partial (not success/ok/done)",
    "  - summary: the concise answer or findings for the orchestrator",
    "  - optional data: structured stage signal, e.g.",
    '      {"kind":"stage-manifest","keyPaths":["src/foo.ts"]}',
    '      {"kind":"rework-requested","targetStage":"scout","feedback":"need more paths"}',
    '      {"kind":"needs-prior-stage","targetPersona":"worker","feedback":"upstream incomplete"}',
    "runId is optional (broker binds the trusted run from this connection).",
    "If you produced files, register each with agent_register_artifact first and pass those ids in artifactIds.",
  ].join("\n");
}

export function inboundKindLabel(messageType: AgentMessageTypeLike): string {
  if (messageType === "question") return "Question";
  if (messageType === "instruction") return "Instruction";
  return "Task";
}

type AgentMessageTypeLike = string;
