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

for (const cfg of [
  { mode: "default", args: ["--mode=default"] },
  { mode: "dns-prefetch-disable", args: ["--mode=dns-prefetch-disable"] },
  { mode: "cli-dns-prefetch-disable", args: ["--mode=cli-dns-prefetch-disable", "--dns-prefetch-disable"] },
]) {
  console.log(`\n========== RUNNING MODE: ${cfg.mode} ==========`);
  const res = spawnSync(electronExe, [pocMain, ...cfg.args], {
    cwd: repoRoot,
    env: cleanEnv,
    encoding: "utf8",
    timeout: 120_000,
  });
  console.log(res.stdout || "");
  if (res.stderr) {
    console.log(`=== STDERR (${cfg.mode}) ===`);
    console.log(res.stderr);
  }
  console.log(`=== EXIT CODE (${cfg.mode}): ${res.status} (signal=${res.signal ?? "none"}) ===`);

  const runDir = path.join(__dirname, `.run-${cfg.mode}`);
  fs.rmSync(runDir, { recursive: true, force: true });

  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}
