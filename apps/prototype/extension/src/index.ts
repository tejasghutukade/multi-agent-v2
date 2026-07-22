import { randomUUID } from "node:crypto";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { parseAgentId, parseMessageId, parseProjectId } from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import { draftAgentMessage } from "@contracts/wire/agent-message-wire";

import { getPrototypeClient, registerDaemon } from "./daemon.js";

const PROJECT_ID = parseProjectId("prototype");
const ORCHESTRATOR_ID = parseAgentId("orchestrator");

function textResult(text: string, details: Record<string, unknown> = {}) {
  return {
    content: [{ type: "text" as const, text }],
    details,
  };
}

function registerTools(pi: ExtensionAPI): void {
  // Names are proto_* so they do not conflict with production multi-agent-v2 tools
  // (list_agents, spawn_specialist, send_task, …) when both extensions are installed.
  pi.registerTool({
    name: "proto_list_agents",
    label: "Prototype List Agents",
    description:
      "List ma2-prototype personas (reviewer, scout, worker) and whether each is currently socket-connected (live). Use ids with proto_spawn_agent.",
    parameters: Type.Object({}),
    async execute() {
      const response = await getPrototypeClient().listAgents();
      if (!response.ok) {
        throw new Error(response.error ?? "proto_list_agents failed");
      }
      const agents = response.agents ?? [];
      const lines =
        agents.length === 0
          ? ["(none)"]
          : agents.map((a) => {
              const status = a.live ? "live" : "offline";
              return `- ${a.id}  ${status}  name=${a.name}  role=${a.role}  ${a.description}`;
            });
      return textResult(`available personas (${agents.length}):\n${lines.join("\n")}`, { agents });
    },
  });

  pi.registerTool({
    name: "proto_spawn_agent",
    label: "Prototype Spawn Agent",
    description:
      "Spawn a persona via ma2-prototype (cmux pane + Pi) if not already connected, and deliver a task message. If the persona is already live, only the message is delivered. Use proto_list_agents for valid persona ids.",
    parameters: Type.Object({
      persona: Type.String({
        description: "Persona id from proto_list_agents (e.g. reviewer, scout, worker).",
      }),
      message: Type.String({ description: "Task or message to deliver to the agent." }),
    }),
    async execute(_toolCallId, params) {
      const response = await getPrototypeClient().spawnAgent(params.persona, params.message);
      if (!response.ok) {
        throw new Error(response.error ?? "proto_spawn_agent failed");
      }
      const summary = response.spawned
        ? `spawned ${params.persona} (surface=${response.surfaceId ?? "?"}; task=${response.taskId ?? "?"}); message ${response.delivered}`
        : `${params.persona} already connected (task=${response.taskId ?? "?"}); message ${response.delivered}`;
      return textResult(summary, {
        spawned: response.spawned,
        delivered: response.delivered,
        agentId: response.agentId,
        surfaceId: response.surfaceId,
        taskId: response.taskId,
        runId: response.runId,
        command: response.command,
      });
    },
  });

  pi.registerTool({
    name: "proto_get_task_status",
    label: "Prototype Get Task Status",
    description:
      "Read ma2-prototype task/run result state by taskId, runId, or agentId. Done signal is a published RunResult (task record status may still be assigned).",
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: "Task id from proto_spawn_agent." })),
      runId: Type.Optional(Type.String({ description: "Run id from proto_spawn_agent." })),
      agentId: Type.Optional(
        Type.String({ description: "Agent id (persona id) to look up active task/run." }),
      ),
    }),
    async execute(_toolCallId, params) {
      if (!params.taskId && !params.runId && !params.agentId) {
        throw new Error("proto_get_task_status requires taskId, runId, or agentId");
      }
      const response = await getPrototypeClient().getTaskStatus({
        ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
        ...(params.runId !== undefined ? { runId: params.runId } : {}),
        ...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
      });
      if (!response.ok) {
        throw new Error(response.error ?? "proto_get_task_status failed");
      }
      const result = response.result as { outcome?: string; summary?: string } | null | undefined;
      const summary = result
        ? `result ${result.outcome}: ${result.summary}`
        : "no run result published yet";
      return textResult(summary, {
        task: response.task,
        result: response.result,
        results: response.results,
        active: response.active,
      });
    },
  });

  pi.registerTool({
    name: "proto_send_message",
    label: "Prototype Send Message",
    description:
      "Send a follow-up via ma2-prototype to an already-spawned agent (persona id). Delivers live if connected, otherwise saves to the mailbox. Use proto_spawn_agent when first creating the agent.",
    parameters: Type.Object({
      to: Type.String({ description: "Recipient agent id (stable persona id, e.g. reviewer)." }),
      message: Type.String({ description: "Message text." }),
    }),
    async execute(_toolCallId, params) {
      const message: AgentMessage = draftAgentMessage({
        projectId: PROJECT_ID,
        from: ORCHESTRATOR_ID,
        to: parseAgentId(params.to),
        text: params.message,
        messageId: parseMessageId(`msg-${randomUUID().slice(0, 8)}`),
        idempotencyKey: `idem-${randomUUID().slice(0, 8)}`,
      });
      const response = await getPrototypeClient().sendMessage(message);
      if (!response.ok) {
        throw new Error(response.error ?? "proto_send_message failed");
      }
      return textResult(`message ${response.delivery} to ${params.to}`, {
        delivery: response.delivery,
        to: params.to,
      });
    },
  });

  pi.registerTool({
    name: "proto_release_agent",
    label: "Prototype Release Agent",
    description:
      "Release a spawned ma2-prototype agent: soft-interrupt then close its cmux pane, and clear live presence. Idempotent if already released. Not full broker graceful settle.",
    parameters: Type.Object({
      agentId: Type.String({
        description: "Agent id to release (stable persona id, e.g. reviewer).",
      }),
    }),
    async execute(_toolCallId, params) {
      const response = await getPrototypeClient().releaseAgent(params.agentId);
      if (!response.ok) {
        throw new Error(response.error ?? "proto_release_agent failed");
      }
      const summary = response.released
        ? `released ${params.agentId} (surface=${response.surfaceId ?? "?"})`
        : `${params.agentId} had no tracked surface (already released or never spawned)`;
      return textResult(summary, {
        released: response.released,
        agentId: response.agentId,
        surfaceId: response.surfaceId,
      });
    },
  });
}

export default function (pi: ExtensionAPI): void {
  // Project settings load both package entries into every Pi session. Spawned
  // specialists only need the connector entry — skip orchestrator surface here.
  if (process.env.MA2_AGENT_ID) return;
  registerTools(pi);
  registerDaemon(pi);
}
