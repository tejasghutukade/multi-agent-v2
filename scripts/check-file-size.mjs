import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";

const HARD_LIMIT = 350;
const WARN_LIMIT = 250;
const ROOTS = ["packages", "apps"];

function collect(dir, files) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      collect(full, files);
    } else if (extname(full) === ".ts" && !entry.endsWith(".test.ts")) {
      files.push(full);
    }
  }
}

const files = [];
for (const root of ROOTS) {
  collect(root, files);
}

let failed = false;
for (const file of files) {
  const lineCount = readFileSync(file, "utf8").split("\n").length;
  if (lineCount > HARD_LIMIT) {
    console.error(`SIZE FAIL ${file}: ${lineCount} lines > hard limit ${HARD_LIMIT}`);
    failed = true;
  } else if (lineCount > WARN_LIMIT) {
    console.warn(`SIZE WARN ${file}: ${lineCount} lines > warn limit ${WARN_LIMIT}`);
  }
}

if (failed) {
  process.exit(1);
}

console.log(`sizecheck: ${files.length} source files checked (hard limit ${HARD_LIMIT}).`);
