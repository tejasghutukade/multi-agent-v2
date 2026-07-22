import { describe, expect, it } from "vitest";

import { parsePersonaId } from "@contracts/ids";
import { appendToPiLaunchCommand, buildPiLaunchCommand } from "./build-pi-launch-command.js";

describe("buildPiLaunchCommand", () => {
  it("passes extensions, skills, and tools verbatim from the persona", () => {
    const command = buildPiLaunchCommand({
      id: parsePersonaId("scout"),
      version: "1",
      name: "Scout",
      role: "specialist",
      description: "Explores code",
      systemPrompt: "You are a scout.",
      thinking: "medium",
      tools: ["read_file", "search_codebase"],
      skills: ["codebase-exploration"],
      extensions: ["multi-agent-v2"],
    });

    expect(command).toContain("--extension 'multi-agent-v2'");
    expect(command).toContain("--skill 'codebase-exploration'");
    expect(command).toContain("--tools read_file,search_codebase");
    expect(command).toContain("--system-prompt 'You are a scout.'");
    expect(command).toContain("--thinking medium");
    expect(command).not.toContain(".pi/");
    expect(command).not.toContain("--no-extensions");
  });

  it("isolates resources when isolateResources is true", () => {
    const command = buildPiLaunchCommand(
      {
        id: parsePersonaId("scout"),
        version: "1",
        name: "Scout",
        role: "specialist",
        description: "Explores code",
        tools: ["read", "agent_publish_result"],
        extensions: ["/abs/connector.js"],
      },
      { isolateResources: true },
    );
    expect(command.indexOf("--no-extensions")).toBeLessThan(command.indexOf("--extension"));
    expect(command).toContain("--no-skills");
    expect(command).toContain("--no-prompt-templates");
    expect(command).toContain("--extension '/abs/connector.js'");
    expect(command).toContain("--tools read,agent_publish_result");
  });

  it("appends extra system prompt text when requested", () => {
    const command = buildPiLaunchCommand(
      {
        id: parsePersonaId("scout"),
        version: "1",
        name: "Scout",
        role: "specialist",
        description: "Explores code",
        systemPrompt: "You are a scout.",
      },
      { appendSystemPrompt: "Focus on the auth module." },
    );
    expect(command).toContain("--append-system-prompt 'Focus on the auth module.'");
  });

  it("supports multiple append-system-prompt flags", () => {
    const command = buildPiLaunchCommand(
      {
        id: parsePersonaId("scout"),
        version: "1",
        name: "Scout",
        role: "specialist",
        description: "Explores code",
        systemPrompt: "Base.",
      },
      { appendSystemPrompt: ["First addendum.", "Second addendum."] },
    );
    expect(command).toContain("--append-system-prompt 'First addendum.'");
    expect(command).toContain("--append-system-prompt 'Second addendum.'");
  });

  it("omits model when set to auto", () => {
    const command = buildPiLaunchCommand({
      id: parsePersonaId("planner"),
      version: "1",
      name: "Planner",
      role: "specialist",
      description: "Plans",
      model: "auto",
    });
    expect(command).toBe("pi");
  });
});

describe("appendToPiLaunchCommand", () => {
  it("appends --append-system-prompt to an existing command", () => {
    const command = appendToPiLaunchCommand("pi --system-prompt 'Base.'", "Extra context.");
    expect(command).toBe("pi --system-prompt 'Base.' --append-system-prompt 'Extra context.'");
  });
});
