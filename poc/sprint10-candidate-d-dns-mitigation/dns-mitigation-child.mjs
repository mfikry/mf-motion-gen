import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, WebContentsView, netLog, protocol, session } from "electron";

import { registerCustomSchemes } from "../../dist/main/security/assetProtocolHandler.js";
import {
  registerCentralizedNetworkPolicy,
  registerPreviewPermissionPolicy,
  applyPreviewWebRtcPolicy,
} from "../../dist/main/security/networkPolicyManager.js";
import { RenderCoordinator } from "../../dist/main/render/renderCoordinator.js";
import { PINNED_RUNTIME } from "../../dist/shared/renderContracts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const getArg = (prefix) => (process.argv.find((a) => a.startsWith(prefix)) ?? "").slice(prefix.length);
const skipExport = process.argv.includes("--skip-export");
const candidate = getArg("--cand=") || "baseline";
const shortMap = {
  baseline: "base",
  M1_socks5_proxy: "m1s5",
  M1b_http_proxy_no_bypass: "m1hp",
  M2_xdns_prefetch_off_csp: "m2xd",
  M3_disable_blink_features: "m3bl",
  M4_chrome_prefs: "m4pr",
  M6_disable_features: "m6df",
};
const shortCand = shortMap[candidate] || "cand";
const runId = `${shortCand}-${Date.now().toString(36)}-${process.pid}`;

const runDir = path.join(__dirname, `.run-dns-${runId}`);
fs.rmSync(runDir, { recursive: true, force: true });
fs.mkdirSync(path.join(runDir, "ud"), { recursive: true });
fs.mkdirSync(path.join(runDir, "tmp"), { recursive: true });

if (candidate === "M4_chrome_prefs") {
  // Pre-seed Chromium Preferences JSON before app.whenReady()
  const prefs = {
    dns_prefetching: { enabled: false },
    net: { network_prediction_options: 2 },
  };
  fs.writeFileSync(path.join(runDir, "ud", "Preferences"), JSON.stringify(prefs));
}

app.setPath("userData", path.join(runDir, "ud"));
app.setPath("temp", path.join(runDir, "tmp"));
app.disableHardwareAcceleration();

if (candidate === "M6_disable_features") {
  app.commandLine.appendSwitch("disable-features", "DnsPrefetchAndPreconnect,LinkPrefetch,NoStatePrefetch");
}

registerCustomSchemes();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (s, host = "127.0.0.1") =>
  new Promise((res, rej) => {
    s.once("error", rej);
    s.listen(0, host, () => res(s.address().port));
  });

function createBlackholeTcpSentinel() {
  const hits = [];
  const server = net.createServer((sock) => {
    const rec = { remoteAddress: sock.remoteAddress, ts: Date.now(), firstHex: "" };
    hits.push(rec);
    sock.once("data", (buf) => {
      rec.firstHex = buf.subarray(0, 16).toString("hex");
      sock.destroy();
    });
    sock.on("error", () => {});
    setTimeout(() => { if (!sock.destroyed) sock.destroy(); }, 40);
  });
  return { server, hits };
}

