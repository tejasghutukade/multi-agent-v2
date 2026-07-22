/**
 * multi-agent-v2 — Specialist connector extension entry point.
 *
 * This is the specialist-side Pi extension (spike §6.3, blueprint §9.3,
 * WB-0068). It is loaded into every spawned specialist Pi session (project
 * .pi/extensions, locked decision Q#2). It connects to the project broker,
 * claims the pre-registered agent record, keeps a heartbeat, and forwards run
 * results + lifecycle events.
 *
 * The broker stays the authority on lease/state; the connector only registers
 * (over the already-pre-registered agent record), heartbeats, and invokes
 * publishRunResult / registerArtifact / send. Agent identity
 * (projectId/agentId/personaId/socket) is supplied via environment by the
 * spawn flow (Q#7 trust is deferred but the env contract is fixed here).
 *
 * WB-0082 fixes:
 *   - ALL broker calls now go over the ONE registered connection (the broker
 *     binds the agent principal to that connection; a fresh unauthenticated
 *     connection is rejected), so agent_publish_result and
 *     agent_register_artifact actually work instead of being refused.
 *   - agent_register_artifact calls the real registerArtifact RPC and returns
 *     a durable artifactId (previously it acknowledged without persisting).
 *   - Lifecycle hooks (agent_start/agent_end/agent_settled/session_shutdown)
 *     forward structured events via the bound connection (lifecycle-forwarder).
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { UnixSocketClient } from "@broker/broker-transport-unix";
import type { JsonRpcRequest } from "@broker/broker-transport-unix";

import {
  parseAgentId,
  parseConnectionId,
  parsePersonaId,
  parseProjectId,
  type AgentId,
  type ConnectionId,
  type ProjectId,
} from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { RegisterArtifactResult } from "@contracts/ports/broker-client";

import { resolveBrokerPaths } from "../config.js";
import { deliveryDebug } from "../delivery-debug.js";
import {
  formatInboundAgentMessage,
  IdleGatedInjectQueue,
  injectText,
} from "../inject-agent-message.js";
import { readyDelayMs, sleep } from "../ready-delay.js";
import {
  bindLifecycleSession,
  registerLifecycleForwarder,
  type ConnectorSession,
} from "./lifecycle-forwarder.js";
import { appendSpecialistSystemPrompt, formatInboundFooter, inboundKindLabel } from "./specialist-system-prompt.js";

/**
 * The one registered broker connection for this specialist session. Every
 * tool/hook MUST use it: the broker derives the trusted agent principal from
 * the connection (broker-server principalForSend), so any other connection is
 * unauthenticated and rejected.
 */
let active: { client: UnixSocketClient; session: ConnectorSession; connectionId: ConnectionId } | null =
  null;

/** True after a successful agent_publish_result in this session (settle backstop). */
let publishedThisRun = false;
/** Rate-limit settle nudge to once per open run. */
let settleNudgeSent = false;
/** Idle-gated inject queue for LLM-bound inbound messages. */
let injectQueue: IdleGatedInjectQueue | null = null;
/** Guards overlapping resources_discover connect attempts. */
let connectInFlight = false;

/** Read connector identity from the environment set by the spawn flow. */
function readConnectorEnv(cwd: string): ConnectorSession | null {
  const env = process.env;
  const projectId = env.MA2_PROJECT_ID ? parseProjectId(env.MA2_PROJECT_ID) : null;
  const agentId = env.MA2_AGENT_ID ? parseAgentId(env.MA2_AGENT_ID) : null;
  const personaId = env.MA2_PERSONA_ID ? parsePersonaId(env.MA2_PERSONA_ID) : null;
  const socketPath = env.MA2_SOCKET_PATH ?? resolveBrokerPaths(cwd).socketPath;
  if (!projectId || !agentId || !personaId) return null;
  return { projectId, agentId, personaId, socketPath };
}

