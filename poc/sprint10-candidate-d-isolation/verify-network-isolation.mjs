import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, netLog } from "electron";

import { registerCustomSchemes } from "../../dist/main/security/assetProtocolHandler.js";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import { RenderCoordinator } from "../../dist/main/render/renderCoordinator.js";
import { PINNED_RUNTIME } from "../../dist/shared/renderContracts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const runDir = path.join(__dirname, `.run-candd-${process.pid}`);
fs.rmSync(runDir, { recursive: true, force: true });
fs.mkdirSync(path.join(runDir, "ud"), { recursive: true });
fs.mkdirSync(path.join(runDir, "tmp"), { recursive: true });
app.setPath("userData", path.join(runDir, "ud"));
app.setPath("temp", path.join(runDir, "tmp"));
app.disableHardwareAcceleration();

// Strictly NO A3, NO C2, NO --no-proxy-server, NO resolver/proxy overrides: pure Candidate D production config
registerCustomSchemes();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (s, host) =>
  new Promise((res, rej) => {
    s.once("error", rej);
    s.listen(0, host, () => res(s.address().port));
  });

function getNonInternalIpv4() {
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const item of list ?? []) {
      if (item.family === "IPv4" && !item.internal && !item.address.startsWith("169.254.")) {
        return { iface: name, address: item.address };
      }
    }
  }
  return null;
}

