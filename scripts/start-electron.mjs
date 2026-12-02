import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const electronExe =
  process.platform === "win32"
    ? path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe")
    : path.join(repoRoot, "node_modules", "electron", "dist", "electron");
const mainEntry = path.join(repoRoot, "dist", "main", "index.js");

if (!fs.existsSync(mainEntry)) {
  console.error(`[MF Motion Gen] Build output not found: ${mainEntry}`);
  console.error("[MF Motion Gen] Run 'npm run build' first, then retry 'npm start'.");
  process.exit(1);
}

if (!fs.existsSync(electronExe)) {
  console.error(`[MF Motion Gen] Local Electron binary not found: ${electronExe}`);
  console.error("[MF Motion Gen] Run 'npm install' to install project dependencies.");
  process.exit(1);
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;
delete cleanEnv.MF_E2E_SCRIPT;
delete cleanEnv.MF_SMOKE_REQUEST_JSON;

const child = spawn(electronExe, [mainEntry, ...process.argv.slice(2)], {
  cwd: repoRoot,
  env: cleanEnv,
  stdio: "inherit",
});

const forwardSignal = (sig) => {
  if (!child.killed) {
    try {
      child.kill(sig);
    } catch {
      // Child already exiting
    }
  }
};

process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));

child.on("error", (err) => {
  console.error(`[MF Motion Gen] Failed to launch Electron: ${err.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
