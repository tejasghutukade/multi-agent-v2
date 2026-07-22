/**
 * Persona manager demo — load pre-built personas from YAML (no broker).
 *
 *   npm run persona:demo
 *   npm run persona:demo -- list
 *   npm run persona:demo -- get scout
 *   npm run persona:demo -- launch-config planner
 *   npm run persona:demo -- command scout
 *   npm run persona:demo -- command scout --append "Focus on auth."
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { personaToLaunchConfig } from "../../packages/broker-core/src/infrastructure/persona/persona-launch-config.js";
import { buildPiLaunchCommand } from "../../packages/broker-core/src/infrastructure/persona/build-pi-launch-command.js";
import { YamlPersonaManager } from "../../packages/broker-core/src/infrastructure/persona/yaml-persona-manager.js";
import { parseAgentId, parsePersonaId, parseProjectId } from "../../packages/contracts/src/ids.js";
import type { PersonaDefinition } from "../../packages/contracts/src/persona.js";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PERSONAS_DIR = join(SCRIPT_DIR, "personas");
const DEMO_PROJECT = parseProjectId("demo");

function usage(): never {
  console.log(`
Persona manager demo (YAML-backed — no broker)

  npm run persona:demo
  npm run persona:demo -- walkthrough
  npm run persona:demo -- list
  npm run persona:demo -- get <personaId>
  npm run persona:demo -- launch-config <personaId>
  npm run persona:demo -- command <personaId> [--append <text>]

Personas directory: ${PERSONAS_DIR}

command: prints a pi shell command to copy into a cmux pane (pane cwd should
         already be set by the surface manager). Use --append to add extra
         system prompt text via pi --append-system-prompt.
`);
  process.exit(1);
}

function log(step: string, detail?: string): void {
  if (detail) console.log(`${step.padEnd(20)} → ${detail}`);
  else console.log(step);
}

function formatSummary(persona: PersonaDefinition): string {
  const parts = [
    `id=${persona.id}`,
    `role=${persona.role}`,
    `tools=${persona.tools?.length ?? 0}`,
    `extensions=${persona.extensions?.join(",") ?? "(none)"}`,
  ];
  return parts.join("  ");
}

function printPersona(persona: PersonaDefinition): void {
  log("id", persona.id);
  log("name", persona.name);
  log("role", persona.role);
  log("description", persona.description);
  if (persona.systemPrompt) log("systemPrompt", persona.systemPrompt.split("\n")[0] + "...");
  if (persona.tools?.length) log("tools", persona.tools.join(", "));
  if (persona.skills?.length) log("skills", persona.skills.join(", "));
  if (persona.extensions?.length) log("extensions", persona.extensions.join(", "));
}

async function runWalkthrough(manager: YamlPersonaManager): Promise<void> {
  console.log("\n=== PersonaManager walkthrough (YAML) ===\n");

  console.log("--- 1) list all personas ---\n");
  const personas = await manager.list();
  log("loaded", `${personas.length} persona(s) from ${PERSONAS_DIR}`);
  for (const persona of personas) log("persona", formatSummary(persona));

  console.log("\n--- 2) get one persona (scout) ---\n");
  const scout = await manager.get(parsePersonaId("scout"));
  if (!scout) throw new Error("scout persona not found");
  printPersona(scout);

  console.log("\n--- 3) map persona → ResolvedLaunchConfig ---\n");
  const launchConfig = personaToLaunchConfig(scout, {
    agentId: parseAgentId("demo:scout:1"),
    projectId: DEMO_PROJECT,
    cwd: process.cwd(),
  });
  log("personaId", launchConfig.personaId);
  log("systemPrompt", launchConfig.systemPrompt?.split("\n")[0] + "...");
  log("tools", launchConfig.tools?.join(", ") ?? "(none)");
  log("extensions", launchConfig.extensions?.join(", ") ?? "(none)");

  console.log("\n--- 4) pi launch command (copy into cmux pane) ---\n");
  const command = buildPiLaunchCommand(scout, {
    appendSystemPrompt: "Demo: report findings in bullet points.",
  });
  console.log(command);

  console.log("\nDone. Try:");
  console.log("  npm run persona:demo -- list");
  console.log("  npm run persona:demo -- get planner");
  console.log("  npm run persona:demo -- command scout\n");
}

function parseAppendArg(argv: string[] = []): string | undefined {
  const idx = argv.indexOf("--append");
  if (idx < 0) return undefined;
  const value = argv[idx + 1];
  if (!value || value.startsWith("--")) {
    throw new Error("--append requires a value");
  }
  return value;
}

async function runCommand(
  manager: YamlPersonaManager,
  personaIdRaw: string,
  argv: string[] = [],
): Promise<void> {
  const persona = await manager.get(parsePersonaId(personaIdRaw));
  if (!persona) {
    throw new Error(`persona not found: ${personaIdRaw}`);
  }
  const append = parseAppendArg(argv);
  const command = buildPiLaunchCommand(persona, append ? { appendSystemPrompt: append } : {});
  console.log("\nOpen a cmux pane in the right cwd, then paste:\n");
  console.log(command);
  console.log();
}

async function runList(manager: YamlPersonaManager): Promise<void> {
  const personas = await manager.list();
  if (personas.length === 0) {
    log("list", "no personas found");
    return;
  }
  for (const persona of personas) log("persona", formatSummary(persona));
}

async function runGet(manager: YamlPersonaManager, personaIdRaw: string): Promise<void> {
  const persona = await manager.get(parsePersonaId(personaIdRaw));
  if (!persona) {
    throw new Error(`persona not found: ${personaIdRaw}`);
  }
  printPersona(persona);
}

async function runLaunchConfig(manager: YamlPersonaManager, personaIdRaw: string): Promise<void> {
  const persona = await manager.get(parsePersonaId(personaIdRaw));
  if (!persona) {
    throw new Error(`persona not found: ${personaIdRaw}`);
  }
  const launchConfig = personaToLaunchConfig(persona, {
    agentId: parseAgentId(`demo:${personaIdRaw}:1`),
    projectId: DEMO_PROJECT,
    cwd: process.cwd(),
  });
  console.log(JSON.stringify(launchConfig, null, 2));
}

async function main(): Promise<void> {
  const manager = new YamlPersonaManager(PERSONAS_DIR);
  const command = process.argv[2] ?? "walkthrough";

  switch (command) {
    case "walkthrough":
      await runWalkthrough(manager);
      return;
    case "list":
      await runList(manager);
      return;
    case "get":
      if (!process.argv[3]) usage();
      await runGet(manager, process.argv[3]);
      return;
    case "launch-config":
      if (!process.argv[3]) usage();
      await runLaunchConfig(manager, process.argv[3]);
      return;
    case "command":
      if (!process.argv[3]) usage();
      await runCommand(manager, process.argv[3], process.argv.slice(4));
      return;
    default:
      usage();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
