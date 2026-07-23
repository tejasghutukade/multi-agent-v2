import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parsePersonaId } from "@contracts/ids";
import { parsePersonaYaml } from "./parse-persona-yaml.js";
import { YamlPersonaManager } from "./yaml-persona-manager.js";
import { personaToLaunchConfig } from "./persona-launch-config.js";
import { parseAgentId, parseProjectId } from "@contracts/ids";

describe("parsePersonaYaml", () => {
  it("parses a minimal persona definition", () => {
    const persona = parsePersonaYaml({
      id: "scout",
      version: "1",
      name: "Scout",
      role: "specialist",
      description: "Explores code",
      tools: ["read_file"],
    });
    expect(persona.id).toBe(parsePersonaId("scout"));
    expect(persona.tools).toEqual(["read_file"]);
  });

  it("parses writer and workspacePolicy", () => {
    const persona = parsePersonaYaml({
      id: "worker",
      version: "1",
      name: "Worker",
      role: "specialist",
      description: "Writes code",
      writer: true,
      workspacePolicy: { defaultMode: "git-worktree", requiresIsolatedWorktree: true },
    });
    expect(persona.writer).toBe(true);
    expect(persona.workspacePolicy).toEqual({
      defaultMode: "git-worktree",
      requiresIsolatedWorktree: true,
    });
  });
});

describe("YamlPersonaManager", () => {
  it("loads personas from a directory of yaml files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "personas-"));
    writeFileSync(
      join(dir, "scout.yaml"),
      `id: scout
version: "1"
name: Scout
role: specialist
description: Explores code
tools:
  - read_file
`,
    );
    writeFileSync(
      join(dir, "planner.yaml"),
      `id: planner
version: "1"
name: Planner
role: specialist
description: Plans work
`,
    );

    const manager = new YamlPersonaManager(dir);
    const listed = await manager.list();
    expect(listed).toHaveLength(2);
    expect(listed.map((persona) => persona.id)).toEqual([
      parsePersonaId("planner"),
      parsePersonaId("scout"),
    ]);

    const scout = await manager.get(parsePersonaId("scout"));
    expect(scout?.name).toBe("Scout");
    expect(await manager.get(parsePersonaId("missing"))).toBeNull();
  });

  it("skips malformed yaml and still constructs the manager", async () => {
    const dir = mkdtempSync(join(tmpdir(), "personas-bad-"));
    writeFileSync(
      join(dir, "scout.yaml"),
      `id: scout
version: "1"
name: Scout
role: specialist
description: Explores code
`,
    );
    writeFileSync(
      join(dir, "bad.yaml"),
      `id: bad
version: "1"
name: Bad
role: nope
description: x
`,
    );
    const manager = new YamlPersonaManager(dir);
    const listed = await manager.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(parsePersonaId("scout"));
  });
});

describe("personaToLaunchConfig", () => {
  it("projects persona fields into ResolvedLaunchConfig", () => {
    const persona = parsePersonaYaml({
      id: "scout",
      version: "1",
      name: "Scout",
      role: "specialist",
      description: "Explores code",
      systemPrompt: "You scout.",
      tools: ["read_file"],
      extensions: ["multi-agent-v2"],
    });
    const launch = personaToLaunchConfig(persona, {
      agentId: parseAgentId("demo:scout:1"),
      projectId: parseProjectId("demo"),
      cwd: "/tmp/ws",
    });
    expect(launch.systemPrompt).toBe("You scout.");
    expect(launch.tools).toEqual(["read_file"]);
    expect(launch.extensions).toEqual(["multi-agent-v2"]);
    expect(launch.cwd).toBe("/tmp/ws");
  });
});
