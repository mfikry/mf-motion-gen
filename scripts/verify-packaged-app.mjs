import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const exePath = path.join(repoRoot, "release", "win-unpacked", "MF Motion Gen.exe");
if (!fs.existsSync(exePath)) {
  console.error(`Packaged executable not found at "${exePath}". Run "npm run package:win" first.`);
  process.exit(1);
}

const cleanSandboxRoot = path.join(repoRoot, "tmp", "clean-machine-sim");
const cleanHome = path.join(cleanSandboxRoot, "home");
const cleanAppData = path.join(cleanSandboxRoot, "appdata-roaming");
const cleanLocalAppData = path.join(cleanSandboxRoot, "appdata-local");
const cleanCwd = path.join(cleanSandboxRoot, "cwd");
const cleanTemp = path.join(cleanSandboxRoot, "temp");

fs.rmSync(cleanSandboxRoot, { recursive: true, force: true });
for (const d of [cleanHome, cleanAppData, cleanLocalAppData, cleanCwd, cleanTemp]) {
  fs.mkdirSync(d, { recursive: true });
}

const e2eScript = path.join(repoRoot, "tests", "e2e", "packagedCleanMachineVerification.mjs");
const cleanPath = (process.env.PATH || "C:\\Windows\\system32;C:\\Windows")
  .split(";")
  .filter((entry) => {
    const low = entry.toLowerCase();
    return low && !low.includes("chocolatey") && !low.includes("ffmpeg");
  })
  .join(";");

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.HYPERFRAMES_FFMPEG_PATH;
delete env.HYPERFRAMES_FFPROBE_PATH;
delete env.MF_CHROME_PATH;
delete env.MF_RESOURCES_PATH;
env.PATH = cleanPath;
env.HOME = cleanHome;
env.APPDATA = cleanAppData;
env.LOCALAPPDATA = cleanLocalAppData;
env.TEMP = cleanTemp;
env.TMP = cleanTemp;
env.MF_E2E_SCRIPT = e2eScript;
env.MF_HEADLESS_WINDOW = "1";
env.MF_PACKAGED_WORK_ROOT = cleanTemp;

const logFile = path.join(cleanSandboxRoot, "electron-runtime.log");
const res = spawnSync(exePath, [], {
  cwd: cleanCwd,
  env,
  encoding: "utf8",
  timeout: 240000,
});

if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
console.log("EXIT_STATUS:", res.status, "ERROR:", res.error ?? null);

process.exit(res.status ?? 1);