function analyzeNetLog(netLogPath, trackedNeedles) {
  const parsed = JSON.parse(fs.readFileSync(netLogPath, "utf8"));
  const idToType = {};
  for (const [k, v] of Object.entries(parsed.constants?.logEventTypes ?? {})) idToType[v] = k;
  const events = parsed.events ?? [];

  const globalCounts = {
    HOST_RESOLVER_MANAGER_REQUEST: 0,
    HOST_RESOLVER_SYSTEM_TASK: 0,
    HOST_RESOLVER_DNS_TASK: 0,
    DNS_TRANSACTION_QUERY: 0,
    DNS_TRANSACTION_ATTEMPT: 0,
    TCP_CONNECT: 0,
    SSL_CONNECT: 0,
  };

  const srcMap = new Map();
  const adj = new Map();
  const linkIds = (a, b) => {
    if (a === undefined || b === undefined) return;
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a).add(b);
    adj.get(b).add(a);
  };

  for (const ev of events) {
    const sid = ev.source?.id;
    const depId = ev.params?.source_dependency?.id;
    if (sid !== undefined && depId !== undefined) linkIds(sid, depId);
    const s = ev.params ? JSON.stringify(ev.params) : "";
    for (const n of trackedNeedles) {
      if (s.includes(n) && sid !== undefined) {
        if (!srcMap.has(sid)) srcMap.set(sid, new Set());
        srcMap.get(sid).add(n);
      }
    }
  }

  // BFS propagate needles across source_dependency edges (e.g. Request -> Job -> SystemTask/DnsTask)
  for (const [startId, needles] of Array.from(srcMap.entries())) {
    const queue = [startId];
    const visited = new Set([startId]);
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          if (!srcMap.has(nxt)) srcMap.set(nxt, new Set());
          for (const n of needles) srcMap.get(nxt).add(n);
          queue.push(nxt);
        }
      }
    }
  }

  const perNeedle = {};
  for (const n of trackedNeedles) {
    perNeedle[n] = {
      hostResolverReq: 0,
      systemTask: 0,
      dnsTask: 0,
      dnsQuery: 0,
      dnsAttempt: 0,
      tcpConnect: 0,
      sslConnect: 0,
      errors: [],
    };
  }
  const sampleRawEvents = [];
  for (const ev of events) {
    const t = idToType[ev.type] ?? String(ev.type);
    if (t in globalCounts) globalCounts[t]++;
    const s = ev.params ? JSON.stringify(ev.params) : "";
    const linked = srcMap.get(ev.source?.id) ?? new Set();
    if (linked.size > 0 && sampleRawEvents.length < 40) {
      sampleRawEvents.push({ sid: ev.source?.id, t, ph: ev.phase, p: ev.params ?? null });
    }
    for (const n of trackedNeedles) {
      if (!s.includes(n) && !linked.has(n)) continue;
      const b = perNeedle[n];
      if (t === "HOST_RESOLVER_MANAGER_REQUEST") {
        b.hostResolverReq++;
        if (ev.params?.net_error !== undefined) b.errors.push(ev.params.net_error);
      } else if (t === "HOST_RESOLVER_SYSTEM_TASK") b.systemTask++;
      else if (t === "HOST_RESOLVER_DNS_TASK") b.dnsTask++;
      else if (t === "DNS_TRANSACTION_QUERY") b.dnsQuery++;
      else if (t === "DNS_TRANSACTION_ATTEMPT") b.dnsAttempt++;
      else if (t === "TCP_CONNECT") b.tcpConnect++;
      else if (t === "SSL_CONNECT" || t === "SSL_CONNECT_JOB_CONNECT") b.sslConnect++;
    }
  }

  return { totalEvents: events.length, globalCounts, perNeedle };
}

function createOfflineStage(stageDir, { staticHost, extraMeta = "" }) {
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
    path.join(stageDir, "assets", "gsap.min.js")
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "style.css"),
    "html,body{margin:0;width:640px;height:360px;background:#0a1628;color:rgb(240,248,255);overflow:hidden;}"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "badge.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><rect width="60" height="60" fill="#22d3ee"/></svg>`
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "data.json"),
    JSON.stringify({ ok: true, tag: "OFFLINE_DYNAMIC_JSON_OK" })
  );

  fs.writeFileSync(
    path.join(stageDir, "index.html"),
    `<!doctype html>
    <html>
    <head>
      <meta charset="UTF-8" />
      ${extraMeta}
      <link rel="stylesheet" href="./assets/style.css" />
      <link rel="dns-prefetch" href="https://${staticHost}" />
      <script src="./assets/gsap.min.js"></script>
    </head>
    <body>
      <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30">
        <img id="svg" src="./assets/badge.svg" />
        <div id="box" style="width:40px;height:40px;background:#22d3ee;"></div>
      </div>
      <script>
        window.__timelines = {
          main: gsap.timeline({ paused: true }).to("#box", { x: 200, duration: 0.5, ease: "none" }, 0)
        };
      </script>
    </body>
    </html>`
  );
}

app.on("window-all-closed", (e) => e.preventDefault());

