/**
 * Orchestrator control-surface registration (spike §6.2, WB-0066).
 *
 * Real wiring: each tool forwards to the broker over the shared Unix-socket
 * client (SocketBrokerClient) created by the daemon supervisor (WB-0064). The
 * broker stays the authority on lease/fencing/state — these tools only invoke
 * RPCs and surface the results. Tool names match spike §6.2.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
  orchestratorAgentId,
  parseAgentId,
  parseMessageId,
  parsePersonaId,
  parseProjectId,
  parseRunId,
  parseTaskId,
  parseWorkspaceId,
} from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { WorkspaceMode } from "@contracts/ports/workspace-manager";

import { getBrokerClient, getProjectId } from "./daemon.js";
import { ensureOrchestratorAuth, resetOrchestratorAuth } from "./lease.js";
import { filterListedAgents } from "./list-agents-filter.js";

/** WB-0082: the derived per-project broker id (unique per project directory). */
function projectId() {
  return parseProjectId(getProjectId());
}
function orchestratorId() {
  return orchestratorAgentId(projectId());
}

function buildMessage(to: string, text: string, correlationId: string): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: parseMessageId(`msg-${randomUUID().slice(0, 8)}`),
    idempotencyKey: `idem-${randomUUID().slice(0, 8)}`,
    correlationId,
    projectId: projectId(),
    from: orchestratorId(),
    to: parseAgentId(to),
    type: "instruction",
    requestedDelivery: "nextTurn",
    urgency: "normal",
    expectsReply: false,
    body: { text },
    createdAt: new Date().toISOString(),
  };
}

function textResult(text: string, details: Record<string, unknown> = {}) {
  return {
    content: [{ type: "text" as const, text }],
    details,
  };
}

function formatStatusText(input: {
  taskId?: string | null;
  runId?: string | null;
  agentId?: string | null;
  result: { outcome: string; summary: string; runId?: unknown; taskId?: unknown } | null;
}): string {
  const ids = [
    input.agentId ? `agent ${input.agentId}` : null,
    input.taskId ? `task ${input.taskId}` : null,
    input.runId ? `run ${input.runId}` : null,
  ].filter(Boolean);
  const head = ids.join(" / ") || "status";
  if (!input.result) {
    return `${head}: no published result yet — specialist still working. Prefer the inbound run-result notify; this tool is inspection only.`;
  }
  return `done: ${input.result.outcome} — ${input.result.summary} (${head})`;
}

