import { parsePersonaId } from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`persona ${field} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return requireString(value, "field");
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`persona ${field} must be a string array`);
  }
  return value;
}

export function parsePersonaYaml(raw: unknown, source = "yaml"): PersonaDefinition {
  if (!raw || typeof raw !== "object") {
    throw new Error(`persona in ${source} must be an object`);
  }
  const record = raw as Record<string, unknown>;
  const persona: PersonaDefinition = {
    id: parsePersonaId(requireString(record.id, "id")),
    version: requireString(record.version, "version"),
    name: requireString(record.name, "name"),
    role: record.role === "orchestrator" || record.role === "specialist" ? record.role : (() => {
      throw new Error(`persona role in ${source} must be orchestrator or specialist`);
    })(),
    description: requireString(record.description, "description"),
  };
  const systemPrompt = optionalString(record.systemPrompt);
  if (systemPrompt) persona.systemPrompt = systemPrompt;
  const model = optionalString(record.model);
  if (model) persona.model = model;
  if (record.thinking === "off" || record.thinking === "low" || record.thinking === "medium" || record.thinking === "high") {
    persona.thinking = record.thinking;
  } else if (record.thinking !== undefined) {
    throw new Error(`persona thinking in ${source} must be off, low, medium, or high`);
  }
  if (record.writer === true) persona.writer = true;
  if (record.workspacePolicy && typeof record.workspacePolicy === "object") {
    const policy = record.workspacePolicy as Record<string, unknown>;
    const defaultMode = policy.defaultMode;
    if (
      defaultMode !== "shared-readonly" &&
      defaultMode !== "shared-writer" &&
      defaultMode !== "git-worktree" &&
      defaultMode !== "temporary-copy"
    ) {
      throw new Error(
        `persona workspacePolicy.defaultMode in ${source} must be a valid WorkspaceMode`,
      );
    }
    persona.workspacePolicy = {
      defaultMode,
      ...(policy.requiresIsolatedWorktree === true ? { requiresIsolatedWorktree: true } : {}),
    };
  }
  const tools = optionalStringArray(record.tools, "tools");
  if (tools) persona.tools = tools;
  const skills = optionalStringArray(record.skills, "skills");
  if (skills) persona.skills = skills;
  const extensions = optionalStringArray(record.extensions, "extensions");
  if (extensions) persona.extensions = extensions;
  if (record.communication && typeof record.communication === "object") {
    const comm = record.communication as Record<string, unknown>;
    persona.communication = {
      canSpawn: comm.canSpawn === true,
      canMessageAgents: comm.canMessageAgents === true,
      canMessageOrchestrator: comm.canMessageOrchestrator === true,
      canMessageHuman: comm.canMessageHuman === true,
    };
  }
  return persona;
}