async function main() {
  const netLogPath = path.join(runDir, "netlog.json");
  await netLog.startLogging(netLogPath, { captureMode: "everything" });

  const bh = createBlackholeTcpSentinel();
  const bhPort = await listen(bh.server, "127.0.0.1");

  const win = new BrowserWindow({ show: false, width: 900, height: 600, webPreferences: { contextIsolation: true, sandbox: true } });

  // Verify defaultSession proxy/behavior untouched
  const defaultProxyBefore = await session.defaultSession.resolveProxy("https://example.invalid/");

  const hStatic = `dp-st-${runId}.poc10.invalid`;
  const hDynamic = `dp-dy-${runId}.poc10.invalid`;
  const hDynamicIframe = `dp-if-${runId}.poc10.invalid`;
  const hStudioControl = `dp-sc-${runId}.poc10.invalid`;

  const sessionId = `mit-${runId}`;
  const partName = `persist:preview-${sessionId}`;
  if (candidate === "M4_chrome_prefs") {
    const partDir = path.join(runDir, "ud", "Partitions", `preview-${sessionId}`);
    fs.mkdirSync(partDir, { recursive: true });
    fs.writeFileSync(
      path.join(partDir, "Preferences"),
      JSON.stringify({ dns_prefetching: { enabled: false }, net: { network_prediction_options: 2 } })
    );
  }

  const ses = session.fromPartition(candidate === "M4_chrome_prefs" ? partName : `preview-${sessionId}`, { cache: false });

  if (candidate === "M1_socks5_proxy") {
    await ses.setProxy({ mode: "fixed_servers", proxyRules: `socks5://127.0.0.1:${bhPort}` });
  } else if (candidate === "M1b_http_proxy_no_bypass") {
    await ses.setProxy({ mode: "fixed_servers", proxyRules: `127.0.0.1:${bhPort}` });
  }

  const stageDir = path.join(runDir, "stage");
  createOfflineStage(stageDir, {
    staticHost: hStatic,
    extraMeta:
      candidate === "M2_xdns_prefetch_off_csp"
        ? `<meta http-equiv="x-dns-prefetch-control" content="off" />`
        : "",
  });

  const entryUrl = `mf-asset://${sessionId}/index.html`;
  const origin = `mf-asset://${sessionId}`;

  // Custom protocol serving staged offline composition (with optional M2 headers)
  ses.protocol.handle("mf-asset", (req) => {
    const u = new URL(req.url);
    const rel = u.pathname.replace(/^\/+/, "");
    const abs = path.join(stageDir, rel);
    if (!fs.existsSync(abs)) return new Response("Not Found", { status: 404 });
    const ext = path.extname(abs).toLowerCase();
    const mime =
      ext === ".html" ? "text/html; charset=utf-8" :
      ext === ".js" ? "application/javascript; charset=utf-8" :
      ext === ".css" ? "text/css; charset=utf-8" :
      ext === ".svg" ? "image/svg+xml" :
      ext === ".json" ? "application/json; charset=utf-8" : "application/octet-stream";

    const headers = { "Content-Type": mime };
    if (ext === ".html") {
      headers["Content-Security-Policy"] =
        candidate === "M2_xdns_prefetch_off_csp"
          ? `default-src 'none'; script-src ${origin} 'unsafe-inline'; style-src ${origin} 'unsafe-inline'; img-src ${origin} data: blob:; connect-src ${origin}; frame-src 'none'; object-src 'none'; prefetch-src 'none';`
          : `default-src 'none'; script-src ${origin} 'unsafe-inline'; style-src ${origin} 'unsafe-inline'; img-src ${origin} data: blob:; connect-src ${origin}; frame-src 'none'; object-src 'none';`;
      if (candidate === "M2_xdns_prefetch_off_csp") {
        headers["X-DNS-Prefetch-Control"] = "off";
      }
    }
    return new Response(fs.readFileSync(abs), { status: 200, headers });
  });

  registerCentralizedNetworkPolicy(ses, sessionId, "/index.html");
  registerPreviewPermissionPolicy(ses, sessionId);

  const preconnectEvents = [];
  ses.on("preconnect", (_ev, url, allowCredentials) => {
    preconnectEvents.push({ url, allowCredentials });
  });

  const webPreferences = {
    session: ses,
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    javascript: true,
    navigateOnDragDrop: false,
    ...(candidate === "M3_disable_blink_features"
      ? { disableBlinkFeatures: "LinkPrefetch,Prerender2" }
      : {}),
  };

  const view = new WebContentsView({ webPreferences });
  applyPreviewWebRtcPolicy(view.webContents);
  win.contentView.addChildView(view);

  // Path A (Static HTML already has <link rel="dns-prefetch" href="https://${hStatic}">)
  await view.webContents.loadURL(entryUrl);
  await sleep(450);

  // Path B (Dynamic JS injection AFTER page load, matching task-9541, PLUS offline regression checks)
  const previewState = await view.webContents.executeJavaScript(`(async () => {
    const dynLink = document.createElement("link");
    dynLink.rel = "dns-prefetch";
    dynLink.href = "https://${hDynamic}";
    document.head.appendChild(dynLink);

    // Also test iframe srcdoc dns-prefetch injection inside preview
    const ifr = document.createElement("iframe");
    ifr.srcdoc = '<link rel="dns-prefetch" href="https://${hDynamicIframe}">';
    document.body.appendChild(ifr);

    const localJson = await fetch("./assets/data.json").then(r => r.json()).catch(e => ({ err: String(e) }));
    window.__timelines.main.seek(0.25);

    return {
      origin: window.origin,
      bg: getComputedStyle(document.body).backgroundColor,
      svgOk: document.getElementById("svg")?.complete && document.getElementById("svg")?.naturalWidth === 60,
      boxTransform: getComputedStyle(document.getElementById("box")).transform,
      localJson,
    };
  })()`);

  await sleep(600);

  // Verify defaultSession proxy & Studio isolation remained untouched
  const defaultProxyAfter = await session.defaultSession.resolveProxy("https://example.invalid/");
  const previewProxyResolved = await ses.resolveProxy("https://example.invalid/");

  let renderOutcome = null;
  const exportMp4 = path.join(runDir, "out.mp4");
  if (!skipExport) {
    // Offline MP4 export check via RenderCoordinator (using separate stage without static external link)
    const exportStageDir = path.join(runDir, "export-stage");
    fs.mkdirSync(path.join(exportStageDir, "assets"), { recursive: true });
    fs.copyFileSync(path.join(stageDir, "assets", "gsap.min.js"), path.join(exportStageDir, "assets", "gsap.min.js"));
    fs.writeFileSync(
      path.join(exportStageDir, "index.html"),
      `<!doctype html><html><head><meta charset="UTF-8"/><script src="./assets/gsap.min.js"></script></head>
       <body style="margin:0;width:320px;height:180px;background:#0a1628;overflow:hidden;">
         <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="320" data-height="180" data-fps="30">
           <div id="box" style="width:40px;height:40px;background:#22d3ee;"></div>
         </div>
         <script>window.__timelines = { main: gsap.timeline({ paused: true }).to("#box", { x: 200, duration: 0.5, ease: "none" }, 0) };</script>
       </body></html>`
    );
    const coordinator = new RenderCoordinator();
    renderOutcome = await coordinator.render({
      jobId: `dns-mit-${runId}`,
      stageDir: exportStageDir,
      entryFile: "index.html",
      outputPath: exportMp4,
      format: "mp4",
      quality: "draft",
      fps: { num: 30, den: 1 },
      sourceMode: "working_copy",
      strictness: "strict",
    });
    await coordinator.shutdown().catch(() => {});
  }

  // Control view in defaultSession (Studio proxy baseline check)
  const studioCtrl = new WebContentsView({ webPreferences: { contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(studioCtrl);
  await studioCtrl.webContents.loadURL(
    `data:text/html,${encodeURIComponent(`<link rel="dns-prefetch" href="https://${hStudioControl}">STUDIO_CTRL`)}`
  );
  await sleep(450);

  await netLog.stopLogging();
  view.webContents.close();
  studioCtrl.webContents.close();
  win.close();
  bh.server.close();

  const nl = analyzeNetLog(netLogPath, [hStatic, hDynamic, hDynamicIframe, hStudioControl]);

  const out = {
    candidate,
    pinnedRuntime: PINNED_RUNTIME,
    proxy: {
      defaultProxyBefore,
      defaultProxyAfter,
      previewProxyResolved,
    },
    blackholeTcpHits: bh.hits,
    preconnectEvents,
    previewOfflineState: previewState,
    exportSmoke: renderOutcome
      ? {
          status: renderOutcome.execution.result.status,
          framesRendered: renderOutcome.execution.result.framesRendered,
          mp4Bytes: fs.existsSync(exportMp4) ? fs.statSync(exportMp4).size : 0,
        }
      : { skippedInFastNetlogMode: true },
    hostnames: { hStatic, hDynamic, hDynamicIframe, hStudioControl },
    netLog: nl,
  };

  console.log("DNS_MIT_JSON_BEGIN");
  console.log(JSON.stringify(out, null, 2));
  console.log("DNS_MIT_JSON_END");
}

app.whenReady()
  .then(main)
  .then(() => {
    try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    app.exit(0);
  })
  .catch((err) => {
    console.error("DNS_MIT_ERR:", err);
    try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    app.exit(1);
  });