function toolText(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

/**
 * WB-0082: unwrap the broker's response envelope. Raw UnixSocketClient.request
 * resolves with { ok, result, error } and does NOT throw on broker rejections,
 * which previously let register/publish failures pass silently. Mirror the
 * SocketBrokerClient.call semantics: throw the broker's error message.
 */
async function callRpc<T = unknown>(
  client: UnixSocketClient,
  method: string,
  params?: unknown,
): Promise<T> {
  const response = await client.request({ method, params });
  if (!response.ok) {
    throw new Error(response.error?.message ?? `broker call failed: ${method}`);
  }
  return response.result as T;
}

export default function (pi: ExtensionAPI) {
  // Orchestrator sessions also load this package entry; only specialists have MA2_AGENT_ID.
  if (!process.env.MA2_AGENT_ID) return;

  pi.on("before_agent_start", async (event) => ({
    systemPrompt: appendSpecialistSystemPrompt(event.systemPrompt),
  }));

  // Map Pi lifecycle hooks to StructuredLifecycleEvent, then to the broker.
  injectQueue = new IdleGatedInjectQueue(pi, "[connector]");
  registerLifecycleForwarder(pi, {
    onAgentStart: () => {
      injectQueue?.markBusy();
    },
    onAgentSettled: async () => {
      await injectQueue?.markIdle();
      if (!active || publishedThisRun || settleNudgeSent) return;
      settleNudgeSent = true;
      const text = [
        "You settled without publishing a run result.",
        "If your task is finished, call agent_publish_result now with:",
        "  - outcome: completed | failed | cancelled | partial",
        "  - summary: the concise answer for the orchestrator",
        "If you were interrupted, publish with outcome failed or partial.",
      ].join("\n");
      deliveryDebug("connector", "settle-nudge inject");
      await injectText(pi, text, () => injectQueue?.isBusy ?? false);
    },
  });

  // Count how many times Pi's UI/session actually accepts a user message.
  // If this is 2 for one INJECT, the duplicate is inside Pi (prompt array / TUI),
  // not broker delivery.
  let userMessageStartCount = 0;
  pi.on("message_start", async (event) => {
    if (event.message.role !== "user") return;
    userMessageStartCount += 1;
    const text =
      typeof event.message.content === "string"
        ? event.message.content
        : Array.isArray(event.message.content)
          ? event.message.content
              .filter((p) => p.type === "text")
              .map((p) => (p.type === "text" ? p.text : ""))
              .join("\n")
          : "";
    const headerMatch = text.match(/\(message (msg-[a-z0-9]+)\)/i);
    const headerHits = headerMatch
      ? (text.match(new RegExp(`\\(message ${headerMatch[1]}\\)`, "gi")) ?? []).length
      : 0;
    deliveryDebug(
      "connector",
      "pi message_start user",
      `#${userMessageStartCount}`,
      `chars=${text.length}`,
      `brokerMsgId=${headerMatch?.[1] ?? "none"}`,
      `headerHitsInText=${headerHits}`,
      `preview=${JSON.stringify(text.slice(0, 80))}`,
    );
  });

  // Connect after Pi is ready (resources_discover + settle delay), then register.
  pi.on("resources_discover", async (event, ctx) => {
    deliveryDebug(
      "connector",
      "resources_discover",
      `active=${Boolean(active)}`,
      `connectInFlight=${connectInFlight}`,
      `agent=${process.env.MA2_AGENT_ID ?? "?"}`,
    );
    if (active) {
      deliveryDebug("connector", "SKIP resources_discover (already active)");
      return;
    }
    if (connectInFlight) {
      deliveryDebug("connector", "SKIP resources_discover (connect already in flight)");
      return;
    }
    const session = readConnectorEnv(event.cwd);
    if (!session) return;

    connectInFlight = true;
    try {
      const delayMs = readyDelayMs();
      if (delayMs > 0) await sleep(delayMs);

      const client = new UnixSocketClient(session.socketPath);
      let connected = false;
      for (let attempt = 0; attempt < 40 && !connected; attempt++) {
        try {
          await client.connect();
          connected = true;
        } catch {
          await sleep(100);
        }
      }
      if (!connected) throw new Error("connector: failed to connect to broker");

      const connectionId: ConnectionId = parseConnectionId(`conn-${randomUUID().slice(0, 8)}`);
      deliveryDebug(
        "connector",
        "register start",
        `agent=${session.agentId}`,
        `connectionId=${connectionId}`,
      );
      await callRpc(client, "register", {
        projectId: session.projectId,
        agentId: session.agentId,
        persona: session.personaId,
        role: "specialist",
        status: "ready",
        connectionId,
      });
      deliveryDebug("connector", "register ok", `connectionId=${connectionId}`);

      active = { client, session, connectionId };
      bindLifecycleSession({ client, session, connectionId });

      if (ctx.hasUI) {
        ctx.ui.notify(`multi-agent-v2 connector: registered ${session.agentId}`, "info");
      }

      const heartbeat = () =>
        callRpc(client, "heartbeat", { agentId: session.agentId, connectionId }).catch((err) =>
          console.error("[connector] heartbeat failed:", String(err)),
        );
      const interval = setInterval(() => void heartbeat(), 1000);
      interval.unref();

      // Defer message handling until after Pi finishes session init.
      // resources_discover is awaited inside rebindCurrentSession(); right after it
      // returns, interactive mode calls renderInitialMessages(). If we inject the
      // initial task during discover, message_start paints it once and then
      // renderInitialMessages paints the same session entry again — TUI double.
      // Later send_task is fine because that boot path only runs once.
      // Replay notifications sit on UnixSocketClient.notifyQueue until we attach.
      setTimeout(() => {
        if (active?.client !== client) {
          deliveryDebug("connector", "SKIP deferred onNotification (stale client)");
          return;
        }
        deliveryDebug("connector", "deferred onNotification attach (after session init)");
        client.onNotification((req: JsonRpcRequest) => {
          if (req.method === "message") {
            const message = (req.params as { message: AgentMessage }).message;
            deliveryDebug(
              "connector",
              "NOTIFY message",
              `messageId=${message.messageId}`,
              `type=${message.type}`,
              `connectionId=${connectionId}`,
              `notifyId=${req.id}`,
            );
            void handleInbound(pi, client, session, connectionId, message).catch((err) =>
              console.error("[connector] handleInbound failed:", String(err)),
            );
          }
        });
      }, 0);
    } catch (error) {
      deliveryDebug("connector", "connect/register failed", String(error));
      if (ctx.hasUI) {
        ctx.ui.notify(`multi-agent-v2 connector: ${String(error)}`, "error");
      }
    } finally {
      connectInFlight = false;
    }
  });

  // agent_publish_result forwards the structured run result to the broker
  // (publishRunResult). The broker resolves the trusted run/task from the
  // authenticated agent principal (M6R-4).
  pi.registerTool({
    name: "agent_publish_result",
    label: "Publish Run Result",
    description:
      "Publish this specialist's run result to the broker. " +
      "outcome must be exactly one of: completed, failed, cancelled, partial " +
      "(not success/ok/done). Put the answer the orchestrator needs in summary. " +
      "Do not invent runId — omit it and the broker binds the trusted run.",
    promptGuidelines: [
      "Use agent_publish_result when the assigned task is finished (or interrupted with failed/partial).",
      "outcome must be completed, failed, cancelled, or partial — never success/ok/done.",
      'Optional data object for structured stage signals. Examples: {"kind":"stage-manifest","keyPaths":["src/foo.ts"]}, {"kind":"rework-requested","targetStage":"scout","feedback":"need more paths"}, {"kind":"needs-prior-stage","targetPersona":"worker","feedback":"upstream incomplete"}.',
    ],
    parameters: {
      type: "object",
      properties: {
        runId: {
          type: "string",
          description:
            "Optional. Prefer omitting — the broker binds the trusted run from this connection.",
        },
        outcome: {
          type: "string",
          enum: ["completed", "failed", "cancelled", "partial"],
          description: "Must be completed | failed | cancelled | partial.",
        },
        summary: {
          type: "string",
          description: "Concise result for the orchestrator (the answer or findings).",
        },
        artifactIds: {
          type: "array",
          items: { type: "string" },
          description: "Artifact ids produced by the run (from agent_register_artifact).",
        },
        data: {
          type: "object",
          description:
            'Optional structured payload. Documented kinds: stage-manifest (completed stage metadata), rework-requested (no-board orch send-back: targetStage + feedback), needs-prior-stage (board send-back: targetPersona + feedback).',
        },
      },
      required: ["outcome", "summary"],
    } as const,
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      if (!active) {
        return toolText("agent_publish_result: no registered broker connection (not a spawned specialist session).");
      }
      const artifactIds = Array.isArray(params.artifactIds)
        ? (params.artifactIds as string[])
        : [];
      const data =
        params.data !== undefined &&
        typeof params.data === "object" &&
        params.data !== null &&
        !Array.isArray(params.data)
          ? (params.data as Record<string, unknown>)
          : undefined;
      const runId = typeof params.runId === "string" && params.runId ? params.runId : "active";
      try {
        await callRpc(active.client, "publishRunResult", {
          outcome: params.outcome,
          summary: params.summary,
          artifactIds,
          warnings: [],
          nextActions: [],
          ...(data !== undefined ? { data } : {}),
        });
        publishedThisRun = true;
      } catch (error) {
        return toolText(`agent_publish_result failed: ${String(error)}`, {
          runId,
          outcome: params.outcome,
        });
      }
      return toolText(
        `published run result for ${runId}: ${params.outcome}` +
          (artifactIds.length > 0 ? ` (${artifactIds.length} artifact(s))` : ""),
        { runId, outcome: params.outcome, artifactIds, ...(data !== undefined ? { data } : {}) },
      );
    },
  });

  // agent_register_artifact registers a durable artifact in the broker's
  // artifact store (registerArtifact RPC, WB-0082). The broker binds it to
  // this agent's active task/run and records path/size/sha256 when `ref` is
  // an existing file. The returned artifactId can be passed to
  // agent_publish_result.artifactIds.
  pi.registerTool({
    name: "agent_register_artifact",
    label: "Register Artifact",
    description: "Forward a durable artifact to the broker artifact store.",
    parameters: {
      type: "object",
      properties: {
        runId: { type: "string", description: "Owning run id." },
        name: { type: "string", description: "Artifact name." },
        ref: { type: "string", description: "Artifact reference (path or uri)." },
        type: {
          type: "string",
          description: "Artifact type: plan|review|patch|report|log|other (default other).",
        },
      },
      required: ["runId", "name", "ref"],
    } as const,
    async execute(_toolCallId, params) {
      if (!active) {
        return toolText("agent_register_artifact: no registered broker connection (not a spawned specialist session).");
      }
      try {
        const result = await callRpc<RegisterArtifactResult>(active.client, "registerArtifact", {
          name: params.name,
          ref: params.ref,
          ...(typeof params.type === "string" ? { type: params.type } : {}),
        });
        return toolText(
          `artifact '${params.name}' registered: ${result.artifactId}` +
            (result.recorded ? " (content recorded)" : " (record created; ref not on disk)"),
          {
            runId: params.runId,
            artifactId: result.artifactId,
            name: params.name,
            ref: params.ref,
            recorded: result.recorded,
          },
        );
      } catch (error) {
        return toolText(`agent_register_artifact failed: ${String(error)}`, {
          runId: params.runId,
          name: params.name,
          ref: params.ref,
        });
      }
    },
  });
}

