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

function ffprobeJson(filePath) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", filePath],
    { encoding: "utf8" }
  );
  if (res.status !== 0) return { error: res.stderr };
  return JSON.parse(res.stdout);
}

function stageLongComposition(stageDir) {
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(path.join(pocRoot, "assets", "gsap.min.js"), path.join(stageDir, "assets", "gsap.min.js"));
  let html = fs.readFileSync(path.join(pocRoot, "compositions", "round2", "breaking_news_localized.html"), "utf8");
  html = html.replace(/\.\.\/\.\.\/assets\/gsap\.min\.js/g, "./assets/gsap.min.js");
  fs.writeFileSync(path.join(stageDir, "index.html"), html);
}

function stageShortComposition(stageDir, durationSec) {
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(path.join(pocRoot, "assets", "gsap.min.js"), path.join(stageDir, "assets", "gsap.min.js"));
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><style>
html,body{margin:0;width:1920px;height:1080px;background:#081226;overflow:hidden}
#box{position:absolute;left:100px;top:400px;width:240px;height:240px;background:#38bdf8}
</style></head>
<body>
  <div id="root" data-start="0" data-duration="${durationSec}" style="width:1920px;height:1080px;position:relative">
    <div id="box"></div>
  </div>
  <script src="./assets/gsap.min.js"></script>
  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });
    tl.to("#box", { x: 1400, rotation: 180, duration: ${durationSec}, ease: "none" }, 0);
    window.__timelines.main = tl;
  </script>
</body>
</html>`;
  fs.writeFileSync(path.join(stageDir, "index.html"), html);
}

async function main() {
  const outT3 = path.join(artifactsDir, "t3");
  const outT4 = path.join(artifactsDir, "t4");
  fs.mkdirSync(outT3, { recursive: true });
  fs.mkdirSync(outT4, { recursive: true });
  fs.mkdirSync(workRoot, { recursive: true });

  const stages = {
    t3a: path.join(workRoot, "stage-t3-a"),
    t3b: path.join(workRoot, "stage-t3-b"),
    t3c: path.join(workRoot, "stage-t3-c"),
    t4_2a: path.join(workRoot, "stage-t4-2a"),
    t4_2b: path.join(workRoot, "stage-t4-2b"),
    t4_3: path.join(workRoot, "stage-t4-3"),
    t4_4a: path.join(workRoot, "stage-t4-4a"),
    t4_4b: path.join(workRoot, "stage-t4-4b"),
    t4_rec: path.join(workRoot, "stage-t4-rec"),
  };

  stageLongComposition(stages.t3a);
  stageLongComposition(stages.t3b);
  stageLongComposition(stages.t3c);
  stageLongComposition(stages.t4_2a);
  stageLongComposition(stages.t4_2b);
  stageLongComposition(stages.t4_3);
  stageLongComposition(stages.t4_4a);
  stageLongComposition(stages.t4_4b);
  stageShortComposition(stages.t4_rec, 2);

  const rawResultPath = path.join(artifactsDir, "t4", "electron_raw_t3_t4.json");
  const cfgPath = path.join(workRoot, "t3t4_config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      stages,
      outT3,
      outT4,
      resultJsonPath: rawResultPath,
    })
  );

  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  cleanEnv.MF_T3T4_CONFIG = cfgPath;

  const t0 = Date.now();
  const res = spawnSync(electronExe, [mainCjs], {
    env: cleanEnv,
    encoding: "utf8",
    timeout: 360000,
    maxBuffer: 16 * 1024 * 1024,
  });

  if (!fs.existsSync(rawResultPath)) {
    throw new Error(`Electron harness failed (status=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  }

  const raw = JSON.parse(fs.readFileSync(rawResultPath, "utf8"));

  // Probe recovery MP4
  const recoveryMp4 = path.join(outT4, "recovery_out.mp4");
  let recoveryProbe = null;
  if (fs.existsSync(recoveryMp4)) {
    const p = ffprobeJson(recoveryMp4);
    const vs = (p.streams || []).find((s) => s.codec_type === "video") || {};
    recoveryProbe = {
      codec: vs.codec_name,
      width: vs.width,
      height: vs.height,
      duration: Number(p.format?.duration || 0),
      nb_frames: Number(vs.nb_frames || 0),
    };
  }

  const t3Report = {
    track: "4.1B-T3",
    engineVersion: "0.9.93",
    electronVersion: raw.t3?.workerReadyInfo?.electronVersion || null,
    workerNodeVersion: raw.t3?.workerReadyInfo?.nodeVersion || null,
    results: raw.t3,
  };
  const t4Report = {
    track: "4.1B-T4",
    engineVersion: "0.9.93",
    totalHarnessWallMs: Date.now() - t0,
    electronExitStatus: res.status,
    results: raw.t4,
    recoveryProbe,
  };

  fs.writeFileSync(path.join(outT3, "t3_cancel_report.json"), JSON.stringify(t3Report, null, 2));
  fs.writeFileSync(path.join(outT4, "t4_isolation_report.json"), JSON.stringify(t4Report, null, 2));

  console.log("=== 4.1B-T3 & 4.1B-T4 COMPLETE ===");
  console.log("T3_A:", raw.t3?.phaseA_compileOrStart?.result?.name, raw.t3?.phaseA_compileOrStart?.orphansAfterCancel?.length);
  console.log("T3_B:", raw.t3?.phaseB_midCapture?.result?.name, raw.t3?.phaseB_midCapture?.orphansAfterCancel?.length);
  console.log("T3_C:", raw.t3?.phaseC_encode?.cancelTriggerStage, raw.t3?.phaseC_encode?.result?.name || raw.t3?.phaseC_encode?.result?.status, raw.t3?.phaseC_encode?.orphansAfterCancel?.length);
  console.log("T4_2A orphans:", raw.t4?.scenario2a_workerCrashAbort?.survivingOrphansImmediatelyAfterEvent?.length);
  console.log("T4_2B orphans:", raw.t4?.scenario2b_taskkillWorkerOnlyWithoutTree?.survivingOrphansImmediatelyAfterEvent?.length);
  console.log("T4_4A utility.kill orphans:", raw.t4?.scenario4a_utilityProcessKillOnly?.survivingOrphansImmediatelyAfterEvent?.length);
  console.log("T4_4B utility+tree orphans:", raw.t4?.scenario4b_utilityProcessKillWithTreeCleanup?.orphansAfterExplicitTreeCleanup?.length);
  console.log("T4 Recovery:", raw.t4?.recoveryJob?.result?.outcome || raw.t4?.recoveryJob?.result?.status, JSON.stringify(recoveryProbe));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
