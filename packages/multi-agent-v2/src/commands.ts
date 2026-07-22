/**
 * Orchestration commands (spike §6.6, WB-0067 — the M8 seam).
 *
 * Sequences broker RPCs: acquire lease, spawn, wait for push result-notify
 * (not settle polling), then release. Broker remains authority on state.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { parseAgentId, parsePersonaId, parseProjectId } from "@contracts/ids";

import { getBrokerClient, getProjectId, waitForRunResultNotify } from "./daemon.js";
import { ensureOrchestratorAuth } from "./lease.js";

function projectId() {
  return parseProjectId(getProjectId());
}

interface OrchestrateOptions {
  persona: string;
  goal: string;
  timeoutMs?: number;
  noWait?: boolean;
}

async function parseOrchestrateArgs(args: string): Promise<OrchestrateOptions> {
  const personaMatch = args.match(/--persona\s+(\S+)/);
  const goalMatch = args.match(/--goal\s+(.+?)(?:\s+--|$)/) ?? args.match(/(.+)/);
  const timeoutMatch = args.match(/--timeout\s+(\d+)/);
  const noWait = /--no-wait/.test(args);
  return {
    persona: personaMatch?.[1] ?? "reviewer",
    goal: goalMatch?.[1]?.trim() ?? args.trim(),
    timeoutMs: timeoutMatch ? Number(timeoutMatch[1]) * 1000 : 120_000,
    noWait,
  };
}

async function runOrchestrate(opts: OrchestrateOptions, ctx: ExtensionCommandContext): Promise<string> {
  const auth = await ensureOrchestratorAuth();
  const client = getBrokerClient();

  const spawn = await client.requestSpawn(auth, {
    projectId: projectId(),
    persona: parsePersonaId(opts.persona),
    idempotencyKey: `orch-${randomUUID().slice(0, 8)}`,
    initialTask: { title: "Orchestrated goal", description: opts.goal },
  });
  ctx.ui.notify(`orchestrate: spawned ${spawn.agentId}`, "info");

  if (opts.noWait) {
    return `orchestrate: spawned ${spawn.agentId} (no-wait). Release it with /release ${spawn.agentId}.`;
  }

  const taskId = spawn.taskId ? String(spawn.taskId) : null;
  const runId = spawn.runId ? String(spawn.runId) : null;
  let summary = "no result captured";

  try {
    const notify = await waitForRunResultNotify({
      timeoutMs: opts.timeoutMs ?? 120_000,
      agentId: String(spawn.agentId),
    });
    const meta = notify.body.metadata ?? {};
    summary = `${String(meta.outcome ?? "completed")}: ${String(meta.summary ?? notify.body.text ?? "")}`;
  } catch {
    // Resilience: one-shot read at timeout (not a poll loop).
    if (runId) {
      const result = await client.getRunResult(runId as never);
      if (result) summary = `${result.outcome}: ${result.summary}`;
    } else if (taskId) {
      const result = await client.getTaskResult(taskId as never);
      if (result) summary = `${result.outcome}: ${result.summary}`;
    }
  }

  const receipt = await client.requestRelease(auth, {
    projectId: projectId(),
    agentId: spawn.agentId,
    mode: "immediate",
  });

  return [
    `orchestrate complete.`,
    `  specialist: ${spawn.agentId}`,
    `  result: ${summary}`,
    `  released: ${receipt.mode}`,
  ].join("\n");
}

export function registerCommands(pi: ExtensionAPI): void {
  pi.registerCommand("orchestrate", {
    description:
      "Spawn a specialist for a goal, wait for its published result notify (push), then release. " +
      "Usage: /orchestrate --persona reviewer --goal '...' [--timeout N seconds] [--no-wait]",
    handler: async (args, ctx) => {
      try {
        const opts = await parseOrchestrateArgs(args ?? "");
        const out = await runOrchestrate(opts, ctx);
        ctx.ui.notify(out, "info");
      } catch (error) {
        ctx.ui.notify(`orchestrate failed: ${String(error)}`, "error");
      }
    },
  });

  pi.registerCommand("release", {
    description:
      "Release a specialist agent by id (immediate pane close). Usage: /release <agentId>",
    handler: async (args, ctx) => {
      try {
        const agentId = (args ?? "").trim();
        if (!agentId) {
          ctx.ui.notify("release requires an agentId: /release <agentId>", "error");
          return;
        }
        const auth = await ensureOrchestratorAuth();
        const receipt = await getBrokerClient().requestRelease(auth, {
          projectId: projectId(),
          agentId: parseAgentId(agentId),
          mode: "immediate",
        });
        ctx.ui.notify(`released ${agentId}: ${receipt.mode}`, "info");
      } catch (error) {
        ctx.ui.notify(`release failed: ${String(error)}`, "error");
      }
    },
  });
}
