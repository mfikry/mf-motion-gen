import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, WebContentsView, netLog, session } from "electron";

import { registerCustomSchemes } from "../../dist/main/security/assetProtocolHandler.js";
import { RenderCoordinator } from "../../dist/main/render/renderCoordinator.js";
import { RenderWorkerHost } from "../../dist/main/render/renderWorkerHost.js";
import { PINNED_RUNTIME } from "../../dist/shared/renderContracts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const getArg = (prefix) => (process.argv.find((a) => a.startsWith(prefix)) ?? "").slice(prefix.length);
const mode = getArg("--mode=") || "render"; // "render" | "proxy-audit"
const cond = getArg("--cond=") || "baseline"; // "baseline" | "a3" | "a3-noproxy"
const trialId = getArg("--trial=") || `${cond}-1`;
const trialDir = path.resolve(getArg("--dir="));
const outMp4 = getArg("--out=") ? path.resolve(getArg("--out=")) : null;

fs.mkdirSync(path.join(trialDir, "ud"), { recursive: true });
fs.mkdirSync(path.join(trialDir, "tmp"), { recursive: true });
app.setPath("userData", path.join(trialDir, "ud"));
app.setPath("temp", path.join(trialDir, "tmp"));
app.disableHardwareAcceleration();

if (cond === "a3" || cond === "a3-noproxy") {
  app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1");
}
if (cond === "a3-noproxy" && !app.commandLine.hasSwitch("no-proxy-server")) {
  app.commandLine.appendSwitch("no-proxy-server");
}

