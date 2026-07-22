import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveBrokerBin } from "./resolve-broker-bin.js";

describe("resolveBrokerBin", () => {
  let prevBrokerBin: string | undefined;
  let projectRoot: string;
  let packageRoot: string;

  beforeEach(() => {
    prevBrokerBin = process.env.MA2_BROKER_BIN;
    delete process.env.MA2_BROKER_BIN;
    projectRoot = mkdtempSync(join(tmpdir(), "ma2-proj-"));
    packageRoot = mkdtempSync(join(tmpdir(), "ma2-ext-"));
  });

  afterEach(() => {
    if (prevBrokerBin === undefined) delete process.env.MA2_BROKER_BIN;
    else process.env.MA2_BROKER_BIN = prevBrokerBin;
  });

  it("prefers MA2_BROKER_BIN over bundled and project bins", () => {
    const override = join(projectRoot, "custom-ma2-broker");
    writeFileSync(override, "#!/usr/bin/env node\n");
    process.env.MA2_BROKER_BIN = override;

    const bundledDir = join(packageRoot, "dist", "bin");
    mkdirSync(bundledDir, { recursive: true });
    writeFileSync(join(bundledDir, "ma2-broker"), "#!/usr/bin/env node\n// bundled\n");

    const projBin = join(projectRoot, "node_modules", ".bin");
    mkdirSync(projBin, { recursive: true });
    writeFileSync(join(projBin, "ma2-broker"), "#!/usr/bin/env node\n// project\n");

    const resolved = resolveBrokerBin(projectRoot, {
      env: process.env,
      packageRoot,
    });
    expect(resolved.command).toBe(override);
    expect(resolved.devFallback).toBe(false);
  });

  it("prefers bundled dist/bin over project node_modules/.bin", () => {
    const bundledDir = join(packageRoot, "dist", "bin");
    mkdirSync(bundledDir, { recursive: true });
    const bundled = join(bundledDir, "ma2-broker");
    writeFileSync(bundled, "#!/usr/bin/env node\n// bundled\n");

    const projBin = join(projectRoot, "node_modules", ".bin");
    mkdirSync(projBin, { recursive: true });
    writeFileSync(join(projBin, "ma2-broker"), "#!/usr/bin/env node\n// stale project\n");

    const resolved = resolveBrokerBin(projectRoot, {
      env: process.env,
      packageRoot,
    });
    expect(resolved.command).toBe(bundled);
    expect(resolved.devFallback).toBe(false);
  });

  it("falls back to project node_modules/.bin when bundled is missing", () => {
    const projBin = join(projectRoot, "node_modules", ".bin");
    mkdirSync(projBin, { recursive: true });
    const projectBin = join(projBin, "ma2-broker");
    writeFileSync(projectBin, "#!/usr/bin/env node\n// project\n");

    const resolved = resolveBrokerBin(projectRoot, {
      env: process.env,
      packageRoot,
    });
    expect(resolved.command).toBe(projectBin);
  });
});
