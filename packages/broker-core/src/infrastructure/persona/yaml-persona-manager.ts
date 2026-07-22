import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { PersonaId } from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type { PersonaManager } from "@contracts/ports/persona-manager";
import type { PersonaStore } from "@contracts/ports/persona-store";
import { parsePersonaYaml } from "./parse-persona-yaml.js";
import { parseSimpleYaml } from "./parse-simple-yaml.js";

export function loadPersonasFromDirectory(directory: string): PersonaDefinition[] {
  const files = readdirSync(directory)
    .filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"))
    .sort();
  const personas: PersonaDefinition[] = [];
  for (const file of files) {
    const path = join(directory, file);
    const raw = parseSimpleYaml(readFileSync(path, "utf8"));
    personas.push(parsePersonaYaml(raw, path));
  }
  return personas;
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
