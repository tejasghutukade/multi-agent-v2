/**
 * Copy @broker/cli dist/cli.js into this package's dist/bin/ma2-broker and
 * write a stamp so the daemon can log which build is running.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = resolve(pkgRoot, "../broker-cli/dist/cli.js");
const outDir = join(pkgRoot, "dist", "bin");
const dst = join(outDir, "ma2-broker");
const stampPath = `${dst}.stamp.json`;

const MIN_BYTES = 50_000;
const REQUIRED_MARKERS = ["#!/usr/bin/env node", "[broker] started:"];

function fail(message) {
  console.error(`copy:broker-bin: ${message}`);
  process.exit(1);
}

if (!existsSync(src)) {
  fail(`missing ${src} — build @broker/cli first (npm run build:broker-cli)`);
}

const srcStat = statSync(src);
if (srcStat.size < MIN_BYTES) {
  fail(`source too small (${srcStat.size} bytes): ${src}`);
}

const srcText = readFileSync(src, "utf8");
for (const marker of REQUIRED_MARKERS) {
  if (!srcText.includes(marker)) {
    fail(`source missing required marker ${JSON.stringify(marker)}: ${src}`);
  }
}

mkdirSync(outDir, { recursive: true });
copyFileSync(src, dst);
chmodSync(dst, 0o755);

const copied = readFileSync(dst, "utf8");
if (copied.length < MIN_BYTES) {
  fail(`copied file too small (${copied.length} bytes): ${dst}`);
}
for (const marker of REQUIRED_MARKERS) {
  if (!copied.includes(marker)) {
    fail(`copied file missing marker ${JSON.stringify(marker)}: ${dst}`);
  }
}

const builtAt = new Date().toISOString();
const stamp = {
  builtAt,
  sourcePath: src,
  sourceBytes: srcStat.size,
  sourceMtimeMs: Math.trunc(srcStat.mtimeMs),
};
writeFileSync(stampPath, `${JSON.stringify(stamp, null, 2)}\n`, "utf8");

console.log(`copy:broker-bin: ${dst} (${srcStat.size} bytes) builtAt=${builtAt}`);
