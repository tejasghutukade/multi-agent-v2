/**
 * Build config for the multi-agent-v2 Pi extension package.
 *
 * Produces a self-contained bundle so the extension loads cleanly inside a real
 * Pi session (pi's extension loader does NOT resolve the repo's tsconfig `paths`
 * aliases like `@broker/*` / `@contracts/*`). All broker/contracts deps are
 * inlined (noExternal) so the built `dist/` needs no node_modules of its own.
 *
 * `@earendil-works/pi-coding-agent` is kept external — it is provided by the Pi
 * runtime that loads the extension (peerDependency).
 */
import { defineConfig } from "tsup";

const external = [
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-tui",
];

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "connector/index": "src/connector/index.ts",
  },
  format: ["esm"],
  target: "node20",
  platform: "node",
  outDir: "dist",
  clean: true,
  // No dts: pi loads the extension as runtime JS (calls the default export
  // factory); it does not consume the extension's type declarations, and
  // emitting dts for the inlined @broker/* / @contracts/* sources trips
  // tsup's rootDir/file-list checks. JS bundle is self-contained.
  sourcemap: true,
  // Inline every @broker/* and @contracts/* dep so the bundle is self-contained.
  noExternal: [/^@broker\//, /^@contracts\//, "typebox"],
  external,
  // Extension entry points export a default factory `function (pi: ExtensionAPI)`.
});
