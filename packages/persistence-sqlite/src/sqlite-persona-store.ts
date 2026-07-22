import type { DatabaseSync } from "node:sqlite";

import type { PersonaDefinition } from "@contracts/persona";
import type { PersonaStore } from "@contracts/ports/persona-store";

interface PersonaRow {
  persona_id: string;
  definition_json: string;
}

export class SqlitePersonaStore implements PersonaStore {
  constructor(
    private readonly db: DatabaseSync,
    seed: PersonaDefinition[] = [],
  ) {
    // Upsert on every boot so YAML/JSON seed updates (writer flags, workspace
    // policy, new personas) apply to existing project DBs. Empty seed leaves
    // the table unchanged.
    if (seed.length > 0) {
      const upsert = this.db.prepare(
        `INSERT INTO personas (persona_id, definition_json) VALUES (?, ?)
         ON CONFLICT(persona_id) DO UPDATE SET definition_json = excluded.definition_json`,
      );
      for (const persona of seed) {
        upsert.run(persona.id, JSON.stringify(persona));
      }
    }
  }

  async get(personaId: PersonaDefinition["id"]): Promise<PersonaDefinition | null> {
    const row = this.db
      .prepare(`SELECT * FROM personas WHERE persona_id = ?`)
      .get(personaId) as unknown as PersonaRow | undefined;
    if (!row) return null;
    return JSON.parse(row.definition_json) as PersonaDefinition;
  }

  async list(): Promise<PersonaDefinition[]> {
    const rows = this.db.prepare(`SELECT * FROM personas`).all() as unknown as PersonaRow[];
    return rows.map((row) => JSON.parse(row.definition_json) as PersonaDefinition);
  }
}
