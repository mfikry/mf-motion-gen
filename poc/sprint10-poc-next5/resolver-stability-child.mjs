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
const hasFlag = (flag) => process.argv.includes(flag);

const mode = getArg("--mode=") || "render"; // "render" | "dns-audit" | "a3-diag"
const cond = getArg("--cond=") || "baseline"; // "baseline" | "a3" | "c2"
const trialId = getArg("--trial=") || `${cond}-1`;
const trialDir = path.resolve(getArg("--dir="));
const outMp4 = getArg("--out=") ? path.resolve(getArg("--out=")) : null;
const traceWorker = hasFlag("--trace-worker");
const noSettle = hasFlag("--no-settle");
const workerTraceFile = traceWorker ? path.join(trialDir, "worker-trace.log") : null;
if (workerTraceFile) process.env.MF_WORKER_TRACE_FILE = workerTraceFile;

fs.mkdirSync(path.join(trialDir, "ud"), { recursive: true });
fs.mkdirSync(path.join(trialDir, "tmp"), { recursive: true });
app.setPath("userData", path.join(trialDir, "ud"));
app.setPath("temp", path.join(trialDir, "tmp"));
app.disableHardwareAcceleration();

if (cond === "a3") {
  app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1");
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
  const metrics = app.getAppMetrics();
  return metrics.map((m) => ({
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

function analyzeDnsNetLog(netLogPath, trackedNeedles) {
  const parsed = JSON.parse(fs.readFileSync(netLogPath, "utf8"));
  const idToType = {};
  for (const [k, v] of Object.entries(parsed.constants?.logEventTypes ?? {})) {
    idToType[v] = k;
  }
  const events = parsed.events ?? [];

  const targetTypes = new Set([
    "HOST_RESOLVER_MANAGER_REQUEST",
    "HOST_RESOLVER_SYSTEM_TASK",
    "HOST_RESOLVER_DNS_TASK",
    "DNS_TRANSACTION_QUERY",
    "DNS_TRANSACTION_ATTEMPT",
    "DNS_CONFIG_CHANGED",
    "HOST_RESOLVER_RETRY_ATTEMPT",
  ]);

  const globalCounts = {
    HOST_RESOLVER_MANAGER_REQUEST: 0,
    HOST_RESOLVER_SYSTEM_TASK: 0,
    HOST_RESOLVER_DNS_TASK: 0,
    DNS_TRANSACTION_QUERY: 0,
    DNS_TRANSACTION_ATTEMPT: 0,
    DNS_CONFIG_CHANGED: 0,
  };
  const dohOrResolverEventCounts = {};
  const hostResolverRequests = [];
  const systemTasks = [];
  const dnsQueries = [];
  const dnsAttempts = [];
  const dnsConfigChanged = [];
  const dohEvents = [];
  const wpadEvents = [];

  for (const ev of events) {
    const t = idToType[ev.type] ?? String(ev.type);
    if (t in globalCounts) globalCounts[t]++;
    if (/(?:^|_)DOH|SECURE_DNS|DNS_|HOST_RESOLVER/i.test(t)) {
      dohOrResolverEventCounts[t] = (dohOrResolverEventCounts[t] ?? 0) + 1;
    }
    const paramStr = ev.params ? JSON.stringify(ev.params) : "";
    if (/doh|secure_dns/i.test(t) || /"doh|secure_dns_mode|dns_over_https|https_svcb/i.test(paramStr)) {
      dohEvents.push({ type: t, phase: ev.phase ?? null, sourceId: ev.source?.id ?? null, params: ev.params ?? null });
    }
    if (/wpad/i.test(paramStr)) {
      wpadEvents.push({ type: t, phase: ev.phase ?? null, sourceId: ev.source?.id ?? null, params: ev.params ?? null });
    }
    if (t === "HOST_RESOLVER_MANAGER_REQUEST" && ev.params) {
      hostResolverRequests.push({
        sourceId: ev.source?.id ?? null,
        phase: ev.phase ?? null,
        host: ev.params.host ?? null,
        is_speculative: ev.params.is_speculative ?? null,
        secure_dns_policy: ev.params.secure_dns_policy ?? null,
        net_error: ev.params.net_error ?? null,
      });
    } else if (t === "HOST_RESOLVER_SYSTEM_TASK" && ev.params) {
      systemTasks.push({ sourceId: ev.source?.id ?? null, phase: ev.phase ?? null, params: ev.params });
    } else if (t === "DNS_TRANSACTION_QUERY" && ev.params) {
      dnsQueries.push({ sourceId: ev.source?.id ?? null, qname: ev.params.qname ?? null, qtype: ev.params.qtype ?? null });
    } else if (t === "DNS_TRANSACTION_ATTEMPT" && ev.params) {
      dnsAttempts.push({ sourceId: ev.source?.id ?? null, params: ev.params });
    } else if (t === "DNS_CONFIG_CHANGED") {
      dnsConfigChanged.push({ sourceId: ev.source?.id ?? null, params: ev.params ?? null });
    } else if (targetTypes.has(t)) {
      // counted above
    }
  }

  const srcMap = new Map();
  for (const ev of events) {
    const s = ev.params ? JSON.stringify(ev.params) : "";
    for (const needle of trackedNeedles) {
      if (s.includes(needle) && ev.source?.id !== undefined) {
        if (!srcMap.has(ev.source.id)) srcMap.set(ev.source.id, new Set());
        srcMap.get(ev.source.id).add(needle);
      }
    }
  }

  const perNeedle = {};
  for (const needle of trackedNeedles) {
    perNeedle[needle] = {
      hostResolverReq: 0,
      systemTask: 0,
      dnsQuery: 0,
      dnsAttempt: 0,
      sampleEvents: [],
    };
  }
  for (const ev of events) {
    const t = idToType[ev.type] ?? String(ev.type);
    const s = ev.params ? JSON.stringify(ev.params) : "";
    const linked = srcMap.get(ev.source?.id) ?? new Set();
    for (const needle of trackedNeedles) {
      if (!s.includes(needle) && !linked.has(needle)) continue;
      const b = perNeedle[needle];
      if (t === "HOST_RESOLVER_MANAGER_REQUEST") {
        b.hostResolverReq++;
        b.sampleEvents.push({ type: t, phase: ev.phase ?? null, params: ev.params ?? null });
      } else if (t === "HOST_RESOLVER_SYSTEM_TASK") {
        b.systemTask++;
        b.sampleEvents.push({ type: t, phase: ev.phase ?? null, params: ev.params ?? null });
      } else if (t === "DNS_TRANSACTION_QUERY") {
        b.dnsQuery++;
      } else if (t === "DNS_TRANSACTION_ATTEMPT") {
        b.dnsAttempt++;
      }
    }
  }

  return {
    totalEvents: events.length,
    globalCounts,
    dohOrResolverEventCounts,
    hostResolverRequests,
    systemTasks,
    dnsQueries,
    dnsAttempts,
    dnsConfigChanged,
    dohEvents: dohEvents.slice(0, 30),
    dohEventCount: dohEvents.length,
    wpadEvents,
    perNeedle,
  };
}

function applyC2IfRequested() {
  if (cond !== "c2") return { applied: false, error: null };
  try {
    app.configureHostResolver({
      enableBuiltInResolver: false,
      secureDnsMode: "secure",
      secureDnsServers: [],
    });
    return { applied: true, error: null };
  } catch (err) {
    return { applied: false, error: String(err?.message || err) };
  }
}

async function runRenderTrial(childProcessGoneEvents) {
  const c2ConfigStatus = applyC2IfRequested();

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

  const netLogPath = mode === "a3-diag" ? path.join(trialDir, "diag-netlog.json") : null;
  if (netLogPath) {
    await netLog.startLogging(netLogPath, { captureMode: "everything" });
  }

  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  if (!noSettle) {
    await sleep(150);
  }

  const metricsBeforeRender = summarizeAppMetrics();
  const networkServiceBefore = findNetworkServicePids(metricsBeforeRender);

  const hostOptions = traceWorker
    ? { workerEntryPath: path.join(__dirname, "worker-trace.mjs") }
    : {};
  const workerHost = new RenderWorkerHost(hostOptions);

  // Non-invasive passive observer on RenderWorkerHost heartbeat / child tracking
  const heartbeatPongs = [];
  const trackedChildrenDetailed = [];
  const workerInternalErrors = [];
  let workerReadyTimestampIso = null;
  let workerReadyEpochMs = null;

  const origHandle = workerHost.handleWorkerMessage.bind(workerHost);
  workerHost.handleWorkerMessage = function patchedHandle(msg) {
    const now = Date.now();
    if (msg && typeof msg === "object") {
      if (msg.type === "ready" && !workerReadyTimestampIso) {
        workerReadyEpochMs = now;
        workerReadyTimestampIso = new Date(now).toISOString();
      } else if (msg.type === "pong") {
        heartbeatPongs.push({
          seq: msg.seq,
          stage: msg.stage ?? null,
          eventLoopLagMs: msg.eventLoopLagMs ?? null,
          receivedAtMs: now,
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

  const renderStartMs = Date.now();
  try {
    outcome = await coordinator.render(
      {
        jobId: `stab-${trialId}-${process.pid}`,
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
            ts: Date.now(),
          });
          if (sig.event === "worker_ready" && !workerReadyTimestampIso) {
            workerReadyEpochMs = Date.now();
            workerReadyTimestampIso = new Date(workerReadyEpochMs).toISOString();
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
  const renderWallMs = Date.now() - renderStartMs;

  const metricsAfterRender = summarizeAppMetrics();
  const networkServiceAfter = findNetworkServicePids(metricsAfterRender);

  const trackedChildrenStatusAfterRender = trackedChildrenDetailed.map((c) => ({
    ...c,
    aliveAfterRender: isAlivePid(c.childPid),
  }));

  const pingsSentCount = typeof workerHost.pingSeq === "number" ? workerHost.pingSeq : null;

  let diagNetLogSummary = null;
  if (netLogPath) {
    await sleep(200);
    await netLog.stopLogging();
    diagNetLogSummary = analyzeDnsNetLog(netLogPath, ["127.0.0.1", "localhost"]);
  }

  await coordinator.shutdown().catch(() => {});
  win.close();

  return {
    mode,
    cond,
    trialId,
    electronPid: process.pid,
    a3SwitchPresent: app.commandLine.hasSwitch("host-resolver-rules"),
    a3SwitchValue: app.commandLine.getSwitchValue("host-resolver-rules") || null,
    c2ConfigStatus,
    traceWorker,
    pinnedRuntime: PINNED_RUNTIME,
    renderWallMs,
    workerLifecycle: {
      workerReadyTimestampIso,
      workerReadyEpochMs,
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
    appMetricsBeforeRender: metricsBeforeRender,
    appMetricsAfterRender: metricsAfterRender,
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
    workerTraceLines: workerTraceFile && fs.existsSync(workerTraceFile)
      ? fs.readFileSync(workerTraceFile, "utf8").trim().split(/\r?\n/)
      : null,
    diagNetLogSummary,
  };
}

async function runDnsAudit(childProcessGoneEvents) {
  const c2ConfigStatus = applyC2IfRequested();
  const netLogPath = path.join(trialDir, "dns-audit-netlog.json");
  await netLog.startLogging(netLogPath, { captureMode: "everything" });

  const win = new BrowserWindow({ show: false, width: 700, height: 500 });
  const metricsBefore = summarizeAppMetrics();

  const ses = session.fromPartition(`dns-audit-${cond}-${process.pid}`, { cache: false });
  const uid = `${Date.now()}-${process.pid}`;
  const hStat = `dns-stat-${uid}.poc5.invalid`;
  const hDyn = `dns-dyn-${uid}.poc5.invalid`;
  const hFetch = `dns-fetch-${uid}.poc5.invalid`;

  // Offline mf-asset policy (mirrors candidate D offline asset boundary)
  const blockedRequests = [];
  ses.webRequest.onBeforeRequest(
    { urls: ["<all_urls>", "ws://*/*", "wss://*/*", "file://*/*", "ftp://*/*"] },
    (details, cb) => {
      try {
        const u = new URL(details.url);
        if ((u.protocol === "mf-asset:" && u.hostname === "dnsaudit") || u.protocol === "data:" || u.protocol === "blob:") {
          cb({ cancel: false });
          return;
        }
      } catch {}
      blockedRequests.push({ url: details.url, resourceType: details.resourceType });
      cb({ cancel: true });
    }
  );

  ses.protocol.handle("mf-asset", (req) => {
    const p = new URL(req.url).pathname;
    if (p === "/ok.css") {
      return new Response("body { color: rgb(7, 8, 9); }", { status: 200, headers: { "Content-Type": "text/css" } });
    }
    return new Response(
      `<!doctype html><html><head>
        <link rel="stylesheet" href="mf-asset://dnsaudit/ok.css">
        <link rel="dns-prefetch" href="https://${hStat}">
      </head><body><div id="ok">OFFLINE_OK</div><script>
        window.__audit = { dynPrefetchAdded: false, fetchBlocked: false };
        const l = document.createElement("link");
        l.rel = "dns-prefetch";
        l.href = "https://${hDyn}";
        document.head.appendChild(l);
        window.__audit.dynPrefetchAdded = true;
        fetch("https://${hFetch}/x").catch(() => { window.__audit.fetchBlocked = true; });
      </script></body></html>`,
      { status: 200, headers: { "Content-Type": "text/html" } }
    );
  });

  const view = new WebContentsView({
    webPreferences: { session: ses, contextIsolation: true, sandbox: true },
  });
  win.contentView.addChildView(view);
  await view.webContents.loadURL("mf-asset://dnsaudit/index.html");
  await sleep(700);

  const pageCheck = await view.webContents.executeJavaScript(`({
    text: document.getElementById("ok")?.textContent ?? null,
    cssColor: getComputedStyle(document.body).color,
    audit: window.__audit ?? null
  })`);

  await sleep(300);
  await netLog.stopLogging();
  view.webContents.close();
  win.close();

  const nl = analyzeDnsNetLog(netLogPath, [hStat, hDyn, hFetch, "wpad"]);
  return {
    mode,
    cond,
    electronPid: process.pid,
    a3SwitchPresent: app.commandLine.hasSwitch("host-resolver-rules"),
    c2ConfigStatus,
    networkServiceBefore: findNetworkServicePids(metricsBefore),
    childProcessGoneEvents,
    pageCheck,
    blockedRequests,
    hosts: { hStat, hDyn, hFetch },
    netLog: nl,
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
      mode === "dns-audit"
        ? await runDnsAudit(childProcessGoneEvents)
        : await runRenderTrial(childProcessGoneEvents);
    console.log("STAB_JSON_BEGIN");
    console.log(JSON.stringify(out, null, 2));
    console.log("STAB_JSON_END");
    app.exit(0);
  })
  .catch((err) => {
    console.error("STAB_UNCAUGHT:", err);
    app.exit(1);
  });
