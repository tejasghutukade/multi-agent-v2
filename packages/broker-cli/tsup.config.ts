/**
 * Build config for the multi-agent-v2 broker CLI (@broker/cli).
 *
 * Produces a single self-contained ESM bundle whose `ma2-broker` bin boots a
 * broker in ANY project — no monorepo, no tsx, no tsconfig path aliases at
 * runtime. Every `@broker/*` and `@contracts/*` source is inlined (noExternal)
 * so the installed package needs no sibling `@broker/*` node_modules.
 *
 * Runtime external deps are intentionally kept out of the bundle:
 *   - `node:*` builtins (incl. `node:sqlite`, Node 22.5+ builtin — no native
 *     binary to install or bundle),
 *   - the external `pi` / `cmux` CLIs the broker spawns (resolved from the
 *     host PATH at spawn time, exactly as apps/broker does today).
 *
 * This mirrors packages/multi-agent-v2/tsup.config.ts (the extension already
 * ships this way); the broker CLI just extends the same inlining to the boot
 * entry so it is independently installable.
 */
import { defineConfig } from "tsup";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// Resolve the monorepo tsconfig so its `paths` aliases (@broker/*, @contracts/*)
// map to the local package sources during bundling. tsup converts those paths
// into esbuild aliases; combined with `noExternal` below, every @broker/* and
// @contracts/* source is inlined into the single self-contained CLI bundle.
// Resolved from this file's location so it works regardless of the CWD the
// build script is invoked from.
const tsconfig = resolve(dirname(fileURLToPath(import.meta.url)), "../../tsconfig.json");

const external = [/^node:/];
const builtAt = new Date().toISOString();

export default defineConfig({
  entry: {
    cli: "src/cli.ts",
  },
  format: ["esm"],
  target: "node22",
  platform: "node",
  outDir: "dist",
  clean: true,
  tsconfig,
  // Inline every @broker/* and @contracts/* dep so the bundle is self-contained.
  noExternal: [/^@broker\//, /^@contracts\//, "typebox"],
  external,
  sourcemap: true,
  define: {
    __MA2_BROKER_BUILT_AT__: JSON.stringify(builtAt),
  },
  // `bin` resolves to dist/cli.js; keep #! for direct execution.
  banner: { js: "#!/usr/bin/env node" },
});
