import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveConnectorExtensionPath } from "./resolve-connector-extension-path.js";

describe("resolveConnectorExtensionPath", () => {
  let prevConnectorExt: string | undefined;
  let packageRoot: string;

  beforeEach(() => {
    prevConnectorExt = process.env.MA2_CONNECTOR_EXT;
    delete process.env.MA2_CONNECTOR_EXT;
    packageRoot = mkdtempSync(join(tmpdir(), "ma2-connector-"));
  });

  afterEach(() => {
    if (prevConnectorExt === undefined) delete process.env.MA2_CONNECTOR_EXT;
    else process.env.MA2_CONNECTOR_EXT = prevConnectorExt;
  });

  it("prefers MA2_CONNECTOR_EXT when the path exists", () => {
    const envPath = join(packageRoot, "custom-connector.js");
    writeFileSync(envPath, "// connector");
    process.env.MA2_CONNECTOR_EXT = envPath;

    const built = join(packageRoot, "dist", "connector");
    mkdirSync(built, { recursive: true });
    writeFileSync(join(built, "index.js"), "// built");

    expect(resolveConnectorExtensionPath(packageRoot)).toBe(envPath);
  });

  it("returns package dist/connector/index.js when env is unset", () => {
    const built = join(packageRoot, "dist", "connector");
    mkdirSync(built, { recursive: true });
    const connectorFile = join(built, "index.js");
    writeFileSync(connectorFile, "// built");

    expect(resolveConnectorExtensionPath(packageRoot)).toBe(connectorFile);
  });

  it("returns undefined when neither env nor built connector exists", () => {
    expect(resolveConnectorExtensionPath(packageRoot)).toBeUndefined();
  });

  it("ignores MA2_CONNECTOR_EXT when the path is missing and falls back to built", () => {
    process.env.MA2_CONNECTOR_EXT = join(packageRoot, "missing.js");
    const built = join(packageRoot, "dist", "connector");
    mkdirSync(built, { recursive: true });
    const connectorFile = join(built, "index.js");
    writeFileSync(connectorFile, "// built");

    expect(resolveConnectorExtensionPath(packageRoot)).toBe(connectorFile);
  });
});
