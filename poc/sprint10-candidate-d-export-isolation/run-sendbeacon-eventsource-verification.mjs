import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const electronExe = path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
const scriptPath = path.join(__dirname, "verify-sendbeacon-eventsource.mjs");

if (!fs.existsSync(electronExe)) {
  console.error(`Missing Electron binary at ${electronExe}`);
  process.exit(1);
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const res = spawnSync(electronExe, [scriptPath], {
  cwd: repoRoot,
  env: cleanEnv,
  stdio: "inherit",
  timeout: 180_000,
});

for (const entry of fs.readdirSync(__dirname, { withFileTypes: true })) {
  if (entry.isDirectory() && entry.name.startsWith(".run-sb-es-")) {
    fs.rmSync(path.join(__dirname, entry.name), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
}

process.exit(res.status ?? 1);
