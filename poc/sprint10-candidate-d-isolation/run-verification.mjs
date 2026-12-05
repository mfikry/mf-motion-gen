import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const electronExe = path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
const scriptPath = path.join(__dirname, "verify-network-isolation.mjs");

if (!fs.existsSync(electronExe)) {
  console.error(`Missing Electron at ${electronExe}`);
  process.exit(1);
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const res = spawnSync(electronExe, [scriptPath], {
  cwd: repoRoot,
  env: cleanEnv,
  stdio: "inherit",
  timeout: 120_000,
});

process.exit(res.status ?? 1);
