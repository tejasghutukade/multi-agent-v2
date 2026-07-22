import type { PersonaDefinition } from "../persona";
import type { PersonaId } from "../ids";

/**
 * Read-only catalog of pre-built agent personas. Personas are loaded from
 * external config (YAML, DB seed, etc.) before the broker runs — the broker
 * consumes them at spawn time but does not assemble them.
 */
export interface PersonaManager {
  list(): Promise<PersonaDefinition[]>;
  get(personaId: PersonaId): Promise<PersonaDefinition | null>;
}
