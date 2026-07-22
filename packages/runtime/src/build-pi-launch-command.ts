import type { PersonaDefinition } from "@contracts/persona";
import type { ResolvedLaunchConfig } from "@contracts/ports/pi-runtime-adapter";

export interface PiLaunchCommandOptions {
  /** Extra system prompt text appended via pi --append-system-prompt. */
  appendSystemPrompt?: string | string[];
  /**
   * When true (default for specialist launches), disable discovery of global
   * extensions/skills/prompt-templates so only explicit -e/--skill/--tools load.
   */
  isolateResources?: boolean;
}

function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function pushFlag(args: string[], flag: string, value?: string): void {
  if (value === undefined || value === "") return;
  args.push(flag, shq(value));
}

function pushRawFlag(args: string[], flag: string, value: string): void {
  if (!value) return;
  args.push(flag, value);
}

function appendSystemPromptFlags(args: string[], append?: string | string[]): void {
  if (!append) return;
  const chunks = Array.isArray(append) ? append : [append];
  for (const text of chunks) {
    if (text.trim()) pushFlag(args, "--append-system-prompt", text);
  }
}

function pushIsolationFlags(args: string[], isolate: boolean | undefined): void {
  if (isolate === false) return;
  // Default true for specialist launches via FromLaunchConfig; plain persona
  // builds opt in explicitly. When isolate is undefined on bare persona build,
  // do not isolate (keeps older call sites unchanged) — callers that spawn
  // specialists pass isolateResources: true or use FromLaunchConfig.
  if (!isolate) return;
  args.push("--no-extensions", "--no-skills", "--no-prompt-templates");
}

/** Unquoted argv for `pi` (no leading binary name). */
export function buildPiLaunchArgv(
  persona: PersonaDefinition,
  options: PiLaunchCommandOptions = {},
): string[] {
  const args: string[] = [];

  pushIsolationFlags(args, options.isolateResources);

  if (persona.extensions) {
    for (const extension of persona.extensions) {
      args.push("--extension", extension);
    }
  }

  if (persona.skills) {
    for (const skill of persona.skills) {
      args.push("--skill", skill);
    }
  }

  if (persona.tools?.length) {
    args.push("--tools", persona.tools.join(","));
  }

  if (persona.systemPrompt) {
    args.push("--system-prompt", persona.systemPrompt);
  }

  if (options.appendSystemPrompt) {
    const chunks = Array.isArray(options.appendSystemPrompt)
      ? options.appendSystemPrompt
      : [options.appendSystemPrompt];
    for (const text of chunks) {
      if (text.trim()) args.push("--append-system-prompt", text);
    }
  }

  if (persona.model && persona.model !== "auto") {
    args.push("--model", persona.model);
  }

  if (persona.thinking) {
    args.push("--thinking", persona.thinking);
  }

  return args;
}

export function buildPiLaunchCommand(
  persona: PersonaDefinition,
  options: PiLaunchCommandOptions = {},
): string {
  const args: string[] = ["pi"];

  pushIsolationFlags(args, options.isolateResources);

  if (persona.extensions) {
    for (const extension of persona.extensions) {
      args.push("--extension", shq(extension));
    }
  }

  if (persona.skills) {
    for (const skill of persona.skills) {
      args.push("--skill", shq(skill));
    }
  }

  if (persona.tools?.length) {
    pushRawFlag(args, "--tools", persona.tools.join(","));
  }

  if (persona.systemPrompt) {
    pushFlag(args, "--system-prompt", persona.systemPrompt);
  }

  appendSystemPromptFlags(args, options.appendSystemPrompt);

  if (persona.model && persona.model !== "auto") {
    pushFlag(args, "--model", persona.model);
  }

  if (persona.thinking) {
    pushRawFlag(args, "--thinking", persona.thinking);
  }

  return args.join(" ");
}

export function appendToPiLaunchCommand(command: string, appendSystemPrompt: string): string {
  if (!appendSystemPrompt.trim()) return command;
  return `${command} --append-system-prompt ${shq(appendSystemPrompt)}`;
}

export function launchConfigAsPersona(launch: ResolvedLaunchConfig): PersonaDefinition {
  const persona: PersonaDefinition = {
    id: launch.personaId,
    version: "resolved",
    name: String(launch.personaId),
    role: "specialist",
    description: "resolved launch config",
  };
  if (launch.systemPrompt) persona.systemPrompt = launch.systemPrompt;
  if (launch.model) persona.model = launch.model;
  if (launch.thinkingLevel) persona.thinking = launch.thinkingLevel;
  if (launch.tools) persona.tools = launch.tools;
  if (launch.skills) persona.skills = launch.skills;
  if (launch.extensions) persona.extensions = launch.extensions;
  return persona;
}

/** Specialist launches always isolate resources unless caller opts out. */
export function buildPiLaunchCommandFromLaunchConfig(
  launch: ResolvedLaunchConfig,
  options: PiLaunchCommandOptions = {},
): string {
  return buildPiLaunchCommand(launchConfigAsPersona(launch), {
    isolateResources: true,
    ...options,
  });
}

export function buildPiLaunchArgvFromLaunchConfig(
  launch: ResolvedLaunchConfig,
  options: PiLaunchCommandOptions = {},
): string[] {
  return buildPiLaunchArgv(launchConfigAsPersona(launch), {
    isolateResources: true,
    ...options,
  });
}
