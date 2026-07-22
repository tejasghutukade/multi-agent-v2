import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@contracts/messages";

export type InjectRole = "orchestrator" | "specialist";

/**
 * Inject a broker-delivered AgentMessage into the local Pi session as a follow-up.
 * Prefix differs so the model can tell task vs reply direction.
 */
export function injectAgentMessage(
  pi: ExtensionAPI,
  message: AgentMessage,
  role: InjectRole,
): void {
  const text = message.body?.text ?? JSON.stringify(message.body);
  const prefix =
    role === "orchestrator"
      ? `[Reply from ${String(message.from)} via prototype broker (message ${String(message.messageId)})]`
      : `[Task from ${String(message.from)} via prototype broker (message ${String(message.messageId)})]`;
  pi.sendUserMessage(`${prefix}\n${text}`, { deliverAs: "followUp" });
}
