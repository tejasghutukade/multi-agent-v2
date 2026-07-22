import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "extension/src/index.ts",
    connector: "extension/src/connector.ts",
    broker: "src/main.ts",
  },
  format: ["esm"],
  target: "node20",
  platform: "node",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  splitting: false,
  noExternal: [/^@broker\//, /^@contracts\//, /^@broker-core\//, "typebox"],
  external: [
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-tui",
  ],
});
