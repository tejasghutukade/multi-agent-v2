/**
 * Specialist connector for the ma2-prototype: present identity, receive
 * pushed mailbox/live messages, and send replies via send_agent_message.
 * No registration state machine.
 *
 * Connects on resources_discover (after session_start), then waits a short
 * settle delay so Pi can accept follow-ups before mailbox flush.
 */

import { randomUUID } from "node:crypto";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { parseAgentId, parseMessageId, parseProjectId } from "@contracts/ids";
import { draftAgentMessage } from "@contracts/wire/agent-message-wire";

import { PrototypeClient } from "./client.js";
import { injectAgentMessage } from "./inject-agent-message.js";
import { readyDelayMs, sleep } from "./ready-delay.js";

function readEnv(cwd: string): {
  projectId: string;
  agentId: string;
  personaId: string;
  socketPath: string;
} | null {
  const projectId = process.env.MA2_PROJECT_ID;
  const agentId = process.env.MA2_AGENT_ID;
  const personaId = process.env.MA2_PERSONA_ID;
  const socketPath =
    process.env.MA2_SOCKET_PATH || `${cwd}/.pi/multi-agent-v2/prototype.sock`;
  if (!projectId || !agentId || !personaId) return null;
  return { projectId, agentId, personaId, socketPath };
}

function textResult(text: string, details: Record<string, unknown> = {}) {
  return {
    content: [{ type: "text" as const, text }],
    details,
  };
}

export default function (pi: ExtensionAPI): void {
  // Orchestrator sessions also load this package entry; only specialists have MA2_AGENT_ID.
  if (!process.env.MA2_AGENT_ID) return;

  let client: PrototypeClient | null = null;
  let agentEnv: { projectId: string; agentId: string } | null = null;

  pi.registerTool({
    name: "proto_send_message",
    label: "Prototype Send Message",
    description:
      "Send a message via ma2-prototype to another agent (typically orchestrator). Delivers live if connected, otherwise saves to the mailbox. Sender identity is taken from this specialist connection.",
    parameters: Type.Object({
      to: Type.String({
        description: "Recipient agent id (e.g. orchestrator, or another persona id).",
      }),
      message: Type.String({ description: "Message text." }),
    }),
    async execute(_toolCallId, params) {
      if (!client || !agentEnv) {
        throw new Error(
          "proto_send_message: specialist is not connected to the prototype broker yet",
        );
      }
      const draft = draftAgentMessage({
        projectId: parseProjectId(agentEnv.projectId),
        from: parseAgentId(agentEnv.agentId),
        to: parseAgentId(params.to),
        text: params.message,
        messageId: parseMessageId(`msg-${randomUUID().slice(0, 8)}`),
        idempotencyKey: `idem-${randomUUID().slice(0, 8)}`,
      });
      const response = await client.sendMessage(draft);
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
    name: "proto_publish_result",
    label: "Prototype Publish Result",
    description:
      "Publish the structured run result for this specialist's active task. Outcome must be completed, failed, cancelled, or partial. Server binds task/run from the spawn; do not invent ids.",
    parameters: Type.Object({
      outcome: Type.String({
        description: "Run outcome: completed | failed | cancelled | partial.",
      }),
      summary: Type.String({ description: "Human-readable summary of what was produced." }),
    }),
    async execute(_toolCallId, params) {
      if (!client || !agentEnv) {
        throw new Error(
          "proto_publish_result: specialist is not connected to the prototype broker yet",
        );
      }
      const response = await client.publishRunResult({
        outcome: params.outcome,
        summary: params.summary,
      });
      if (!response.ok) {
        throw new Error(response.error ?? "proto_publish_result failed");
      }
      const result = response.result as { outcome?: string; summary?: string } | undefined;
      return textResult(
        `published ${result?.outcome ?? params.outcome}: ${result?.summary ?? params.summary}`,
        {
          result: response.result,
          taskId: response.taskId,
          runId: response.runId,
        },
      );
    },
  });

  pi.on("resources_discover", async (event, ctx) => {
    const env = readEnv(event.cwd);
    if (!env) {
      return;
    }

    try {
      const delayMs = readyDelayMs();
      if (delayMs > 0) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            `ma2-prototype connector: waiting ${delayMs}ms after resources_discover before broker connect`,
            "info",
          );
        }
        await sleep(delayMs);
      }

      client = new PrototypeClient(env.socketPath);
      let connected = false;
      for (let attempt = 0; attempt < 40 && !connected; attempt++) {
        try {
          await client.connect();
          connected = true;
        } catch {
          await sleep(100);
        }
      }
      if (!connected) {
        throw new Error(`could not connect to ${env.socketPath}`);
      }

      agentEnv = { projectId: env.projectId, agentId: env.agentId };

      const hasUI = ctx.hasUI;
      const deliveryClient = client;
      deliveryClient.onAgentMessage((message) => {
        void (async () => {
          await deliveryClient.acknowledge(message.messageId).catch(() => undefined);
          if (hasUI) {
            ctx.ui.notify(
              `message from ${String(message.from)}: ${message.body?.text ?? ""}`,
              "info",
            );
          }
          injectAgentMessage(pi, message, "specialist");
        })();
      });

      const identity = await client.presentIdentity({
        kind: "agent",
        projectId: env.projectId,
        agentId: env.agentId,
        connectionId: `conn-${randomUUID().slice(0, 8)}`,
      });
      if (!identity.ok) {
        throw new Error(identity.error ?? "present_identity failed");
      }

      if (ctx.hasUI) {
        ctx.ui.notify(`ma2-prototype connector: identity ${env.agentId}`, "info");
      }
    } catch (error) {
      if (ctx.hasUI) {
        ctx.ui.notify(`ma2-prototype connector: ${String(error)}`, "error");
      }
      throw error;
    }
  });

  pi.on("session_shutdown", async () => {
    client?.close();
    client = null;
    agentEnv = null;
  });
}
