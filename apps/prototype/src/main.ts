import { startPrototypeServer } from "./prototype-server.js";
import { createPrototypeComposition } from "./composition.js";
import { resolvePrototypeConfig } from "./config.js";

async function main(): Promise<void> {
  const config = resolvePrototypeConfig();
  const root = createPrototypeComposition(config);
  const endpoint = await startPrototypeServer(root);

  const shutdown = async (signal: string) => {
    console.log(`[prototype] received ${signal}, shutting down...`);
    await endpoint.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGHUP", () => void shutdown("SIGHUP"));
}

main().catch((error) => {
  console.error("[prototype] fatal:", error);
  process.exit(1);
});