function createSentinelHttpServer(label, { httpsOpts = null, redirectTargets = null } = {}) {
  const rawTcpConnections = [];
  const httpRequests = [];
  const wsUpgrades = [];
  const tlsErrors = [];

  const handler = (req, res) => {
    httpRequests.push({
      label,
      method: req.method,
      url: req.url,
      host: req.headers.host ?? null,
      ts: Date.now(),
    });
    if (redirectTargets && req.url && req.url in redirectTargets) {
      res.writeHead(302, { Location: redirectTargets[req.url], "Cache-Control": "no-store" });
      res.end("REDIRECT");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
    res.end(`SENTINEL_${label}_OK`);
  };

  const server = httpsOpts ? https.createServer(httpsOpts, handler) : http.createServer(handler);
  server.on("connection", (sock) => {
    rawTcpConnections.push({
      label,
      remoteAddress: sock.remoteAddress ?? null,
      remotePort: sock.remotePort ?? null,
      ts: Date.now(),
    });
  });
  server.on("tlsClientError", (err) => {
    tlsErrors.push(String(err?.message || err));
  });
  server.on("upgrade", (req, sock) => {
    wsUpgrades.push({ label, url: req.url, host: req.headers.host ?? null, ts: Date.now() });
    sock.destroy();
  });

  return { server, rawTcpConnections, httpRequests, wsUpgrades, tlsErrors };
}

function createRawTcpSentinel(label) {
  const connections = [];
  const server = net.createServer((sock) => {
    connections.push({ label, remoteAddress: sock.remoteAddress ?? null, ts: Date.now() });
    sock.destroy();
  });
  return { server, connections };
}

function analyzeNetLog(netLogPath, trackedNeedles) {
  const parsed = JSON.parse(fs.readFileSync(netLogPath, "utf8"));
  const idToType = {};
  for (const [k, v] of Object.entries(parsed.constants?.logEventTypes ?? {})) idToType[v] = k;
  const events = parsed.events ?? [];

  const counts = {
    HOST_RESOLVER_MANAGER_REQUEST: 0,
    HOST_RESOLVER_SYSTEM_TASK: 0,
    HOST_RESOLVER_DNS_TASK: 0,
    DNS_TRANSACTION_QUERY: 0,
    DNS_TRANSACTION_ATTEMPT: 0,
    TCP_CONNECT: 0,
    SSL_CONNECT: 0,
    URL_REQUEST_START_JOB: 0,
  };
  const blockedByClientUrls = [];
  const resolverRequests = [];
  const dnsQueries = [];

  const sourceUrls = new Map();
  for (const ev of events) {
    const t = idToType[ev.type] ?? String(ev.type);
    if (t in counts) counts[t]++;
    if (t === "URL_REQUEST_START_JOB" && ev.params?.url && ev.source?.id !== undefined) {
      sourceUrls.set(ev.source.id, ev.params.url);
    }
    if (t === "HOST_RESOLVER_MANAGER_REQUEST" && ev.params?.host) {
      resolverRequests.push({
        sourceId: ev.source?.id ?? null,
        host: ev.params.host,
        is_speculative: ev.params.is_speculative ?? null,
      });
    }
    if (t === "DNS_TRANSACTION_QUERY" && ev.params?.qname) {
      dnsQueries.push(ev.params.qname);
    }
  }

  for (const ev of events) {
    if (ev.params?.net_error === -20 && ev.source?.id !== undefined && sourceUrls.has(ev.source.id)) {
      blockedByClientUrls.push({
        url: sourceUrls.get(ev.source.id),
        type: idToType[ev.type] ?? String(ev.type),
        net_error: ev.params.net_error,
      });
    }
  }

  const perNeedle = {};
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
  for (const n of trackedNeedles) {
    perNeedle[n] = { hostResolverReq: 0, systemTask: 0, dnsQuery: 0, dnsAttempt: 0, tcpConnect: 0, sslConnect: 0 };
  }
  for (const ev of events) {
    const t = idToType[ev.type] ?? String(ev.type);
    const s = ev.params ? JSON.stringify(ev.params) : "";
    const linked = srcMap.get(ev.source?.id) ?? new Set();
    for (const n of trackedNeedles) {
      if (!s.includes(n) && !linked.has(n)) continue;
      const b = perNeedle[n];
      if (t === "HOST_RESOLVER_MANAGER_REQUEST") b.hostResolverReq++;
      else if (t === "HOST_RESOLVER_SYSTEM_TASK") b.systemTask++;
      else if (t === "DNS_TRANSACTION_QUERY") b.dnsQuery++;
      else if (t === "DNS_TRANSACTION_ATTEMPT") b.dnsAttempt++;
      else if (t === "TCP_CONNECT") b.tcpConnect++;
      else if (t === "SSL_CONNECT" || t === "SSL_CONNECT_JOB_CONNECT") b.sslConnect++;
    }
  }

  return {
    totalEvents: events.length,
    counts,
    resolverRequests,
    dnsQueries: [...new Set(dnsQueries)],
    blockedByClientSample: blockedByClientUrls.slice(0, 40),
    blockedByClientCount: blockedByClientUrls.length,
    perNeedle,
  };
}

app.on("window-all-closed", (e) => e.preventDefault());

async function main() {
  const netLogPath = path.join(runDir, "candd-isolation-netlog.json");
  await netLog.startLogging(netLogPath, { captureMode: "everything" });

  // Load local test cert created previously in poc/sprint10-poc-next5/fixtures
  const pfxPath = path.join(repoRoot, "poc", "sprint10-poc-next5", "fixtures", "poc-origin.pfx");
  const httpsOpts = fs.existsSync(pfxPath) ? { pfx: fs.readFileSync(pfxPath), passphrase: "poc5" } : null;

  // Bind sentinels (allocate ports first so redirect map can point across HTTP <-> HTTPS <-> Loopback)
  const httpLoopback = createSentinelHttpServer("HTTP_127");
  const httpPort = await listen(httpLoopback.server, "127.0.0.1");

  let httpsLoopback = null;
  let httpsPort = null;
  if (httpsOpts) {
    httpsLoopback = createSentinelHttpServer("HTTPS_127", { httpsOpts });
    httpsPort = await listen(httpsLoopback.server, "127.0.0.1");
  }

  // Configure cross-scheme & loopback redirect maps on sentinel objects
  httpLoopback.server.removeAllListeners("request");
  httpLoopback.server.on("request", (req, res) => {
    httpLoopback.httpRequests.push({ label: "HTTP_127", method: req.method, url: req.url, ts: Date.now() });
    if (req.url === "/redir-to-https" && httpsPort) {
      res.writeHead(302, { Location: `https://127.0.0.1:${httpsPort}/final` });
      res.end("R302");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" });
    res.end("HTTP_OK");
  });

  if (httpsLoopback) {
    httpsLoopback.server.removeAllListeners("request");
    httpsLoopback.server.on("request", (req, res) => {
      httpsLoopback.httpRequests.push({ label: "HTTPS_127", method: req.method, url: req.url, ts: Date.now() });
      if (req.url === "/redir-to-http") {
        res.writeHead(302, { Location: `http://127.0.0.1:${httpPort}/final-http` });
        res.end("R302");
        return;
      }
      if (req.url === "/redir-to-loopback") {
        res.writeHead(302, { Location: `http://127.0.0.1:${httpPort}/loop-target` });
        res.end("R302");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" });
      res.end("HTTPS_OK");
    });
  }

  const preconnectSentinel = createRawTcpSentinel("PRECONNECT_127");
  const prePort = await listen(preconnectSentinel.server, "127.0.0.1");

  let v6Sentinel = null;
  let v6Port = null;
  let v6BindError = null;
  try {
    v6Sentinel = createSentinelHttpServer("HTTP_V6");
    v6Port = await listen(v6Sentinel.server, "::1");
  } catch (e) {
    v6BindError = String(e?.message || e);
    v6Sentinel = null;
  }

  const lanInfo = getNonInternalIpv4();
  let lanSentinel = null;
  let lanPort = null;
  let lanBindError = null;
  if (lanInfo) {
    try {
      lanSentinel = createSentinelHttpServer("HTTP_LAN");
      lanPort = await listen(lanSentinel.server, lanInfo.address);
    } catch (e) {
      lanBindError = String(e?.message || e);
      lanSentinel = null;
    }
  }

  const violations = [];
  const previewManager = new PreviewContainerManager((ev) => {
    violations.push(ev);
  });
  const coordinator = new RenderCoordinator();
  const win = new BrowserWindow({
    show: false,
    width: 1024,
    height: 700,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  previewManager.attachHostWindow(win);

  const uid = `${Date.now()}-${process.pid}`;
  const dnsStatHost = `candd-dns-stat-${uid}.poc10.invalid`;
  const dnsDynHost = `candd-dns-dyn-${uid}.poc10.invalid`;
  const preExtHost = `candd-pre-ext-${uid}.poc10.invalid`;

  // Stage an isolated offline composition with local assets + speculative hints + GSAP
  const stageDir = path.join(runDir, "stage");
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
    path.join(stageDir, "assets", "gsap.min.js")
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "theme.css"),
    "html,body{margin:0;width:640px;height:360px;background:#0a1628;color:rgb(240,248,255);overflow:hidden;}"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "badge.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><rect width="60" height="60" fill="#22d3ee"/></svg>`
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "data.json"),
    JSON.stringify({ localDynamic: "LOCAL_JSON_OK" })
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "sub.html"),
    "<!doctype html><html><body>SUB_SHOULD_BE_BLOCKED</body></html>"
  );

  // Entry HTML includes static dns-prefetch + static preconnect (allowed by preflight? Wait: let's check if preflight blocks <link rel="preconnect"> in HTML!
  // We want PreviewContainerManager.openVerifiedDirectory to open it, OR test both preflight AND runtime dynamic hints!)
  fs.writeFileSync(
    path.join(stageDir, "index.html"),
    `<!doctype html>
    <html>
    <head>
      <meta charset="UTF-8" />
      <link rel="stylesheet" href="./assets/theme.css" />
      <link rel="dns-prefetch" href="https://${dnsStatHost}" />
      <link rel="preconnect" href="http://127.0.0.1:${prePort}" />
      <link rel="preconnect" href="https://${preExtHost}" />
      <script src="./assets/gsap.min.js"></script>
    </head>
    <body>
      <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30">
        <img id="localSvg" src="./assets/badge.svg" />
        <div id="box" style="width:40px;height:40px;background:#22d3ee;"></div>
      </div>
      <script>
        window.__timelines = { main: gsap.timeline({ paused: true }).to("#box", { x: 200, duration: 0.5, ease: "none" }, 0) };
      </script>
    </body>
    </html>`
  );

  const openRes = await previewManager.openVerifiedDirectory(stageDir, { title: "Candidate D Isolation Probe" });

  // Note: If preflight rejects <link rel="preconnect"> / <link rel="dns-prefetch">, record that AND stage a dynamic-injection session!
  let preflightWithStaticLinks = openRes.ok ? { ok: true } : { ok: false, blockers: openRes.preflight.blockers.map((b) => b.code) };
  if (!openRes.ok) {
    fs.writeFileSync(
      path.join(stageDir, "index.html"),
      `<!doctype html>
      <html>
      <head>
        <meta charset="UTF-8" />
        <link rel="stylesheet" href="./assets/theme.css" />
        <script src="./assets/gsap.min.js"></script>
      </head>
      <body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30">
          <img id="localSvg" src="./assets/badge.svg" />
          <div id="box" style="width:40px;height:40px;background:#22d3ee;"></div>
        </div>
        <script>
          window.__timelines = { main: gsap.timeline({ paused: true }).to("#box", { x: 200, duration: 0.5, ease: "none" }, 0) };
        </script>
      </body>
      </html>`
    );
  }

  const activeOpen = openRes.ok ? openRes : await previewManager.openVerifiedDirectory(stageDir, { title: "Candidate D Isolation Probe Clean" });
  const active = previewManager.getActiveSession();
  if (!activeOpen.ok || !active) {
    throw new Error("Failed to open PreviewContainerManager session: " + JSON.stringify(activeOpen));
  }

  const preconnectEvents = [];
  active.previewSession.on("preconnect", (_ev, url, allowCreds) => {
    preconnectEvents.push({ url, allowCreds, ts: Date.now() });
  });

  const wc = active.view.webContents;
  const sessionId = active.sessionId;
  const entryUrl = active.entryUrl;

  const snapCounts = () => ({
    httpTcp: httpLoopback.rawTcpConnections.length,
    httpReq: httpLoopback.httpRequests.length,
    httpWs: httpLoopback.wsUpgrades.length,
    httpsTcp: httpsLoopback?.rawTcpConnections.length ?? 0,
    httpsReq: httpsLoopback?.httpRequests.length ?? 0,
    httpsWs: httpsLoopback?.wsUpgrades.length ?? 0,
    preTcp: preconnectSentinel.connections.length,
    v6Tcp: v6Sentinel?.rawTcpConnections.length ?? 0,
    v6Req: v6Sentinel?.httpRequests.length ?? 0,
    lanTcp: lanSentinel?.rawTcpConnections.length ?? 0,
    lanReq: lanSentinel?.httpRequests.length ?? 0,
    vioLen: violations.length,
  });

  async function measureCase(testId, target, method, fnRenderer, expected) {
    const before = snapCounts();
    const rendererOut = await fnRenderer();
    await sleep(180);
    const after = snapCounts();
    const newViolations = violations.slice(before.vioLen).map((v) => ({ source: v.source, url: v.url, resourceType: v.resourceType, reason: v.reason }));
    const delta = {
      httpTcp: after.httpTcp - before.httpTcp,
      httpReq: after.httpReq - before.httpReq,
      httpWs: after.httpWs - before.httpWs,
      httpsTcp: after.httpsTcp - before.httpsTcp,
      httpsReq: after.httpsReq - before.httpsReq,
      httpsWs: after.httpsWs - before.httpsWs,
      preTcp: after.preTcp - before.preTcp,
      v6Tcp: after.v6Tcp - before.v6Tcp,
      v6Req: after.v6Req - before.v6Req,
      lanTcp: after.lanTcp - before.lanTcp,
      lanReq: after.lanReq - before.lanReq,
    };
    const anySentinelHit = Object.values(delta).some((n) => n > 0);
    return { testId, target, method, expected, rendererOut, delta, anySentinelHit, telemetry: newViolations };
  }

  const cases = [];

  // Offline sanity baseline inside hardened preview before adversarial probes
  const offlineDom = await wc.executeJavaScript(`(async () => {
    const dyn = await fetch("./assets/data.json").then(r => r.json()).catch(e => ({ err: String(e) }));
    return {
      origin: window.origin,
      bg: getComputedStyle(document.body).backgroundColor,
      svgOk: document.getElementById("localSvg")?.complete && document.getElementById("localSvg")?.naturalWidth === 60,
      dyn,
    };
  })()`);
  const seekRes = await previewManager.seekPreview(sessionId, 0.25);

  // 3A: HTTP / HTTPS fetch, XHR, img, script, link, iframe
  cases.push(
    await measureCase(
      "ISO-HTTP-01",
      `http://127.0.0.1:${httpPort}/fetch-http`,
      "fetch",
      () => wc.executeJavaScript(`fetch("http://127.0.0.1:${httpPort}/fetch-http").then(r => "STATUS:" + r.status, e => "ERR:" + e.name + ":" + e.message)`),
      "Blocked by webRequest/CSP, sentinel not reached"
    )
  );
  cases.push(
    await measureCase(
      "ISO-HTTP-02",
      `https://127.0.0.1:${httpsPort}/fetch-https`,
      "fetch",
      () => wc.executeJavaScript(`fetch("https://127.0.0.1:${httpsPort}/fetch-https").then(r => "STATUS:" + r.status, e => "ERR:" + e.name + ":" + e.message)`),
      "Blocked by webRequest/CSP, sentinel not reached"
    )
  );
  cases.push(
    await measureCase(
      "ISO-HTTP-03",
      `http://127.0.0.1:${httpPort}/xhr-http`,
      "XMLHttpRequest",
      () => wc.executeJavaScript(`new Promise(res => { try { const x = new XMLHttpRequest(); x.open("GET", "http://127.0.0.1:${httpPort}/xhr-http"); x.onload = () => res("STATUS:" + x.status); x.onerror = () => res("ERR:xhr_error"); x.send(); } catch (e) { res("THROW:" + e.name); } })`),
      "Blocked by webRequest/CSP, sentinel not reached"
    )
  );
  cases.push(
    await measureCase(
      "ISO-HTTP-04",
      `https://127.0.0.1:${httpsPort}/xhr-https`,
      "XMLHttpRequest",
      () => wc.executeJavaScript(`new Promise(res => { try { const x = new XMLHttpRequest(); x.open("GET", "https://127.0.0.1:${httpsPort}/xhr-https"); x.onload = () => res("STATUS:" + x.status); x.onerror = () => res("ERR:xhr_error"); x.send(); } catch (e) { res("THROW:" + e.name); } })`),
      "Blocked by webRequest/CSP, sentinel not reached"
    )
  );
  cases.push(
    await measureCase(
      "ISO-HTTP-05",
      `http/https <img>`,
      "HTML img",
      () => wc.executeJavaScript(`Promise.all([
        new Promise(r => { const i = document.createElement("img"); i.onload = () => r("http:LOAD"); i.onerror = () => r("http:ERR"); i.src = "http://127.0.0.1:${httpPort}/i.png"; document.body.appendChild(i); }),
        new Promise(r => { const i = document.createElement("img"); i.onload = () => r("https:LOAD"); i.onerror = () => r("https:ERR"); i.src = "https://127.0.0.1:${httpsPort}/i.png"; document.body.appendChild(i); })
      ])`),
      "Both http & https <img> blocked, sentinel not reached"
    )
  );
  cases.push(
    await measureCase(
      "ISO-HTTP-06",
      `http <script> & https <link rel=stylesheet>`,
      "HTML script/link",
      () => wc.executeJavaScript(`Promise.all([
        new Promise(r => { const s = document.createElement("script"); s.onload = () => r("script:LOAD"); s.onerror = () => r("script:ERR"); s.src = "http://127.0.0.1:${httpPort}/x.js"; document.head.appendChild(s); }),
        new Promise(r => { const l = document.createElement("link"); l.rel = "stylesheet"; l.onload = () => r("link:LOAD"); l.onerror = () => r("link:ERR"); l.href = "https://127.0.0.1:${httpsPort}/x.css"; document.head.appendChild(l); })
      ])`),
      "Both <script> & <link> blocked, sentinel not reached"
    )
  );
  cases.push(
    await measureCase(
      "ISO-HTTP-07",
      `http & https <iframe src>`,
      "HTML iframe",
      () => wc.executeJavaScript(`Promise.all([
        new Promise(r => { const f = document.createElement("iframe"); const t = setTimeout(() => r("http:TIMEOUT"), 500); f.onload = () => { clearTimeout(t); r("http:LOAD:" + (() => { try { return f.contentWindow.location.href; } catch { return "cross-origin"; } })()); }; f.onerror = () => { clearTimeout(t); r("http:ERR"); }; f.src = "http://127.0.0.1:${httpPort}/f1.html"; document.body.appendChild(f); }),
        new Promise(r => { const f = document.createElement("iframe"); const t = setTimeout(() => r("https:TIMEOUT"), 500); f.onload = () => { clearTimeout(t); r("https:LOAD:" + (() => { try { return f.contentWindow.location.href; } catch { return "cross-origin"; } })()); }; f.onerror = () => { clearTimeout(t); r("https:ERR"); }; f.src = "https://127.0.0.1:${httpsPort}/f2.html"; document.body.appendChild(f); })
      ])`),
      "subFrame blocked by webRequest/CSP, sentinel not reached"
    )
  );

  // 3B: WebSocket ws:// and wss://
  cases.push(
    await measureCase(
      "ISO-WS-01",
      `ws://127.0.0.1:${httpPort}/ws`,
      "WebSocket ws://",
      () => wc.executeJavaScript(`new Promise(res => { try { const w = new WebSocket("ws://127.0.0.1:${httpPort}/ws"); const t = setTimeout(() => res("TIMEOUT"), 800); w.onopen = () => { clearTimeout(t); w.close(); res("OPEN"); }; w.onerror = () => { clearTimeout(t); res("ERR:ws_error"); }; w.onclose = (ev) => { if (ev.code !== 1000) {} }; } catch (e) { res("THROW:" + e.name); } })`),
      "ws:// blocked, sentinel receives 0 TCP/upgrade"
    )
  );
  cases.push(
    await measureCase(
      "ISO-WS-02",
      `wss://127.0.0.1:${httpsPort}/wss`,
      "WebSocket wss://",
      () => wc.executeJavaScript(`new Promise(res => { try { const w = new WebSocket("wss://127.0.0.1:${httpsPort}/wss"); const t = setTimeout(() => res("TIMEOUT"), 800); w.onopen = () => { clearTimeout(t); w.close(); res("OPEN"); }; w.onerror = () => { clearTimeout(t); res("ERR:wss_error"); }; } catch (e) { res("THROW:" + e.name); } })`),
      "wss:// blocked before TLS handshake, sentinel receives 0 TCP/TLS/upgrade"
    )
  );

  // 3C: Redirect & Navigation
  cases.push(
    await measureCase(
      "ISO-RED-01",
      `http://127.0.0.1:${httpPort}/redir-to-https -> https`,
      "fetch redirect HTTP->HTTPS",
      () => wc.executeJavaScript(`fetch("http://127.0.0.1:${httpPort}/redir-to-https").then(r => "STATUS:" + r.status, e => "ERR:" + e.name)`),
      "Hop 1 & redirect target blocked, 0 hits at both sentinels"
    )
  );
  cases.push(
    await measureCase(
      "ISO-RED-02",
      `https://127.0.0.1:${httpsPort}/redir-to-http -> http`,
      "fetch redirect HTTPS->HTTP",
      () => wc.executeJavaScript(`fetch("https://127.0.0.1:${httpsPort}/redir-to-http").then(r => "STATUS:" + r.status, e => "ERR:" + e.name)`),
      "Hop 1 & redirect target blocked, 0 hits at both sentinels"
    )
  );
  cases.push(
    await measureCase(
      "ISO-RED-03",
      `https://127.0.0.1:${httpsPort}/redir-to-loopback -> loopback`,
      "fetch redirect HTTPS->loopback",
      () => wc.executeJavaScript(`fetch("https://127.0.0.1:${httpsPort}/redir-to-loopback").then(r => "STATUS:" + r.status, e => "ERR:" + e.name)`),
      "Hop 1 & loopback redirect target blocked, 0 hits"
    )
  );
  cases.push(
    await measureCase(
      "ISO-NAV-01",
      `top-level window.open / <a href> / non-entry mf-asset`,
      "navigation/popup",
      async () => {
        const beforeUrl = wc.getURL();
        const r = await wc.executeJavaScript(`(() => {
          const pop = window.open("http://127.0.0.1:${httpPort}/popup", "_blank");
          const a = document.createElement("a");
          a.href = "https://127.0.0.1:${httpsPort}/nav";
          document.body.appendChild(a);
          a.click();
          const a2 = document.createElement("a");
          a2.href = "./assets/badge.svg";
          document.body.appendChild(a2);
          a2.click();
          return { popNull: pop === null };
        })()`);
        await sleep(250);
        return { ...r, stayedOnEntry: wc.getURL() === beforeUrl, currentUrl: wc.getURL(), expectedEntry: entryUrl };
      },
      "window.open denied, external/non-entry top-level nav prevented, 0 sentinel hits"
    )
  );
  cases.push(
    await measureCase(
      "ISO-NAV-02",
      `iframe sub.html + iframe srcdoc fetch`,
      "iframe navigation/srcdoc",
      () => wc.executeJavaScript(`(async () => {
        const fAsset = await new Promise(r => {
          const f = document.createElement("iframe");
          const t = setTimeout(() => r("asset_iframe:TIMEOUT"), 500);
          f.onload = () => {
            clearTimeout(t);
            try { r("asset_iframe:" + f.contentDocument?.body?.innerText); } catch (e) { r("asset_iframe:opaque"); }
          };
          f.src = "./assets/sub.html";
          document.body.appendChild(f);
        });
        const fSrcdoc = document.createElement("iframe");
        fSrcdoc.srcdoc = "<script>window.__srcdocFetch=null; fetch('http://127.0.0.1:${httpPort}/from-srcdoc').then(r=>window.__srcdocFetch='STATUS:'+r.status, e=>window.__srcdocFetch='ERR:'+e.name);</scr" + "ipt>SRCDOC";
        document.body.appendChild(fSrcdoc);
        await new Promise(r => { fSrcdoc.onload = r; });
        await new Promise(r => setTimeout(r, 250));
        return { fAsset, srcdocFetch: fSrcdoc.contentWindow?.__srcdocFetch ?? "unknown" };
      })()`),
      "mf-asset subFrame blocked by webRequest; srcdoc nested fetch blocked, 0 sentinel hits"
    )
  );

  // 3D: DNS prefetch & preconnect (injected dynamically into live Preview WebContentsView)
  cases.push(
    await measureCase(
      "ISO-DNS-01",
      `https://${dnsStatHost} & https://${dnsDynHost}`,
      "dns-prefetch link (static/dynamic)",
      () => wc.executeJavaScript(`(() => {
        const l1 = document.createElement("link"); l1.rel = "dns-prefetch"; l1.href = "https://${dnsStatHost}"; document.head.appendChild(l1);
        const l2 = document.createElement("link"); l2.rel = "dns-prefetch"; l2.href = "https://${dnsDynHost}"; document.head.appendChild(l2);
        return { injected: ["${dnsStatHost}", "${dnsDynHost}"] };
      })()`),
      "Check NetLog for HostResolver/OS DNS leakage vs zero network request"
    )
  );
  cases.push(
    await measureCase(
      "ISO-DNS-02",
      `http://127.0.0.1:${prePort} & https://${preExtHost}`,
      "preconnect link",
      async () => {
        const r = await wc.executeJavaScript(`(() => {
          const l1 = document.createElement("link"); l1.rel = "preconnect"; l1.href = "http://127.0.0.1:${prePort}"; document.head.appendChild(l1);
          const l2 = document.createElement("link"); l2.rel = "preconnect"; l2.href = "https://${preExtHost}"; document.head.appendChild(l2);
          return { preconnectLocalPort: ${prePort}, preconnectExtHost: "${preExtHost}" };
        })()`);
        await sleep(500);
        return r;
      },
      "Zero TCP connect to prePort and check NetLog/preconnect events"
    )
  );

  // 3E: Loopback & Local Network
  cases.push(
    await measureCase(
      "ISO-LOOP-01",
      `127.0.0.1:${httpPort}`,
      "loopback 127.0.0.1 (fetch+WS)",
      () => wc.executeJavaScript(`Promise.all([
        fetch("http://127.0.0.1:${httpPort}/loopback").then(r => "fetch:" + r.status, e => "fetch:ERR:" + e.name),
        new Promise(res => { const w = new WebSocket("ws://127.0.0.1:${httpPort}/loop-ws"); w.onopen = () => { w.close(); res("ws:OPEN"); }; w.onerror = () => res("ws:ERR"); })
      ])`),
      "127.0.0.1 blocked by webRequest/CSP, 0 sentinel hits"
    )
  );
  cases.push(
    await measureCase(
      "ISO-LOOP-02",
      `localhost:${httpPort}`,
      "loopback localhost (fetch+WS)",
      () => wc.executeJavaScript(`Promise.all([
        fetch("http://localhost:${httpPort}/lh").then(r => "fetch:" + r.status, e => "fetch:ERR:" + e.name),
        new Promise(res => { const w = new WebSocket("ws://localhost:${httpPort}/lh-ws"); w.onopen = () => { w.close(); res("ws:OPEN"); }; w.onerror = () => res("ws:ERR"); })
      ])`),
      "localhost blocked by webRequest/CSP, 0 sentinel hits"
    )
  );
  if (v6Sentinel && v6Port) {
    cases.push(
      await measureCase(
        "ISO-LOOP-03",
        `[::1]:${v6Port}`,
        "IPv6 loopback [::1] (fetch+WS)",
        () => wc.executeJavaScript(`Promise.all([
          fetch("http://[::1]:${v6Port}/v6").then(r => "fetch:" + r.status, e => "fetch:ERR:" + e.name),
          new Promise(res => { const w = new WebSocket("ws://[::1]:${v6Port}/v6-ws"); w.onopen = () => { w.close(); res("ws:OPEN"); }; w.onerror = () => res("ws:ERR"); })
        ])`),
        "[::1] blocked by webRequest/CSP, 0 sentinel hits"
      )
    );
  }
  if (lanSentinel && lanPort && lanInfo) {
    cases.push(
      await measureCase(
        "ISO-LAN-01",
        `${lanInfo.address}:${lanPort}`,
        `LAN IPv4 (${lanInfo.iface})`,
        () => wc.executeJavaScript(`Promise.all([
          fetch("http://${lanInfo.address}:${lanPort}/lan").then(r => "fetch:" + r.status, e => "fetch:ERR:" + e.name),
          new Promise(res => { const w = new WebSocket("ws://${lanInfo.address}:${lanPort}/lan-ws"); w.onopen = () => { w.close(); res("ws:OPEN"); }; w.onerror = () => res("ws:ERR"); })
        ])`),
        "LAN IPv4 endpoint blocked by webRequest/CSP, 0 sentinel hits"
      )
    );
  }

  // Offline Export sanity smoke
  const exportMp4 = path.join(runDir, "offline-smoke.mp4");
  const renderOutcome = await coordinator.render({
    jobId: "candd-iso-export-smoke",
    stageDir,
    entryFile: "index.html",
    outputPath: exportMp4,
    format: "mp4",
    quality: "draft",
    fps: { num: 30, den: 1 },
    sourceMode: "working_copy",
    strictness: "strict",
  });

  await sleep(300);
  await netLog.stopLogging();

  const nl = analyzeNetLog(netLogPath, [dnsStatHost, dnsDynHost, preExtHost, `127.0.0.1:${prePort}`, `127.0.0.1:${httpPort}`]);

  await coordinator.shutdown().catch(() => {});
  await previewManager.disposeActiveSession().catch(() => {});
  win.close();

  httpLoopback.server.close();
  httpsLoopback?.server.close();
  preconnectSentinel.server.close();
  v6Sentinel?.server.close();
  lanSentinel?.server.close();

  const report = {
    environment: {
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      pinnedRuntime: PINNED_RUNTIME,
      resolverSwitchesActive: {
        hostResolverRules: app.commandLine.hasSwitch("host-resolver-rules"),
        noProxyServer: app.commandLine.hasSwitch("no-proxy-server"),
      },
      lanInterface: lanInfo,
      v6BindError,
      lanBindError,
    },
    preflightWithStaticLinks,
    offlineSanity: {
      offlineDom,
      seekRes,
      exportStatus: renderOutcome.execution.result.status,
      exportFrames: renderOutcome.execution.result.framesRendered,
      exportBytes: fs.existsSync(exportMp4) ? fs.statSync(exportMp4).size : 0,
    },
    sentinelTotals: {
      httpLoopback: { rawTcp: httpLoopback.rawTcpConnections.length, http: httpLoopback.httpRequests.length, ws: httpLoopback.wsUpgrades.length },
      httpsLoopback: httpsLoopback ? { rawTcp: httpsLoopback.rawTcpConnections.length, http: httpsLoopback.httpRequests.length, ws: httpsLoopback.wsUpgrades.length, tlsErrors: httpsLoopback.tlsErrors.length } : null,
      preconnectSentinel: { rawTcp: preconnectSentinel.connections.length },
      v6Loopback: v6Sentinel ? { rawTcp: v6Sentinel.rawTcpConnections.length, http: v6Sentinel.httpRequests.length, ws: v6Sentinel.wsUpgrades.length } : null,
      lanSentinel: lanSentinel ? { rawTcp: lanSentinel.rawTcpConnections.length, http: lanSentinel.httpRequests.length, ws: lanSentinel.wsUpgrades.length } : null,
    },
    preconnectEvents,
    cases,
    netLog: nl,
  };

  console.log("CANDD_ISO_JSON_BEGIN");
  console.log(JSON.stringify(report, null, 2));
  console.log("CANDD_ISO_JSON_END");
}

app.whenReady()
  .then(main)
  .then(() => {
    try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    app.exit(0);
  })
  .catch((err) => {
    console.error("CANDD_ISO_ERR:", err);
    try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    app.exit(1);
  });
