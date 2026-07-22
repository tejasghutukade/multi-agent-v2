/**
 * Load persona definitions for broker boot.
 *
 * Order:
 * 1. MA2_PERSONA_SEED — JSON file of PersonaDefinition[]
 * 2. MA2_PERSONAS_DIR — directory of *.yaml (YamlPersonaManager)
 * 3. fallback defaults (minimal, no tools/prompt)
 */

import { existsSync, readFileSync } from "node:fs";

import { parsePersonaId } from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import { loadPersonasFromDirectory } from "@broker-core/infrastructure/persona/yaml-persona-manager";

export const DEFAULT_PERSONAS: PersonaDefinition[] = [
  {
    id: parsePersonaId("orchestrator"),
    version: "1",
    name: "Orchestrator",
    role: "orchestrator",
    description: "Coordinates specialists",
    communication: {
      canSpawn: true,
      canMessageAgents: true,
      canMessageOrchestrator: true,
      canMessageHuman: false,
    },
  },
  {
    id: parsePersonaId("reviewer"),
    version: "1",
    name: "Reviewer",
    role: "specialist",
    description: "Reviews changes",
    communication: {
      canSpawn: false,
      canMessageAgents: true,
      canMessageOrchestrator: false,
      canMessageHuman: false,
    },
  },
];

export function loadPersonaSeed(
  env: NodeJS.ProcessEnv = process.env,
  fallback: PersonaDefinition[] = DEFAULT_PERSONAS,
): PersonaDefinition[] {
  const jsonPath = env.MA2_PERSONA_SEED;
  if (jsonPath && existsSync(jsonPath)) {
    try {
      const raw = JSON.parse(readFileSync(jsonPath, "utf8")) as PersonaDefinition[];
      if (raw.length > 0) return raw;
    } catch (error) {
      console.error("[broker] persona seed JSON load failed:", String(error));
    }
  }

  const dir = env.MA2_PERSONAS_DIR;
  if (dir && existsSync(dir)) {
    try {
      const fromYaml = loadPersonasFromDirectory(dir);
      if (fromYaml.length > 0) return fromYaml;
    } catch (error) {
      console.error("[broker] persona YAML dir load failed:", String(error));
    }
  }

  return fallback;
}
