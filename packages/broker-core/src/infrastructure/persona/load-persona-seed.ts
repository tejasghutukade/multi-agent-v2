/**
 * Load persona definitions for broker boot.
 *
 * Order:
 * 1. MA2_PERSONA_SEED — JSON file of PersonaDefinition[]
 * 2. MA2_PERSONAS_DIRS — path.delimiter-separated YAML directories (merged; later id wins)
 * 3. MA2_PERSONAS_DIR — single directory of *.yaml (compat)
 * 4. fallback defaults (minimal, no tools/prompt)
 */

import { existsSync, readFileSync } from "node:fs";
import { delimiter } from "node:path";

import { parsePersonaId } from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import {
  loadPersonasFromDirectories,
  loadPersonasFromDirectory,
} from "@broker-core/infrastructure/persona/yaml-persona-manager";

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

  const dirsEnv = env.MA2_PERSONAS_DIRS?.trim();
  if (dirsEnv) {
    const dirs = dirsEnv
      .split(delimiter)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (dirs.length > 0) {
      const fromDirs = loadPersonasFromDirectories(dirs);
      if (fromDirs.length > 0) return fromDirs;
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
