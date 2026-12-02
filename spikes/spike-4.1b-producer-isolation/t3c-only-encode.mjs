import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const pocRoot = path.join(repoRoot, "poc", "hyperframes-spike");
const artifactsDir = path.join(__dirname, "artifacts");
const workRoot = path.join(__dirname, "work", "t3-t4");

const electronExe = path.join(__dirname, "node_modules", "electron", "dist", "electron.exe");
const mainCjs = path.join(__dirname, "electron-host", "main.cjs");

const t3cStage = path.join(workRoot, "stage-t3-c-4s");
fs.mkdirSync(path.join(t3cStage, "assets"), { recursive: true });
fs.copyFileSync(path.join(pocRoot, "assets", "gsap.min.js"), path.join(t3cStage, "assets", "gsap.min.js"));
let html = fs.readFileSync(path.join(pocRoot, "compositions", "transparent_alpha_test.html"), "utf8");
html = html.replace(/\.\.\/assets\/gsap\.min\.js/g, "./assets/gsap.min.js");
fs.writeFileSync(path.join(t3cStage, "index.html"), html);

const rawOut = path.join(artifactsDir, "t3", "t3c_discrete_raw.json");
const cfgPath = path.join(workRoot, "t3c_only_config.json");
fs.writeFileSync(
  cfgPath,
  JSON.stringify({
    onlyT3c: true,
    stages: { t3c_4s: t3cStage },
    outT3: path.join(artifactsDir, "t3"),
    resultJsonPath: rawOut,
  })
);

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;
cleanEnv.MF_T3T4_CONFIG = cfgPath;

const res = spawnSync(electronExe, [mainCjs], {
  env: cleanEnv,
  encoding: "utf8",
  timeout: 120000,
  maxBuffer: 16 * 1024 * 1024,
});

if (!fs.existsSync(rawOut)) {
  throw new Error(`T3c discrete failed status=${res.status}: ${res.stderr}`);
}
const data = JSON.parse(fs.readFileSync(rawOut, "utf8"));
const reportPath = path.join(artifactsDir, "t3", "t3_cancel_report.json");
const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
report.results.phaseC_encode_discrete_workers2 = data.t3cDiscrete;
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log("T3c discrete:", JSON.stringify({
  trigger: data.t3cDiscrete?.cancelTriggerStage,
  seenStages: data.t3cDiscrete?.seenStages,
  result: data.t3cDiscrete?.result,
  orphans: data.t3cDiscrete?.orphansAfterCancel?.length,
  txState: data.t3cDiscrete?.txState,
  workerAlive: data.t3cDiscrete?.workerAliveAfterCancel,
}, null, 2));
