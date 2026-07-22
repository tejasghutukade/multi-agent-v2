/**
 * Copy package personas/*.yaml into dist/personas so `pi install` (which
 * copies dist/) still ships writer/scout/etc. YAML for broker seed.
 */
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(pkgRoot, "personas");
const dst = join(pkgRoot, "dist", "personas");

if (!existsSync(src)) {
  console.error(`copy:personas: missing ${src}`);
  process.exit(1);
}

mkdirSync(dst, { recursive: true });
cpSync(src, dst, { recursive: true });
const files = readdirSync(dst).filter((f) => f.endsWith(".yaml"));
if (files.length === 0) {
  console.error(`copy:personas: no yaml files copied to ${dst}`);
  process.exit(1);
}
console.log(`copy:personas: ${dst} (${files.join(", ")})`);