/**
 * Handle an inbound broker message (WB-0083: the real work loop).
 *
 *   - LLM-bound task/question/instruction: idle-gate inject, then ack;
 *   - metadata tool=agent_publish_result: direct publish (scripted flows);
 *   - release instruction: heartbeat settled + exit (graceful release path).
 */
async function handleInbound(
  pi: ExtensionAPI,
  client: UnixSocketClient,
  session: { projectId: ProjectId; agentId: AgentId },
  connectionId: ConnectionId,
  message: AgentMessage,
): Promise<void> {
  const isRelease =
    message.type === "instruction" && message.body.metadata?.["release"] === true;
  const tool = message.body.metadata?.["tool"];

  if (tool === "agent_publish_result") {
    const payload = message.body.metadata?.["payload"] as Record<string, unknown> | undefined;
    try {
      await callRpc(client, "publishRunResult", {
        outcome: (payload?.outcome as string) ?? "completed",
        summary: (payload?.summary as string) ?? "",
        artifactIds: (payload?.artifactIds as string[]) ?? [],
        warnings: (payload?.warnings as string[]) ?? [],
        nextActions: (payload?.nextActions as string[]) ?? [],
        ...(payload?.data !== undefined ? { data: payload.data } : {}),
      });
      publishedThisRun = true;
      await callRpc(client, "acknowledge", { messageId: message.messageId }).catch((err) =>
        console.error(
          `[connector] acknowledge failed (message ${message.messageId}):`,
          String(err),
        ),
      );
    } catch (err) {
      console.error("[connector] publishRunResult failed:", String(err));
    }
    return;
  }

  if (isRelease) {
    await callRpc(client, "acknowledge", { messageId: message.messageId }).catch((err) =>
      console.error(
        `[connector] acknowledge failed (message ${message.messageId}):`,
        String(err),
      ),
    );
    await callRpc(client, "heartbeat", {
      agentId: session.agentId,
      connectionId,
      status: "settled",
    });
    process.exit(0);
  }

  if (tool) return; // other metadata-driven messages are not LLM work

  deliveryDebug(
    "connector",
    "handleInbound enqueue",
    `messageId=${message.messageId}`,
    `type=${message.type}`,
    `connectionId=${connectionId}`,
  );

  const queue = injectQueue ?? new IdleGatedInjectQueue(pi, "[connector]");
  injectQueue = queue;
  const text = formatInboundAgentMessage(message, {
    kindLabel: inboundKindLabel(message.type),
    footer: formatInboundFooter(message.type),
  });
  const headerHits = (
    text.match(new RegExp(`\\(message ${String(message.messageId)}\\)`, "gi")) ?? []
  ).length;
  deliveryDebug(
    "connector",
    "formatted inject text",
    `messageId=${message.messageId}`,
    `chars=${text.length}`,
    `headerHitsInText=${headerHits}`,
  );
  const isTaskOrInstruction = message.type === "task" || message.type === "instruction";

  queue.enqueue({
    messageId: String(message.messageId),
    text,
    onSuccess: async () => {
      if (isTaskOrInstruction) {
        publishedThisRun = false;
        settleNudgeSent = false;
      }
      await callRpc(client, "acknowledge", { messageId: message.messageId }).catch((err) =>
        console.error(
          `[connector] acknowledge failed (message ${message.messageId}):`,
          String(err),
        ),
      );
    },
  });
}
