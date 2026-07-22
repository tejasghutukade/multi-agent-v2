import type { PersonaDefinition } from "../persona";
import type { PersonaId } from "../ids";

export interface PersonaStore {
  get(personaId: PersonaId): Promise<PersonaDefinition | null>;
  list(): Promise<PersonaDefinition[]>;
}