export function registerOrchestratorTools(pi: ExtensionAPI): void {
  // Acquire (or renew) the orchestrator lease; returns the fencing token.
  pi.registerTool({
    name: "acquire_orchestrator_lease",
    label: "Acquire Orchestrator Lease",
    description:
      "Take the project orchestrator lease (returns a fencing token). Blocks other orchestrators while valid.",
    parameters: Type.Object({}),
    async execute() {
      const auth = await ensureOrchestratorAuth();
      return textResult(`orchestrator lease acquired: token=${auth.fencingToken}`, {
        fencingToken: auth.fencingToken,
      });
    },
  });

  // Spawn a specialist (cmux pane + Pi session + connector) via broker.requestSpawn.
  pi.registerTool({
    name: "spawn_specialist",
    label: "Spawn Specialist",
    description:
      "Spawn a NEW specialist pane (cmux + Pi + connector). Fire-and-forget: returns as " +
      "soon as the specialist is launched — end your turn so inbound results can surface. " +
      "Do not spawn a second copy if list_agents already shows a live agent of that persona; " +
      "use send_task instead. Set persistent=true when you will reuse the specialist for more " +
      "tasks; omit or false for one-shot work you will release after the result. " +
      "For code edits use persona worker (isolated worktree by default). " +
      "Optional workspaceMode=git-worktree isolates any persona; attachWorkspaceId reuses a " +
      "preserved worktree; worktreeName names repo/.worktrees/<name>; standingInstructions " +
      "are optional immutable spawn context.",
    promptGuidelines: [
      "Use spawn_specialist only to create a new specialist. If list_agents shows a live agent of that persona, use send_task instead.",
      "After spawn_specialist succeeds, end your turn — do not wait or poll for the result.",
      "persistent=true: keep the pane for follow-up send_task. persistent=false (default): one-shot; release_agent when done.",
      "Code edits / version bumps: persona=worker (gets .worktrees/ by default). Do not use scout for writes.",
      "attachWorkspaceId XOR workspaceMode. worktreeName only on allocate. standingInstructions optional.",
    ],
    parameters: Type.Object({
      persona: Type.String({ description: "Persona id to spawn as a specialist." }),
      task: Type.Optional(Type.String({ description: "Optional initial task text." })),
      persistent: Type.Optional(
        Type.Boolean({
          description:
            "If true, specialist stays reusable after settle (follow-ups via send_task). " +
            "If false/omitted, one-shot — release when you no longer need it. Default false.",
        }),
      ),
      attachWorkspaceId: Type.Optional(
        Type.String({
          description:
            "Reuse a preserved workspace id (same .worktrees path). Mutually exclusive with workspaceMode.",
        }),
      ),
      workspaceMode: Type.Optional(
        Type.Union([Type.Literal("shared-readonly"), Type.Literal("git-worktree")], {
          description:
            "Override workspace mode. git-worktree isolates even read-only personas. " +
            "Omit to use persona default. Mutually exclusive with attachWorkspaceId.",
        }),
      ),
      worktreeName: Type.Optional(
        Type.String({
          description:
            "Optional folder under repo/.worktrees/ when allocating. Ignored with attachWorkspaceId. " +
            "Default is the workspace id.",
        }),
      ),
      standingInstructions: Type.Optional(
        Type.String({
          description:
            "Optional immutable spawn instructions (system prompt). Omit if not needed. " +
            "Survives later send_task changes.",
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const auth = await ensureOrchestratorAuth();
      const client = getBrokerClient();
      const persistent = params.persistent === true;
      if (params.attachWorkspaceId && params.workspaceMode) {
        return textResult(
          "spawn_specialist: attachWorkspaceId and workspaceMode are mutually exclusive.",
          { error: "attach_xor_mode" },
        );
      }
      if (params.attachWorkspaceId && params.worktreeName) {
        return textResult(
          "spawn_specialist: worktreeName is only valid when allocating (not with attachWorkspaceId).",
          { error: "worktree_name_with_attach" },
        );
      }
      const standing = params.standingInstructions?.trim();
      const spawn = await client.requestSpawn(auth, {
        projectId: projectId(),
        persona: parsePersonaId(params.persona),
        idempotencyKey: `spawn-${randomUUID().slice(0, 8)}`,
        persistent,
        ...(params.task
          ? { initialTask: { title: "Initial task", description: params.task } }
          : {}),
        ...(params.attachWorkspaceId
          ? { attachWorkspaceId: parseWorkspaceId(params.attachWorkspaceId) }
          : {}),
        ...(params.workspaceMode
          ? { workspaceMode: params.workspaceMode as WorkspaceMode }
          : {}),
        ...(params.worktreeName ? { worktreeName: params.worktreeName } : {}),
        ...(standing ? { standingInstructions: standing } : {}),
      });
      let taskId = spawn.taskId ? String(spawn.taskId) : null;
      let runId = spawn.runId ? String(spawn.runId) : null;
      if (!taskId || !runId) {
        const agent = await client.getAgent(spawn.agentId);
        taskId = taskId ?? (agent?.activeTaskId ? String(agent.activeTaskId) : null);
        runId = runId ?? (agent?.activeRunId ? String(agent.activeRunId) : null);
      }
      const workspaceId = spawn.workspaceId ? String(spawn.workspaceId) : null;
      const lines = [
        `spawned specialist: ${spawn.agentId}`,
        taskId ? `taskId: ${taskId}` : null,
        runId ? `runId: ${runId}` : null,
        workspaceId ? `workspaceId: ${workspaceId}` : null,
        `persistent: ${persistent}`,
        "Fire-and-forget: end your turn now. Result will arrive as an inbound message — do not wait or poll.",
      ].filter((line): line is string => Boolean(line));
      return textResult(lines.join("\n"), {
        agentId: spawn.agentId,
        taskId,
        runId,
        workspaceId,
        persistent,
      });
    },
  });

  // Deliver / steer a message to an active agent via broker.send.
  pi.registerTool({
    name: "send_task",
    label: "Send Task",
    description:
      "Send a follow-up or new instruction to an EXISTING agent by agentId. Prefer this over " +
      "spawn_specialist when list_agents shows that agent live. Default delivery is followUp.",
    promptGuidelines: [
      "Use send_task for follow-ups to a live specialist agentId from list_agents or a prior spawn.",
      "Do not use send_task to create a new specialist — use spawn_specialist for that.",
    ],
    parameters: Type.Object({
      agentId: Type.String({ description: "Target agent id (from list_agents or spawn)." }),
      message: Type.String({ description: "Message text." }),
      delivery: Type.Optional(
        Type.Union([
          Type.Literal("steer"),
          Type.Literal("followUp"),
          Type.Literal("nextTurn"),
        ]),
      ),
    }),
    async execute(_toolCallId, params) {
      const auth = await ensureOrchestratorAuth();
      const msg = buildMessage(params.agentId, params.message, `orch-${randomUUID().slice(0, 8)}`);
      msg.requestedDelivery = params.delivery ?? "followUp";
      const receipt = await getBrokerClient().send(msg, {
        kind: "orchestrator",
        auth,
      });
      return textResult(`message ${receipt.messageId}: ${receipt.status}`, {
        messageId: receipt.messageId,
        status: receipt.status,
      });
    },
  });

  // Read run / result state for a task, run, or agent.
  pi.registerTool({
    name: "get_task_status",
    label: "Get Task Status",
    description:
      "Inspect published run result for a task, run, or agent (debug/inspection only). " +
      "After spawn, end your turn and wait for the inbound run-result notify — do not call this in a loop.",
    promptGuidelines: [
      "Call get_task_status at most once when a run-result notify was missed — never in a loop after spawn.",
      "Prefer the inbound run-result notify; do not busy-poll this tool.",
    ],
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: "Task id from spawn_specialist." })),
      runId: Type.Optional(Type.String({ description: "Run id from spawn_specialist." })),
      agentId: Type.Optional(
        Type.String({ description: "Agent id; uses that agent's active task/run." }),
      ),
    }),
    async execute(_toolCallId, params) {
      const client = getBrokerClient();
      let taskId = params.taskId ?? null;
      let runId = params.runId ?? null;
      let agentId = params.agentId ?? null;

      if (agentId && !taskId && !runId) {
        const agent = await client.getAgent(parseAgentId(agentId));
        if (!agent) {
          return textResult(`agent ${agentId}: not found`, { agentId, result: null });
        }
        taskId = agent.activeTaskId ? String(agent.activeTaskId) : null;
        runId = agent.activeRunId ? String(agent.activeRunId) : null;
        if (!taskId && !runId) {
          return textResult(
            `agent ${agentId}: status=${agent.status}; no active task/run yet — end your turn and wait for the inbound run-result notify (call this once later only if the notify was missed).`,
            { agentId, status: agent.status, result: null },
          );
        }
      }

      if (runId) {
        const run = await client.getRun(parseRunId(runId));
        const result = await client.getRunResult(parseRunId(runId));
        return textResult(formatStatusText({ runId, taskId, agentId, result }), {
          run: run ?? null,
          result: result ?? null,
          taskId,
          runId,
          agentId,
        });
      }
      if (taskId) {
        const runs = await client.listTaskRuns(parseTaskId(taskId));
        const result = await client.getTaskResult(parseTaskId(taskId));
        return textResult(formatStatusText({ taskId, agentId, result }), {
          runs,
          result: result ?? null,
          taskId,
          agentId,
        });
      }
      return textResult("get_task_status requires taskId, runId, or agentId.", {});
    },
  });

  // Enumerate actionable agents (default: socket-live only).
  pi.registerTool({
    name: "list_agents",
    label: "List Agents",
    description:
      "List agents for send_task / avoid duplicate spawn. Default: live (socket-connected) only. " +
      "Use includePersistentOffline for reusable offline persistent agents; " +
      "includeTerminated for terminated/failed history. Do not poll.",
    promptGuidelines: [
      "Call list_agents once when unsure who is live before spawning a duplicate.",
      "Default roster is live-only; do not pass includeTerminated unless you need history.",
    ],
    parameters: Type.Object({
      includePersistentOffline: Type.Optional(
        Type.Boolean({
          description:
            "Also include persistent agents that are offline (non-terminal). Default false.",
        }),
      ),
      includeTerminated: Type.Optional(
        Type.Boolean({
          description: "Also include terminated/failed agents. Default false.",
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const agents = await getBrokerClient().listAgents({ projectId: projectId() });
      const filtered = filterListedAgents(agents, {
        includePersistentOffline: params.includePersistentOffline === true,
        includeTerminated: params.includeTerminated === true,
      });
      const summary = filtered.map((a) => ({
        agentId: String(a.agentId),
        status: a.status,
        persona: String(a.persona),
        live: a.connected,
        persistent: a.persistent === true,
        workspaceId: a.workspaceId ? String(a.workspaceId) : null,
        standingInstructions: a.standingInstructions ?? null,
        activeTaskId: a.activeTaskId ? String(a.activeTaskId) : null,
        activeRunId: a.activeRunId ? String(a.activeRunId) : null,
      }));
      const lines =
        summary.length === 0
          ? ["(none)"]
          : summary.map((a) => {
              const task = a.activeTaskId ? `  task=${a.activeTaskId}` : "";
              const run = a.activeRunId ? `  run=${a.activeRunId}` : "";
              const life = a.persistent ? "  persistent" : "  temporary";
              const ws = a.workspaceId ? `  workspace=${a.workspaceId}` : "";
              return `- ${a.agentId}  persona=${a.persona}  status=${a.status}  ${a.live ? "live" : "offline"}${life}${ws}${task}${run}`;
            });
      return textResult(`agents (${summary.length}):\n${lines.join("\n")}`, {
        agents: summary,
      });
    },
  });

  // NOTE: artifact registration is an AGENT-side concern — the broker binds
  // artifacts to the authenticated specialist's active task/run (see the
  // connector's agent_register_artifact tool, WB-0082). The orchestrator has
  // no run context, so no orchestrator-side register_artifact tool exists
  // (the previous placeholder acknowledged without persisting anything).

  pi.registerTool({
    name: "list_workspaces",
    label: "List Workspaces",
    description:
      "List broker-tracked workspaces for this project (id, status, path, onDisk). " +
      "Use before release_workspace to free abandoned preserved trees. " +
      "Missing on-disk paths are dropped from the registry on list.",
    parameters: Type.Object({}),
    async execute() {
      await ensureOrchestratorAuth();
      const workspaces = await getBrokerClient().listWorkspaces(projectId());
      const summary = workspaces.map((w) => ({
        workspaceId: String(w.workspaceId),
        status: w.status,
        mode: w.mode,
        path: w.path,
        agentId: String(w.agentId),
        onDisk: existsSync(w.path),
        baseRef: w.baseRef ?? null,
      }));
      const lines =
        summary.length === 0
          ? ["(none)"]
          : summary.map(
              (w) =>
                `- ${w.workspaceId}  status=${w.status}  mode=${w.mode}  ${w.onDisk ? "onDisk" : "MISSING"}  agent=${w.agentId}  path=${w.path}`,
            );
      return textResult(`workspaces (${summary.length}):\n${lines.join("\n")}`, {
        workspaces: summary,
      });
    },
  });

  pi.registerTool({
    name: "release_workspace",
    label: "Release Workspace",
    description:
      "Remove a broker-tracked worktree from disk and delete its registry row. " +
      "Use for abandoned preserved trees when the pipeline is done. Prefer " +
      "release_agent({ preserveWorkspace: false }) when releasing the owning agent.",
    parameters: Type.Object({
      workspaceId: Type.String({ description: "Workspace id from list_workspaces or spawn." }),
    }),
    async execute(_toolCallId, params) {
      await ensureOrchestratorAuth();
      const workspaceId = parseWorkspaceId(params.workspaceId);
      await getBrokerClient().releaseWorkspace(workspaceId);
      return textResult(`released workspace ${params.workspaceId}`, {
        workspaceId: params.workspaceId,
      });
    },
  });

  // Release a specialist (default: immediate pane close / terminate).
  pi.registerTool({
    name: "release_agent",
    label: "Release Agent",
    description:
      "Release a specialist and close its pane. Default mode is immediate (no settle wait). " +
      "Use mode=graceful for full drain/settle/attest, or forced for SIGKILL. " +
      "preserveWorkspace defaults to true (keep .worktrees folder for attach handoff); " +
      "set false when the pipeline is done and the tree should be removed.",
    parameters: Type.Object({
      agentId: Type.String({ description: "Agent id to release." }),
      mode: Type.Optional(
        Type.Union([
          Type.Literal("immediate"),
          Type.Literal("graceful"),
          Type.Literal("forced"),
        ]),
      ),
      preserveWorkspace: Type.Optional(
        Type.Boolean({
          description:
            "If true/omitted, preserve the worktree for later attach. If false, delete the worktree.",
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const auth = await ensureOrchestratorAuth();
      const mode = params.mode ?? "immediate";
      const receipt = await getBrokerClient().requestRelease(auth, {
        projectId: projectId(),
        agentId: parseAgentId(params.agentId),
        mode,
        ...(params.preserveWorkspace === false ? { preserveWorkspace: false } : {}),
      });
      return textResult(`released ${params.agentId}: ${receipt.mode}`, {
        status: receipt.mode,
      });
    },
  });

  // Forced release of a specialist (SIGKILL plus close pane).
  pi.registerTool({
    name: "abort_agent",
    label: "Abort Agent",
    description: "Forced release of a specialist (SIGKILL plus close pane).",
    parameters: Type.Object({
      agentId: Type.String({ description: "Agent id to abort." }),
    }),
    async execute(_toolCallId, params) {
      const auth = await ensureOrchestratorAuth();
      const receipt = await getBrokerClient().requestRelease(auth, {
        projectId: projectId(),
        agentId: parseAgentId(params.agentId),
        mode: "forced",
      });
      return textResult(`aborted ${params.agentId}: ${receipt.mode}`, {
        status: receipt.mode,
      });
    },
  });

  // /orchestrate and /release commands are registered in commands.ts (WB-0067).
}

export { resetOrchestratorAuth };
