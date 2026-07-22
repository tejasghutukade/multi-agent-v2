import { describe, expect, it } from "vitest";

import { parseSimpleYaml } from "./parse-simple-yaml.js";

describe("parseSimpleYaml", () => {
  it("parses scalars, block strings, arrays, and nested objects", () => {
    const doc = parseSimpleYaml(`id: scout
version: "1"
description: Explores code
systemPrompt: |
  Line one
  Line two
tools:
  - read_file
  - search_codebase
communication:
  canSpawn: false
  canMessageAgents: true
`);
    expect(doc.id).toBe("scout");
    expect(doc.version).toBe("1");
    expect(doc.systemPrompt).toBe("Line one\nLine two");
    expect(doc.tools).toEqual(["read_file", "search_codebase"]);
    expect(doc.communication).toEqual({
      canSpawn: false,
      canMessageAgents: true,
    });
  });
});
