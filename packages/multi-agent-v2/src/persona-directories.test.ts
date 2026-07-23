import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  formatPersonaDirsEnv,
  readPersonaDirectoriesFromSettings,
  resolvePersonaDirectories,
} from "./persona-directories.js";

describe("readPersonaDirectoriesFromSettings", () => {
  it("returns [] when settings.json is missing", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ma2-settings-"));
    expect(readPersonaDirectoriesFromSettings(cwd)).toEqual([]);
  });

  it("returns [] when multi-agent-v2 key or personaDirectories is missing/wrong type", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ma2-settings-"));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify({ packages: [] }), "utf8");
    expect(readPersonaDirectoriesFromSettings(cwd)).toEqual([]);

    writeFileSync(
      join(cwd, ".pi/settings.json"),
      JSON.stringify({ "multi-agent-v2": { personaDirectories: "nope" } }),
      "utf8",
    );
    expect(readPersonaDirectoriesFromSettings(cwd)).toEqual([]);
  });

  it("resolves relative paths against cwd and dedupes", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ma2-settings-"));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi/settings.json"),
      JSON.stringify({
        "multi-agent-v2": {
          personaDirectories: [".pi/workboard/personas", ".pi/workboard/personas", ""],
        },
      }),
      "utf8",
    );
    expect(readPersonaDirectoriesFromSettings(cwd)).toEqual([
      resolve(cwd, ".pi/workboard/personas"),
    ]);
  });
});

describe("resolvePersonaDirectories", () => {
  it("includes package dir and settings dirs that exist; skips missing", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ma2-persona-dirs-"));
    const packageDir = join(cwd, "pkg-personas");
    const boardDir = join(cwd, "board-personas");
    mkdirSync(packageDir);
    mkdirSync(boardDir);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi/settings.json"),
      JSON.stringify({
        "multi-agent-v2": {
          personaDirectories: ["board-personas", "missing-personas"],
        },
      }),
      "utf8",
    );

    expect(
      resolvePersonaDirectories({
        cwd,
        packagePersonasDir: packageDir,
        env: {},
      }),
    ).toEqual([packageDir, boardDir]);
  });

  it("uses MA2_PERSONAS_DIRS instead of settings when set", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ma2-persona-dirs-"));
    const packageDir = join(cwd, "pkg");
    const fromEnv = join(cwd, "from-env");
    const fromSettings = join(cwd, "from-settings");
    mkdirSync(packageDir);
    mkdirSync(fromEnv);
    mkdirSync(fromSettings);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi/settings.json"),
      JSON.stringify({
        "multi-agent-v2": { personaDirectories: ["from-settings"] },
      }),
      "utf8",
    );

    const dirs = resolvePersonaDirectories({
      cwd,
      packagePersonasDir: packageDir,
      env: { MA2_PERSONAS_DIRS: fromEnv },
    });
    expect(dirs).toEqual([packageDir, fromEnv]);
    expect(formatPersonaDirsEnv(dirs)).toContain(packageDir);
  });
});
