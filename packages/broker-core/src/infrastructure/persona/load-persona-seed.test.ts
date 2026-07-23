import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { describe, expect, it } from "vitest";

import { parsePersonaId } from "@contracts/ids";
import { loadPersonaSeed } from "./load-persona-seed.js";
import {
  loadPersonasFromDirectories,
  loadPersonasFromDirectory,
} from "./yaml-persona-manager.js";

const validScout = `id: scout
version: "1"
name: Scout
role: specialist
description: Explores code
tools:
  - read
`;

const validWorker = `id: worker
version: "1"
name: Worker
role: specialist
description: Writes code
writer: true
`;

const overrideScout = `id: scout
version: "2"
name: Board Scout
role: specialist
description: Workboard scout
`;

const malformed = `id: broken
version: "1"
name: Broken
role: not-a-role
description: bad
`;

describe("loadPersonasFromDirectory (tolerant)", () => {
  it("skips malformed files and loads valid siblings", () => {
    const dir = mkdtempSync(join(tmpdir(), "personas-tol-"));
    writeFileSync(join(dir, "scout.yaml"), validScout);
    writeFileSync(join(dir, "broken.yaml"), malformed);
    const warnings: string[] = [];
    const loaded = loadPersonasFromDirectory(dir, (msg) => warnings.push(msg));
    expect(loaded.map((p) => p.id)).toEqual([parsePersonaId("scout")]);
    expect(warnings.some((w) => w.includes("broken.yaml"))).toBe(true);
  });
});

describe("loadPersonasFromDirectories", () => {
  it("merges dirs with later id winning", () => {
    const base = mkdtempSync(join(tmpdir(), "personas-base-"));
    const extra = mkdtempSync(join(tmpdir(), "personas-extra-"));
    writeFileSync(join(base, "scout.yaml"), validScout);
    writeFileSync(join(base, "worker.yaml"), validWorker);
    writeFileSync(join(extra, "scout.yaml"), overrideScout);
    const loaded = loadPersonasFromDirectories([base, extra], () => {});
    const byId = Object.fromEntries(loaded.map((p) => [String(p.id), p]));
    expect(byId.scout?.name).toBe("Board Scout");
    expect(byId.scout?.version).toBe("2");
    expect(byId.worker?.name).toBe("Worker");
  });

  it("skips missing directories with a warning", () => {
    const existing = mkdtempSync(join(tmpdir(), "personas-exist-"));
    writeFileSync(join(existing, "scout.yaml"), validScout);
    const warnings: string[] = [];
    const loaded = loadPersonasFromDirectories(
      [join(tmpdir(), "no-such-personas-dir"), existing],
      (msg) => warnings.push(msg),
    );
    expect(loaded).toHaveLength(1);
    expect(warnings.some((w) => w.includes("missing"))).toBe(true);
  });
});

describe("loadPersonaSeed MA2_PERSONAS_DIRS", () => {
  it("loads merged personas from MA2_PERSONAS_DIRS", () => {
    const base = mkdtempSync(join(tmpdir(), "seed-base-"));
    const extra = mkdtempSync(join(tmpdir(), "seed-extra-"));
    writeFileSync(join(base, "scout.yaml"), validScout);
    writeFileSync(join(extra, "worker.yaml"), validWorker);
    const seed = loadPersonaSeed({
      MA2_PERSONAS_DIRS: [base, extra].join(delimiter),
    });
    expect(seed.map((p) => String(p.id)).sort()).toEqual(["scout", "worker"]);
  });

  it("falls back to MA2_PERSONAS_DIR when DIRS unset", () => {
    const dir = mkdtempSync(join(tmpdir(), "seed-single-"));
    writeFileSync(join(dir, "scout.yaml"), validScout);
    const seed = loadPersonaSeed({ MA2_PERSONAS_DIR: dir });
    expect(seed).toHaveLength(1);
    expect(seed[0]?.id).toBe(parsePersonaId("scout"));
  });
});
