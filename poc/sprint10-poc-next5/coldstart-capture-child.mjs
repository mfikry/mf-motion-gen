import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, crashReporter } from "electron";

import { registerCustomSchemes } from "../../dist/main/security/assetProtocolHandler.js";
import { RenderCoordinator } from "../../dist/main/render/renderCoordinator.js";
import { RenderWorkerHost } from "../../dist/main/render/renderWorkerHost.js";
import { PINNED_RUNTIME } from "../../dist/shared/renderContracts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const getArg = (prefix) => (process.argv.find((a) => a.startsWith(prefix)) ?? "").slice(prefix.length);
const cond = getArg("--cond=") || "a3"; // "a3" | "baseline"
const trialId = getArg("--trial=") || `${cond}-1`;
const trialDir = path.resolve(getArg("--dir="));
const outMp4 = path.resolve(getArg("--out="));

const crashDumpsDir = path.join(trialDir, "crashDumps");
fs.mkdirSync(path.join(trialDir, "ud"), { recursive: true });
fs.mkdirSync(path.join(trialDir, "tmp"), { recursive: true });
fs.mkdirSync(crashDumpsDir, { recursive: true });

app.setPath("userData", path.join(trialDir, "ud"));
app.setPath("temp", path.join(trialDir, "tmp"));
app.setPath("crashDumps", crashDumpsDir);
app.disableHardwareAcceleration();

// Built-in Electron Crashpad local minidump collection (upload disabled, no OS modification)
let crashReporterStarted = false;
let crashReporterError = null;
try {
  crashReporter.start({
    productName: "mf-motion-gen-poc",
    uploadToServer: false,
    compress: false,
    globalExtra: { trialId, cond },
  });
  crashReporterStarted = true;
} catch (err) {
  crashReporterError = String(err?.message || err);
}

if (cond === "a3") {
  app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1");
}

registerCustomSchemes();

const t0Ms = Date.now();
const timeline = [];
function mark(event, extra = null) {
  timeline.push({
    tPlusMs: Date.now() - t0Ms,
    tsIso: new Date().toISOString(),
    event,
    ...(extra ? { extra } : {}),
  });
}

function summarizeMetrics() {
  return app.getAppMetrics().map((m) => ({
    pid: m.pid,
    type: m.type,
    name: m.name ?? null,
    serviceName: m.serviceName ?? null,
    sandboxed: m.sandboxed ?? null,
  }));
}

function findNetworkServices(metrics) {
  return metrics.filter((m) => /network/i.test(`${m.type} ${m.name ?? ""} ${m.serviceName ?? ""}`));
}

