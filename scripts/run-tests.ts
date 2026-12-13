import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

let mirrored = false;
const dirs: string[] = [];
for (const arg of args) {
  if (arg === "--mirrored") {
    mirrored = true;
  } else {
    dirs.push(arg);
  }
}

const targetDirs = dirs.length > 0 ? dirs : ["tests/unit", "tests/integration"];
const testFiles: string[] = [];
for (const rel of targetDirs) {
  const abs = path.resolve(rootDir, rel);
  if (!fs.existsSync(abs)) continue;
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    testFiles.push(abs);
  } else {
    for (const entry of fs.readdirSync(abs).sort()) {
      if (entry.endsWith(".test.ts")) {
        testFiles.push(path.join(abs, entry));
      }
    }
  }
}

if (testFiles.length === 0) {
  console.error("No test files found.");
  process.exit(1);
}

const env: NodeJS.ProcessEnv = { ...process.env };
if (mirrored) {
  env.NODE_CTYPES_NO_EXTERNAL_BUFFERS = "1";
}

const res = spawnSync(process.execPath, ["--test", ...testFiles], {
  cwd: rootDir,
  env,
  stdio: "inherit",
});

process.exit(res.status ?? 1);