registerCustomSchemes();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isAlivePid(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function summarizeAppMetrics() {
  return app.getAppMetrics().map((m) => ({
    pid: m.pid,
    type: m.type,
    name: m.name ?? null,
    serviceName: m.serviceName ?? null,
    sandboxed: m.sandboxed ?? null,
  }));
}

function findNetworkServicePids(metrics) {
  return metrics
    .filter((m) => /network/i.test(`${m.type} ${m.name ?? ""} ${m.serviceName ?? ""}`))
    .map((m) => ({ pid: m.pid, type: m.type, name: m.name, serviceName: m.serviceName }));
}

function analyzeNetLog(netLogPath) {
  const parsed = JSON.parse(fs.readFileSync(netLogPath, "utf8"));
  const idToType = {};
  for (const [k, v] of Object.entries(parsed.constants?.logEventTypes ?? {})) {
    idToType[v] = k;
  }
  const events = parsed.events ?? [];

  const counts = {
    DNS_CONFIG_CHANGED: 0,
    HOST_RESOLVER_MANAGER_REQUEST: 0,
    HOST_RESOLVER_SYSTEM_TASK: 0,
    HOST_RESOLVER_DNS_TASK: 0,
    DNS_TRANSACTION_QUERY: 0,
    DNS_TRANSACTION_ATTEMPT: 0,
    PAC_FILE_DECIDER_TOTAL: 0,
  };

  const pacAndProxyTypeCounts = {};
  const pacDeciderEvents = [];
  const wpadEvents = [];
  const dnsConfigChangedEvents = [];
  const hostResolverRequests = [];
  const systemTaskSourceIds = new Set();

  for (const ev of events) {
    const t = idToType[ev.type] ?? String(ev.type);
    if (t in counts) counts[t]++;

    if (t.includes("PAC_FILE_DECIDER")) {
      counts.PAC_FILE_DECIDER_TOTAL++;
      pacDeciderEvents.push({
        type: t,
        phase: ev.phase ?? null,
        sourceId: ev.source?.id ?? null,
        params: ev.params ?? null,
      });
    }

    if (/PAC_|PROXY_|WPAD|DNS_CONFIG/i.test(t)) {
      pacAndProxyTypeCounts[t] = (pacAndProxyTypeCounts[t] ?? 0) + 1;
    }

    const pStr = ev.params ? JSON.stringify(ev.params) : "";
    if (/wpad/i.test(t) || /wpad/i.test(pStr)) {
      wpadEvents.push({
        type: t,
        phase: ev.phase ?? null,
        sourceId: ev.source?.id ?? null,
        params: ev.params ?? null,
      });
    }

    if (t === "DNS_CONFIG_CHANGED") {
      dnsConfigChangedEvents.push({
        phase: ev.phase ?? null,
        sourceId: ev.source?.id ?? null,
        params: ev.params ?? null,
      });
    }

    if (t === "HOST_RESOLVER_SYSTEM_TASK" && ev.source?.id !== undefined) {
      systemTaskSourceIds.add(ev.source.id);
    }

    if (t === "HOST_RESOLVER_MANAGER_REQUEST" && ev.params) {
      hostResolverRequests.push({
        sourceId: ev.source?.id ?? null,
        phase: ev.phase ?? null,
        host: ev.params.host ?? null,
        is_speculative: ev.params.is_speculative ?? null,
        net_error: ev.params.net_error ?? null,
      });
    }
  }

  // Link HOST_RESOLVER_SYSTEM_TASK details and source dependencies to hosts
  const wpadOrProxySystemTasks = [];
  const sourceHostMap = new Map();
  for (const ev of events) {
    const sid = ev.source?.id;
    if (sid !== undefined && ev.params?.host) {
      sourceHostMap.set(sid, ev.params.host);
    }
  }
  for (const ev of events) {
    const t = idToType[ev.type] ?? String(ev.type);
    if (t === "HOST_RESOLVER_SYSTEM_TASK") {
      wpadOrProxySystemTasks.push({
        sourceId: ev.source?.id ?? null,
        phase: ev.phase ?? null,
        params: ev.params ?? null,
      });
    }
  }

  return {
    totalEvents: events.length,
    counts,
    pacAndProxyTypeCounts,
    dnsConfigChangedEvents: dnsConfigChangedEvents.slice(0, 10),
    pacDeciderEvents: pacDeciderEvents.slice(0, 30),
    wpadEvents: wpadEvents.slice(0, 30),
    hostResolverRequests: hostResolverRequests.slice(0, 30),
    systemTasks: wpadOrProxySystemTasks.slice(0, 20),
  };
}

async function runRenderTrial(childProcessGoneEvents) {
  const netLogPath = path.join(trialDir, "render-netlog.json");
  await netLog.startLogging(netLogPath, { captureMode: "everything" });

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

  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { sandbox: true, contextIsolation: true },
  });

  // Trigger defaultSession proxy/network stack initialization identically across all 3 conditions
  const proxyLookupForExternal = await session.defaultSession.resolveProxy("https://example.invalid/");
  const proxyLookupForLocal = await session.defaultSession.resolveProxy("http://127.0.0.1:8080/");

  const metricsBeforeRender = summarizeAppMetrics();
  const networkServiceBefore = findNetworkServicePids(metricsBeforeRender);

  const workerHost = new RenderWorkerHost();
  const heartbeatPongs = [];
  const trackedChildrenDetailed = [];
  const workerInternalErrors = [];
  let workerReadyTimestampIso = null;

  const origHandle = workerHost.handleWorkerMessage.bind(workerHost);
  workerHost.handleWorkerMessage = function patchedHandle(msg) {
    const now = Date.now();
    if (msg && typeof msg === "object") {
      if (msg.type === "ready" && !workerReadyTimestampIso) {
        workerReadyTimestampIso = new Date(now).toISOString();
      } else if (msg.type === "pong") {
        heartbeatPongs.push({
          seq: msg.seq,
          stage: msg.stage ?? null,
          eventLoopLagMs: msg.eventLoopLagMs ?? null,
          receivedAtIso: new Date(now).toISOString(),
        });
      } else if (msg.type === "childProcessTracked") {
        trackedChildrenDetailed.push({
          childPid: msg.childPid,
          command: msg.command ?? null,
          trackedAtIso: new Date(now).toISOString(),
        });
      } else if (msg.type === "workerInternalError") {
        workerInternalErrors.push({ message: msg.message, stack: msg.stack ?? null, ts: now });
      }
    }
    return origHandle(msg);
  };

  const coordinator = new RenderCoordinator(workerHost);
  const diagnostics = [];
  const progressStages = [];
  let caughtException = null;
  let outcome = null;

  try {
    outcome = await coordinator.render(
      {
        jobId: `pac-${trialId}-${process.pid}`,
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
            tsIso: new Date().toISOString(),
          });
          if (sig.event === "worker_ready" && !workerReadyTimestampIso) {
            workerReadyTimestampIso = new Date().toISOString();
          }
        },
      }
    );
  } catch (err) {
    caughtException = {
      name: err?.name || "Error",
      message: String(err?.message || err),
      stack: err?.stack ? String(err.stack).slice(0, 1200) : null,
    };
  }

  const metricsAfterRender = summarizeAppMetrics();
  const networkServiceAfter = findNetworkServicePids(metricsAfterRender);
  const trackedChildrenStatusAfterRender = trackedChildrenDetailed.map((c) => ({
    ...c,
    aliveAfterRender: isAlivePid(c.childPid),
  }));
  const pingsSentCount = typeof workerHost.pingSeq === "number" ? workerHost.pingSeq : null;

  await coordinator.shutdown().catch(() => {});
  await sleep(250);
  await netLog.stopLogging();
  win.close();

  const netLogAnalysis = analyzeNetLog(netLogPath);

  return {
    mode,
    cond,
    trialId,
    electronPid: process.pid,
    switches: {
      hostResolverRules: app.commandLine.hasSwitch("host-resolver-rules")
        ? app.commandLine.getSwitchValue("host-resolver-rules")
        : null,
      noProxyServer: app.commandLine.hasSwitch("no-proxy-server"),
    },
    proxyAuditInRender: {
      proxyLookupForExternal,
      proxyLookupForLocal,
    },
    pinnedRuntime: PINNED_RUNTIME,
    workerLifecycle: {
      workerReadyTimestampIso,
      pingsSentCount,
      heartbeatPongCount: heartbeatPongs.length,
      heartbeatPongsSample: heartbeatPongs.slice(-10),
      trackedChildrenDetailed: trackedChildrenStatusAfterRender,
      workerInternalErrors,
    },
    networkService: {
      before: networkServiceBefore,
      after: networkServiceAfter,
      pidChanged:
        JSON.stringify(networkServiceBefore.map((n) => n.pid)) !==
        JSON.stringify(networkServiceAfter.map((n) => n.pid)),
    },
    childProcessGoneEvents,
    caughtException,
    preflightOk: outcome?.preflight?.ok ?? null,
    mp4Exists: outMp4 ? fs.existsSync(outMp4) : false,
    mp4Bytes: outMp4 && fs.existsSync(outMp4) ? fs.statSync(outMp4).size : 0,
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
    netLogAnalysis,
  };
}