function captureLiveWorkerMinidumpSync(pid, dumpOutPath) {
  if (!pid || !Number.isInteger(pid)) return { attempted: false, reason: "no_pid" };
  // Uses standard Windows system DbgHelp.dll!MiniDumpWriteDump on owned child process (no tool install / no Registry change)
  const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
public class MiniDumpUtil {
  [DllImport("dbghelp.dll", SetLastError = true)]
  public static extern bool MiniDumpWriteDump(IntPtr hProcess, uint ProcessId, SafeHandle hFile, uint DumpType, IntPtr ExceptionParam, IntPtr UserStreamParam, IntPtr CallbackParam);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);
}
"@
$hProc = [MiniDumpUtil]::OpenProcess(0x001F0FFF, $false, [uint32]${pid})
if ($hProc -eq [IntPtr]::Zero) { throw "OpenProcess failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
try {
  $fs = [System.IO.File]::Create('${dumpOutPath.replace(/'/g, "''")}')
  try {
    # MiniDumpNormal (0) | MiniDumpWithHandleData (4) | MiniDumpWithThreadInfo (0x1000)
    $ok = [MiniDumpUtil]::MiniDumpWriteDump($hProc, [uint32]${pid}, $fs.SafeFileHandle, 0x1004, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)
    if (-not $ok) { throw "MiniDumpWriteDump failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
  } finally {
    $fs.Close()
  }
} finally {
  [MiniDumpUtil]::CloseHandle($hProc) | Out-Null
}
`;
  try {
    execFileSync("powershell", ["-NoProfile", "-Command", ps], { stdio: "pipe", timeout: 10_000 });
    const sizeBytes = fs.existsSync(dumpOutPath) ? fs.statSync(dumpOutPath).size : 0;
    return { attempted: true, ok: sizeBytes > 0, pid, dumpPath: dumpOutPath, sizeBytes };
  } catch (e) {
    return { attempted: true, ok: false, pid, dumpPath: dumpOutPath, error: String(e?.message || e) };
  }
}

const childProcessGoneEvents = [];
app.on("window-all-closed", (e) => e.preventDefault());
app.on("child-process-gone", (_ev, details) => {
  const rec = {
    tPlusMs: Date.now() - t0Ms,
    tsIso: new Date().toISOString(),
    type: details.type,
    reason: details.reason,
    exitCode: details.exitCode,
    serviceName: details.serviceName ?? null,
    name: details.name ?? null,
    metricsSnapshot: summarizeMetrics(),
  };
  childProcessGoneEvents.push(rec);
  mark("child_process_gone", { type: details.type, reason: details.reason, exitCode: details.exitCode, serviceName: details.serviceName ?? null });
});

async function run() {
  mark("app_ready", {
    electronPid: process.pid,
    a3Switch: app.commandLine.hasSwitch("host-resolver-rules") ? app.commandLine.getSwitchValue("host-resolver-rules") : null,
  });

  const stageDir = path.join(trialDir, "render-stage");
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
    path.join(stageDir, "assets", "gsap.min.js")
  );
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

  const metricsBeforeWindow = summarizeMetrics();
  mark("metrics_before_window", { networkServices: findNetworkServices(metricsBeforeWindow) });

  // Match minimal cold-start BrowserWindow + immediate coordinator.render() from task-9268
  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { sandbox: true, contextIsolation: true },
  });

  const metricsBeforeRender = summarizeMetrics();
  const networkServicesBefore = findNetworkServices(metricsBeforeRender);
  mark("metrics_before_render", { networkServices: networkServicesBefore });

  const workerHost = new RenderWorkerHost();
  const heartbeatPongs = [];
  const pingScheduleObservations = [];
  const trackedChildrenDetailed = [];
  const workerInternalErrors = [];
  let watchdogLiveDump = null;
  let lastObservedWorkerPid = null;

  // Passive observer on RenderWorkerHost message/ping callbacks (zero artificial sleep)
  const origHandle = workerHost.handleWorkerMessage.bind(workerHost);
  workerHost.handleWorkerMessage = function patchedHandle(msg) {
    if (msg && typeof msg === "object") {
      if (msg.type === "ready") {
        lastObservedWorkerPid = msg.pid ?? lastObservedWorkerPid;
        mark("ipc_worker_ready_msg", { workerPid: msg.pid ?? null });
      } else if (msg.type === "pong") {
        heartbeatPongs.push({
          seq: msg.seq,
          stage: msg.stage ?? null,
          eventLoopLagMs: msg.eventLoopLagMs ?? null,
          tPlusMs: Date.now() - t0Ms,
          tsIso: new Date().toISOString(),
        });
        mark("heartbeat_pong", { seq: msg.seq, stage: msg.stage ?? null, lagMs: msg.eventLoopLagMs ?? null });
      } else if (msg.type === "childProcessTracked") {
        trackedChildrenDetailed.push({
          childPid: msg.childPid,
          command: msg.command ?? null,
          tPlusMs: Date.now() - t0Ms,
          tsIso: new Date().toISOString(),
        });
        mark("child_process_tracked", { pid: msg.childPid, commandHead: String(msg.command || "").slice(0, 80) });
      } else if (msg.type === "workerInternalError") {
        workerInternalErrors.push({ message: msg.message, stack: msg.stack ?? null, tsIso: new Date().toISOString() });
        mark("worker_internal_error", { message: msg.message });
      }
    }
    return origHandle(msg);
  };

  // Observe outbound ping timestamps passively
  const origStartHb = workerHost.startHeartbeatMonitor.bind(workerHost);
  workerHost.startHeartbeatMonitor = function patchedStartHb() {
    const res = origStartHb();
    const port = workerHost.port;
    if (port && !port.__pocWrappedPost) {
      port.__pocWrappedPost = true;
      const origPost = port.postMessage.bind(port);
      port.postMessage = function wrappedPost(msg, ...rest) {
        if (msg && msg.type === "ping") {
          pingScheduleObservations.push({ seq: msg.seq, tPlusMs: Date.now() - t0Ms, sentAtIso: new Date().toISOString() });
        } else if (msg && msg.type === "startRender") {
          mark("ipc_start_render_sent", { jobId: msg.request?.jobId ?? null });
        }
        return origPost(msg, ...rest);
      };
    }
    return res;
  };

  const coordinator = new RenderCoordinator(workerHost);
  const diagnostics = [];
  const progressStages = [];
  let preflightResult = null;
  let caughtException = null;
  let outcome = null;

  try {
    outcome = await coordinator.render(
      {
        jobId: `cs-${trialId}-${process.pid}`,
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
        onPreflight: (pf) => {
          preflightResult = { ok: pf.ok, errorCount: pf.errors?.length ?? 0 };
          mark("hook_on_preflight", preflightResult);
        },
        onProgress: (ev) => {
          progressStages.push({
            stageCode: ev.stageCode,
            framesRendered: ev.framesRendered,
            totalFrames: ev.totalFrames,
            tPlusMs: Date.now() - t0Ms,
          });
        },
        onDiagnostic: (sig) => {
          if (sig.event === "worker_spawned" && sig.metadata?.workerPid) {
            lastObservedWorkerPid = Number(sig.metadata.workerPid);
          }
          diagnostics.push({
            event: sig.event,
            level: sig.level,
            stage: sig.stage ?? null,
            message: sig.message,
            metadata: sig.metadata ?? null,
            tPlusMs: Date.now() - t0Ms,
            tsIso: new Date().toISOString(),
          });
          mark(`diag_${sig.event}`, { stage: sig.stage ?? null, msg: sig.message });

          // Capture live worker dump BEFORE forceTerminateForWatchdog kills workerPid
          if (sig.event === "watchdog_timeout" && lastObservedWorkerPid && !watchdogLiveDump) {
            const dumpFile = path.join(trialDir, `worker-watchdog-${lastObservedWorkerPid}.dmp`);
            watchdogLiveDump = captureLiveWorkerMinidumpSync(lastObservedWorkerPid, dumpFile);
            mark("watchdog_live_dump", watchdogLiveDump);
          }
        },
      }
    );
  } catch (err) {
    caughtException = {
      name: err?.name || "Error",
      message: String(err?.message || err),
      stack: err?.stack ? String(err.stack).slice(0, 1500) : null,
      workerHostPid: workerHost.pid ?? workerHost.child?.pid ?? null,
      workerHostLastStderrTail: workerHost.lastStderrTail || null,
    };
    mark("render_threw_exception", { name: caughtException.name, message: caughtException.message });
  }

  const metricsAfterRender = summarizeMetrics();
  const networkServicesAfterRender = findNetworkServices(metricsAfterRender);
  mark("metrics_after_render", { networkServices: networkServicesAfterRender });

  await coordinator.shutdown().catch(() => {});
  win.close();

  const crashDumpFiles = [];
  if (fs.existsSync(crashDumpsDir)) {
    for (const entry of fs.readdirSync(crashDumpsDir, { recursive: true })) {
      const full = path.join(crashDumpsDir, String(entry));
      if (fs.statSync(full).isFile()) {
        crashDumpFiles.push({ relPath: String(entry), sizeBytes: fs.statSync(full).size });
      }
    }
  }

  let lastCrashReport = null;
  let uploadedReports = [];
  try {
    lastCrashReport = crashReporter.getLastCrashReport();
    uploadedReports = crashReporter.getUploadedReports();
  } catch {}

  const report = {
    cond,
    trialId,
    electronPid: process.pid,
    a3Switch: app.commandLine.hasSwitch("host-resolver-rules")
      ? app.commandLine.getSwitchValue("host-resolver-rules")
      : null,
    pinnedRuntime: PINNED_RUNTIME,
    crashReporter: {
      started: crashReporterStarted,
      error: crashReporterError,
      crashDumpsDir,
      crashDumpFiles,
      lastCrashReport,
      uploadedReportsCount: uploadedReports.length,
    },
    watchdogLiveDump,
    networkService: {
      beforeWindow: findNetworkServices(metricsBeforeWindow),
      beforeRender: networkServicesBefore,
      afterRender: networkServicesAfterRender,
      pidChanged:
        JSON.stringify(networkServicesBefore.map((n) => n.pid)) !==
        JSON.stringify(networkServicesAfterRender.map((n) => n.pid)),
    },
    appMetricsBeforeWindow: metricsBeforeWindow,
    appMetricsBeforeRender: metricsBeforeRender,
    appMetricsAfterRender: metricsAfterRender,
    childProcessGoneEvents,
    preflightResult,
    caughtException,
    mp4Exists: fs.existsSync(outMp4),
    mp4Bytes: fs.existsSync(outMp4) ? fs.statSync(outMp4).size : 0,
    heartbeat: {
      pingsObserved: pingScheduleObservations,
      pingsSentTotal: typeof workerHost.pingSeq === "number" ? workerHost.pingSeq : null,
      pongsReceived: heartbeatPongs,
    },
    trackedChildrenDetailed,
    workerInternalErrors,
    execution: outcome
      ? {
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
        }
      : null,
    diagnostics,
    progressCount: progressStages.length,
    timeline,
  };

  fs.writeFileSync(path.join(trialDir, "timeline-record.json"), JSON.stringify(report, null, 2));

  console.log("CS_JSON_BEGIN");
  console.log(JSON.stringify(report, null, 2));
  console.log("CS_JSON_END");
}

app.whenReady()
  .then(run)
  .then(() => app.exit(0))
  .catch((err) => {
    console.error("CS_UNCAUGHT:", err);
    try {
      fs.writeFileSync(
        path.join(trialDir, "uncaught-error.txt"),
        String(err?.stack || err)
      );
    } catch {}
    app.exit(1);
  });
