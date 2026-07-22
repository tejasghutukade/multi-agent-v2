import type { PersonaDefinition } from "@contracts/persona";
import type { PersonaId } from "@contracts/ids";
import type { PersonaStore } from "@contracts/ports/persona-store";

export class InMemoryPersonaStore implements PersonaStore {
  private readonly personas = new Map<string, PersonaDefinition>();

  async get(personaId: PersonaId): Promise<PersonaDefinition | null> {
    const found = this.personas.get(personaId);
    return found ? { ...found } : null;
  }

  async list(): Promise<PersonaDefinition[]> {
    return [...this.personas.values()].map((persona) => ({ ...persona }));
  }

  seed(definition: PersonaDefinition): void {
    this.personas.set(definition.id, { ...definition });
  }
}