async function runProxyAudit(childProcessGoneEvents) {
  const netLogPath = path.join(trialDir, "proxy-audit-netlog.json");
  await netLog.startLogging(netLogPath, { captureMode: "everything" });

  const win = new BrowserWindow({ show: false, width: 700, height: 500 });
  const metricsBefore = summarizeAppMetrics();

  const defaultExtProxy = await session.defaultSession.resolveProxy("https://example.invalid/");
  const defaultLocalProxy = await session.defaultSession.resolveProxy("http://127.0.0.1:8080/");

  // Isolated preview partition using mf-asset:// + prefetch fixture (to observe PAC/WPAD + DNS under WebContentsView)
  const ses = session.fromPartition(`pac-audit-${cond}-${process.pid}`, { cache: false });
  const partExtProxy = await ses.resolveProxy("https://example.invalid/");

  ses.protocol.handle("mf-asset", () =>
    new Response(
      `<!doctype html><html><head>
        <link rel="dns-prefetch" href="https://pac-prefetch-${process.pid}.poc5.invalid">
      </head><body><div id="ok">PAC_AUDIT_OK</div></body></html>`,
      { status: 200, headers: { "Content-Type": "text/html" } }
    )
  );

  const view = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(view);
  await view.webContents.loadURL("mf-asset://pacaudit/index.html");
  await sleep(650);
  const okText = await view.webContents.executeJavaScript(`document.getElementById("ok")?.textContent ?? null`);

  await sleep(250);
  await netLog.stopLogging();
  view.webContents.close();
  win.close();

  return {
    mode,
    cond,
    electronPid: process.pid,
    switches: {
      hostResolverRules: app.commandLine.hasSwitch("host-resolver-rules")
        ? app.commandLine.getSwitchValue("host-resolver-rules")
        : null,
      noProxyServer: app.commandLine.hasSwitch("no-proxy-server"),
    },
    resolveProxy: {
      defaultExtProxy,
      defaultLocalProxy,
      partExtProxy,
    },
    okText,
    networkServiceBefore: findNetworkServicePids(metricsBefore),
    networkServiceAfter: findNetworkServicePids(summarizeAppMetrics()),
    childProcessGoneEvents,
    netLogAnalysis: analyzeNetLog(netLogPath),
  };
}

const childProcessGoneEvents = [];
app.on("window-all-closed", (e) => e.preventDefault());
app.on("child-process-gone", (_ev, details) => {
  childProcessGoneEvents.push({
    tsIso: new Date().toISOString(),
    type: details.type,
    reason: details.reason,
    exitCode: details.exitCode,
    serviceName: details.serviceName ?? null,
    name: details.name ?? null,
  });
});

app.whenReady()
  .then(async () => {
    const out =
      mode === "proxy-audit"
        ? await runProxyAudit(childProcessGoneEvents)
        : await runRenderTrial(childProcessGoneEvents);
    console.log("PAC_JSON_BEGIN");
    console.log(JSON.stringify(out, null, 2));
    console.log("PAC_JSON_END");
    app.exit(0);
  })
  .catch((err) => {
    console.error("PAC_UNCAUGHT:", err);
    app.exit(1);
  });
