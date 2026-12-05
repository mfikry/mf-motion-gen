import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const electronExe = path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
const pocMain = path.join(__dirname, "main.mjs");

if (!fs.existsSync(electronExe)) {
  console.error(`Missing Electron binary at ${electronExe}`);
  process.exit(1);
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const res = spawnSync(electronExe, [pocMain], {
  cwd: repoRoot,
  env: cleanEnv,
  encoding: "utf8",
  timeout: 120_000,
});

console.log("=== GATE 0 POC STDOUT ===");
console.log(res.stdout || "");
if (res.stderr) {
  console.log("=== GATE 0 POC STDERR ===");
  console.log(res.stderr);
}
console.log(`=== ELECTRON EXIT CODE: ${res.status} (signal=${res.signal ?? "none"}) ===`);
process.exit(res.status ?? 1);
