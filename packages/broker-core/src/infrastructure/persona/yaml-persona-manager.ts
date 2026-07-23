import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { PersonaId } from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type { PersonaManager } from "@contracts/ports/persona-manager";
import type { PersonaStore } from "@contracts/ports/persona-store";
import { parsePersonaYaml } from "./parse-persona-yaml.js";
import { parseSimpleYaml } from "./parse-simple-yaml.js";

export type PersonaLoadWarn = (message: string) => void;

const defaultWarn: PersonaLoadWarn = (message) => {
  console.error(message);
};

/**
 * Load *.yaml / *.yml from a directory. Malformed files are skipped (warn) so
 * one bad persona does not fail the whole catalog.
 */
export function loadPersonasFromDirectory(
  directory: string,
  warn: PersonaLoadWarn = defaultWarn,
): PersonaDefinition[] {
  const files = readdirSync(directory)
    .filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"))
    .sort();
  const personas: PersonaDefinition[] = [];
  for (const file of files) {
    const path = join(directory, file);
    try {
      const raw = parseSimpleYaml(readFileSync(path, "utf8"));
      personas.push(parsePersonaYaml(raw, path));
    } catch (error) {
      warn(`[broker] skipping malformed persona: ${path}: ${String(error)}`);
    }
  }
  return personas;
}

/**
 * Load and merge personas from multiple directories in order. Later same id wins.
 * Missing directories are skipped with a warning.
 */
export function loadPersonasFromDirectories(
  directories: string[],
  warn: PersonaLoadWarn = defaultWarn,
): PersonaDefinition[] {
  const byId = new Map<string, PersonaDefinition>();
  for (const directory of directories) {
    if (!existsSync(directory)) {
      warn(`[broker] persona directory missing, skipping: ${directory}`);
      continue;
    }
    try {
      for (const persona of loadPersonasFromDirectory(directory, warn)) {
        byId.set(persona.id, persona);
      }
    } catch (error) {
      warn(`[broker] persona directory load failed, skipping: ${directory}: ${String(error)}`);
    }
  }
  return [...byId.values()];
}

export class YamlPersonaManager implements PersonaManager, PersonaStore {
  private readonly personas = new Map<string, PersonaDefinition>();

  constructor(directory: string) {
    for (const persona of loadPersonasFromDirectory(directory)) {
      this.personas.set(persona.id, persona);
    }
  }

  async get(personaId: PersonaId): Promise<PersonaDefinition | null> {
    const found = this.personas.get(personaId);
    return found ? { ...found } : null;
  }

  async list(): Promise<PersonaDefinition[]> {
    return [...this.personas.values()]
      .map((persona) => ({ ...persona }))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }
}
