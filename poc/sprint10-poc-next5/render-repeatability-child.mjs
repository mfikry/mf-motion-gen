import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";

import { registerCustomSchemes } from "../../dist/main/security/assetProtocolHandler.js";
import { RenderCoordinator } from "../../dist/main/render/renderCoordinator.js";
import { RenderWorkerHost } from "../../dist/main/render/renderWorkerHost.js";
import { PINNED_RUNTIME } from "../../dist/shared/renderContracts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const getArg = (prefix) => (process.argv.find((a) => a.startsWith(prefix)) ?? "").slice(prefix.length);
const hasFlag = (flag) => process.argv.includes(flag);
const trialId = getArg("--trial=") || "trial";
const trialDir = path.resolve(getArg("--dir="));
const outMp4 = path.resolve(getArg("--out="));
const ruleArg = getArg("--rule=");
const traceMode = hasFlag("--trace");
const loadWinMode = hasFlag("--loadwin");

fs.mkdirSync(path.join(trialDir, "ud"), { recursive: true });
fs.mkdirSync(path.join(trialDir, "tmp"), { recursive: true });
app.setPath("userData", path.join(trialDir, "ud"));
app.setPath("temp", path.join(trialDir, "tmp"));
app.disableHardwareAcceleration();

if (ruleArg) {
  app.commandLine.appendSwitch("host-resolver-rules", ruleArg);
}

registerCustomSchemes();

async function run() {
  const stageDir = path.join(trialDir, "render-stage");
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
    path.join(stageDir, "assets", "gsap.min.js")
  );
  // Exact identical composition HTML, resolution, fps, and GSAP timeline as run1
  fs.writeFileSync(
    path.join(stageDir, "index.html"),
    `<!doctype html><html><head><meta charset="UTF-8"/><script src="./assets/gsap.min.js"></script></head>
     <body style="margin:0;width:320px;height:180px;background:#091326;overflow:hidden;">
       <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="320" data-height="180" data-fps="30">
         <div id="box" style="width:40px;height:40px;background:#22d3ee;"></div>
       </div>
       <script>
         window.__timelines = { main: gsap.timeline({ paused: true }).to("#box", { x: 200, duration: 0.5, ease: "none" }, 0) };
       </script>
     </body></html>`
  );

  // Keep minimal headless window (matches app startup context)
  const win = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { sandbox: true, contextIsolation: true } });
  if (loadWinMode) {
    await win.loadFile(path.join(repoRoot, "src", "renderer", "index.html")).catch((e) => console.error("loadFile err:", e));
  }

  const workerHost = traceMode
    ? new RenderWorkerHost({ workerEntryPath: path.join(__dirname, "worker-trace.mjs") })
    : undefined;
  const coordinator = new RenderCoordinator(workerHost);
  const diagnostics = [];
  const progressStages = [];

  const outcome = await coordinator.render(
    {
      jobId: `rep-${trialId}-${process.pid}`,
      stageDir,
      entryFile: "index.html",
      outputPath: outMp4,
      format: "mp4",
      quality: "standard",
      fps: { num: 30, den: 1 },
      sourceMode: "working_copy",
      strictness: "strict",
    },
    {
      onProgress: (ev) => {
        progressStages.push({
          stageCode: ev.stageCode,
          framesRendered: ev.framesRendered,
          totalFrames: ev.totalFrames,
          ts: ev.timestampMs,
        });
      },
      onDiagnostic: (sig) => {
        diagnostics.push({
          event: sig.event,
          level: sig.level,
          stage: sig.stage ?? null,
          message: sig.message,
          metadata: sig.metadata ?? null,
        });
      },
    }
  );

  await coordinator.shutdown();
  win.close();

  const report = {
    trialId,
    electronPid: process.pid,
    a3Rule: ruleArg || null,
    hasHostResolverRulesSwitch: app.commandLine.hasSwitch("host-resolver-rules"),
    pinnedRuntime: PINNED_RUNTIME,
    preflightOk: outcome.preflight.ok,
    mp4Exists: fs.existsSync(outMp4),
    mp4Bytes: fs.existsSync(outMp4) ? fs.statSync(outMp4).size : 0,
    execution: {
      result: outcome.execution.result,
      workerPid: outcome.execution.workerPid,
      trackedChildPids: outcome.execution.trackedChildPids,
      cleanupActions: outcome.execution.cleanupActions,
      survivingOrphans: outcome.execution.survivingOrphans,
      workerExitCode: outcome.execution.workerExitCode,
      watchdogReason: outcome.execution.watchdogReason,
      stderrTail: outcome.execution.stderrTail,
      ffmpegStderrTail: outcome.execution.ffmpegStderrTail,
      stageHistory: outcome.execution.stageHistory,
    },
    diagnostics,
    progressCount: progressStages.length,
  };

  console.log("REPEAT_JSON_BEGIN");
  console.log(JSON.stringify(report, null, 2));
  console.log("REPEAT_JSON_END");
}

app.whenReady()
  .then(run)
  .then(() => app.exit(0))
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
