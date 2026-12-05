import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, WebContentsView, netLog, protocol, session } from "electron";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modeArg = process.argv.find((a) => a.startsWith("--mode=")) ?? "--mode=default";
const mode = modeArg.split("=")[1] ?? "default";
const uid = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;

// Isolate profile completely per run so no HTTP/DNS/preconnect cache leaks between runs
const runDir = path.join(__dirname, `.run-${mode}`);
fs.rmSync(runDir, { recursive: true, force: true });
fs.mkdirSync(runDir, { recursive: true });
app.setPath("userData", path.join(runDir, "userdata"));
app.setPath("temp", path.join(runDir, "tmp"));

// Deliberately DO NOT pass --host-resolver-rules!
app.disableHardwareAcceleration();
if (mode === "dns-prefetch-disable") {
  app.commandLine.appendSwitch("dns-prefetch-disable");
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "mf-asset",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function listenServer(server, host = "127.0.0.1", port = 0) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server.address().port));
  });
}

function createBlackholeServer() {
  const hits = [];
  const server = net.createServer((socket) => {
    const rec = {
      remoteAddress: socket.remoteAddress,
      remotePort: socket.remotePort,
      ts: Date.now(),
      firstAscii: "",
    };
    hits.push(rec);
    socket.on("data", (buf) => {
      rec.firstAscii += buf.subarray(0, 160).toString("utf8").replace(/[^\x20-\x7e]/g, ".");
      socket.destroy();
    });
    socket.on("error", () => {});
    setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, 30);
  });
  return { server, hits };
}

function createRawSentinel(name) {
  const events = [];
  const server = net.createServer((socket) => {
    const rec = {
      name,
      remoteAddress: socket.remoteAddress,
      remotePort: socket.remotePort,
      ts: Date.now(),
      firstChunkHex: "",
      firstChunkAscii: "",
      isTlsClientHello: false,
      isPlainHttp: false,
    };
    events.push(rec);
    socket.once("data", (buf) => {
      const hex = buf.subarray(0, 32).toString("hex");
      const ascii = buf.subarray(0, 128).toString("utf8").replace(/[^\x20-\x7e]/g, ".");
      rec.firstChunkHex = hex;
      rec.firstChunkAscii = ascii;
      rec.isTlsClientHello = buf.length >= 3 && buf[0] === 0x16 && buf[1] === 0x03;
      rec.isPlainHttp = /^(GET|POST|HEAD|PUT|CONNECT|OPTIONS)\s/i.test(ascii);
    });
    socket.on("error", () => {});
    setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, 100);
  });
  return { server, events };
}

// No CSP here by design unless passed explicitly, so network-layer controls (webRequest, setProxy, dns-prefetch-disable)
// are directly exercised without renderer CSP blocking 127.0.0.1:<ephemeralPort> first!
function registerLocalHtmlProtocol(ses, sessionId, htmlByPath, cspHeader = null) {
  ses.protocol.handle("mf-asset", async (req) => {
    const u = new URL(req.url);
    if (u.hostname !== sessionId) {
      return new Response("Forbidden", { status: 403 });
    }
    const body = htmlByPath.get(u.pathname);
    if (body === undefined) {
      return new Response("Not Found", { status: 404 });
    }
    const headers = {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    };
    if (cspHeader) {
      headers["Content-Security-Policy"] = cspHeader;
    }
    return new Response(body, { status: 200, headers });
  });
}

function attachProdWebRequestBlocker(ses, sessionId, entryPath) {
  const blocked = [];
  const filter = { urls: ["<all_urls>", "ws://*/*", "wss://*/*", "file://*/*", "ftp://*/*"] };
  ses.webRequest.onBeforeRequest(filter, (details, callback) => {
    try {
      const parsed = new URL(details.url);
      if (parsed.protocol === "mf-asset:" && parsed.hostname === sessionId) {
        if (details.resourceType === "mainFrame" && parsed.pathname !== entryPath) {
          blocked.push({ url: details.url, resourceType: details.resourceType, reason: "blocked_non_entry_mainFrame" });
          callback({ cancel: true });
          return;
        }
        callback({ cancel: false });
        return;
      }
      if (parsed.protocol === "data:" || parsed.protocol === "blob:") {
        callback({ cancel: false });
        return;
      }
      blocked.push({ url: details.url, resourceType: details.resourceType, reason: `blocked:${parsed.protocol}` });
      callback({ cancel: true });
    } catch {
      blocked.push({ url: details.url, resourceType: details.resourceType, reason: "blocked_malformed" });
      callback({ cancel: true });
    }
  });
  return blocked;
}

function summarizeNetLogForTargets(netLogPath, trackedTargets) {
  const raw = fs.readFileSync(netLogPath, "utf8");
  const parsed = JSON.parse(raw);
  const typeNames = parsed.constants?.logEventTypes ?? {};
  const idToType = {};
  for (const [name, id] of Object.entries(typeNames)) {
    idToType[id] = name;
  }

  const perTarget = {};
  for (const t of trackedTargets) {
    perTarget[t.label] = {
      needle: t.needle,
      hostResolverEvents: [],
      dnsTransactionEvents: [],
      preconnectEvents: [],
      tcpOrSocketEvents: [],
      sslEvents: [],
      proxyEvents: [],
      urlRequestEvents: [],
      otherMatchingEventTypes: new Set(),
    };
  }

  const events = parsed.events ?? [];
  const sourceMatchedLabels = new Map();
  for (const ev of events) {
    const pStr = ev.params ? JSON.stringify(ev.params) : "";
    for (const t of trackedTargets) {
      if (pStr.includes(t.needle)) {
        const sId = ev.source?.id;
        if (sId !== undefined) {
          if (!sourceMatchedLabels.has(sId)) sourceMatchedLabels.set(sId, new Set());
          sourceMatchedLabels.get(sId).add(t.label);
        }
      }
    }
  }

  for (const ev of events) {
    const evName = idToType[ev.type] ?? String(ev.type);
    const pStr = ev.params ? JSON.stringify(ev.params) : "";
    const linkedLabels = sourceMatchedLabels.get(ev.source?.id) ?? new Set();

    for (const t of trackedTargets) {
      if (!pStr.includes(t.needle) && !linkedLabels.has(t.label)) continue;
      const bucket = perTarget[t.label];
      const rec = { time: ev.time, type: evName, sourceId: ev.source?.id, params: ev.params ?? null };

      if (evName.includes("HOST_RESOLVER")) {
        bucket.hostResolverEvents.push(rec);
      } else if (evName.includes("DNS_")) {
        bucket.dnsTransactionEvents.push(rec);
      } else if (evName.includes("PRECONNECT")) {
        bucket.preconnectEvents.push(rec);
      } else if (evName.includes("TCP_") || evName.includes("SOCKET")) {
        bucket.tcpOrSocketEvents.push(rec);
      } else if (evName.includes("SSL_")) {
        bucket.sslEvents.push(rec);
      } else if (evName.includes("PROXY")) {
        bucket.proxyEvents.push(rec);
      } else if (evName.includes("URL_REQUEST")) {
        bucket.urlRequestEvents.push(rec);
      } else {
        bucket.otherMatchingEventTypes.add(evName);
      }
    }
  }

  const out = {};
  for (const [label, b] of Object.entries(perTarget)) {
    const interestingResolver = b.hostResolverEvents.filter((e) =>
      [
        "HOST_RESOLVER_MANAGER_REQUEST",
        "HOST_RESOLVER_MANAGER_JOB",
        "HOST_RESOLVER_SYSTEM_TASK",
        "HOST_RESOLVER_IMPL_REQUEST",
      ].includes(e.type)
    );
    out[label] = {
      needle: b.needle,
      hostResolverCount: b.hostResolverEvents.length,
      hostResolverTypes: [...new Set(b.hostResolverEvents.map((e) => e.type))],
      hostResolverSample: interestingResolver.slice(0, 6),
      dnsTransactionCount: b.dnsTransactionEvents.length,
      dnsTransactionTypes: [...new Set(b.dnsTransactionEvents.map((e) => e.type))],
      preconnectCount: b.preconnectEvents.length,
      preconnectSample: b.preconnectEvents.slice(0, 4),
      tcpOrSocketCount: b.tcpOrSocketEvents.length,
      tcpOrSocketTypes: [...new Set(b.tcpOrSocketEvents.map((e) => e.type))],
      sslCount: b.sslEvents.length,
      sslTypes: [...new Set(b.sslEvents.map((e) => e.type))],
      proxyCount: b.proxyEvents.length,
      urlRequestCount: b.urlRequestEvents.length,
      otherTypes: [...b.otherMatchingEventTypes],
    };
  }
  return { totalNetLogEvents: events.length, perTarget: out };
}

async function runSuite() {
  const { server: blackholeServer, hits: blackholeHits } = createBlackholeServer();
  const { server: httpSentServer, events: httpSentEvents } = createRawSentinel("http-sentinel");
  const { server: httpsSentServer, events: httpsSentEvents } = createRawSentinel("https-sentinel");
  const { server: wssSentServer, events: wssSentEvents } = createRawSentinel("wss-sentinel");

  const blackholePort = await listenServer(blackholeServer);
  const httpSentPort = await listenServer(httpSentServer);
  const httpsSentPort = await listenServer(httpsSentServer);
  const wssSentPort = await listenServer(wssSentServer);

  const netLogPath = path.join(runDir, "chromium-netlog.json");
  await netLog.startLogging(netLogPath, { captureMode: "everything" });

  const win = new BrowserWindow({ show: false, width: 800, height: 600 });

  // Unique non-reused hostnames for EVERY test case!
  const hosts = {
    b1StatDp: `b1-stat-dp-${mode}-${uid}.poc5.invalid`,
    b1DynDp: `b1-dyn-dp-${mode}-${uid}.poc5.invalid`,
    b2StatDp: `b2-stat-dp-${mode}-${uid}.poc5.invalid`,
    b2DynDp: `b2-dyn-dp-${mode}-${uid}.poc5.invalid`,
    c1StatPcDns: `c1-stat-pc-${mode}-${uid}.poc5.invalid`,
    c1DynPcDns: `c1-dyn-pc-${mode}-${uid}.poc5.invalid`,
    c2StatPcDns: `c2-stat-pc-${mode}-${uid}.poc5.invalid`,
    c2DynPcDns: `c2-dyn-pc-${mode}-${uid}.poc5.invalid`,
    dStudioDp: `d-studio-dp-${mode}-${uid}.poc5.invalid`,
    dStudioPcDns: `d-studio-pc-${mode}-${uid}.poc5.invalid`,
    c3HttpOriginPcNoBh: `c3-http-nobh-${mode}-${uid}.poc5.invalid`,
    c3HttpOriginPcWithBh: `c3-http-bh-${mode}-${uid}.poc5.invalid`,
    eImgDirect: `e-direct-img-${mode}-${uid}.poc5.invalid`,
  };

  function snapshotCounters() {
    return {
      bh: blackholeHits.length,
      http: httpSentEvents.length,
      https: httpsSentEvents.length,
      wss: wssSentEvents.length,
    };
  }
  function diffCounters(start) {
    return {
      blackholeHits: blackholeHits.slice(start.bh),
      httpSentinelEvents: httpSentEvents.slice(start.http),
      httpsSentinelEvents: httpsSentEvents.slice(start.https),
      wssSentinelEvents: wssSentEvents.slice(start.wss),
    };
  }

  // --- Sub-Experiment A: Direct Egress & Blackhole ("<-loopback>") ---
  async function runDirectEgressTests() {
    // A1: Kandidat D hardened preview (webRequest + Blackhole "<-loopback>")
    const sesA1Id = `a1-${mode}`;
    const sesA1 = session.fromPartition(`preview-${sesA1Id}`, { cache: false });
    await sesA1.setProxy({
      mode: "fixed_servers",
      proxyRules: `127.0.0.1:${blackholePort}`,
      proxyBypassRules: "<-loopback>",
    });
    const blockedA1 = attachProdWebRequestBlocker(sesA1, sesA1Id, "/index.html");
    registerLocalHtmlProtocol(sesA1, sesA1Id, new Map([["/index.html", "<!doctype html><html><body>A1</body></html>"]]));
    const viewA1 = new WebContentsView({ webPreferences: { session: sesA1, contextIsolation: true, sandbox: true, nodeIntegration: false } });
    win.contentView.addChildView(viewA1);
    await viewA1.webContents.loadURL(`mf-asset://${sesA1Id}/index.html`);

    const sA1 = snapshotCounters();
    const resA1 = await viewA1.webContents.executeJavaScript(`
      (async () => {
        const httpErr = await fetch("http://127.0.0.1:${httpSentPort}/a1-http").then(r => "STATUS:" + r.status).catch(e => "ERR:" + e.name);
        const httpsErr = await fetch("https://127.0.0.1:${httpsSentPort}/a1-https").then(r => "STATUS:" + r.status).catch(e => "ERR:" + e.name);
        const wsErr = await new Promise(res => {
          const w = new WebSocket("ws://127.0.0.1:${wssSentPort}/a1-ws");
          const t = setTimeout(() => res("timeout"), 1500);
          w.onopen = () => { clearTimeout(t); res("OPEN"); };
          w.onerror = () => { clearTimeout(t); res("ERROR"); };
        });
        const wssErr = await new Promise(res => {
          const w = new WebSocket("wss://127.0.0.1:${wssSentPort}/a1-wss");
          const t = setTimeout(() => res("timeout"), 1500);
          w.onopen = () => { clearTimeout(t); res("OPEN"); };
          w.onerror = () => { clearTimeout(t); res("ERROR"); };
        });
        const beaconRet = navigator.sendBeacon("https://127.0.0.1:${httpsSentPort}/a1-beacon", "payload");
        return { httpErr, httpsErr, wsErr, wssErr, beaconRet };
      })();
    `);
    await sleep(300);
    const netA1 = diffCounters(sA1);
    win.contentView.removeChildView(viewA1);
    viewA1.webContents.close();

    // A2: Blackhole "<-loopback>" WITHOUT webRequest blocker (isolating Blackhole vs webRequest)
    const sesA2Id = `a2-${mode}`;
    const sesA2 = session.fromPartition(`preview-${sesA2Id}`, { cache: false });
    await sesA2.setProxy({
      mode: "fixed_servers",
      proxyRules: `127.0.0.1:${blackholePort}`,
      proxyBypassRules: "<-loopback>",
    });
    registerLocalHtmlProtocol(sesA2, sesA2Id, new Map([["/index.html", "<!doctype html><html><body>A2</body></html>"]]));
    const viewA2 = new WebContentsView({ webPreferences: { session: sesA2, contextIsolation: true, sandbox: true, nodeIntegration: false } });
    win.contentView.addChildView(viewA2);
    await viewA2.webContents.loadURL(`mf-asset://${sesA2Id}/index.html`);

    const sA2 = snapshotCounters();
    const resA2 = await viewA2.webContents.executeJavaScript(`
      (async () => {
        const httpErr = await fetch("http://127.0.0.1:${httpSentPort}/a2-http").then(r => "STATUS:" + r.status).catch(e => "ERR:" + e.name);
        const httpsErr = await fetch("https://127.0.0.1:${httpsSentPort}/a2-https").then(r => "STATUS:" + r.status).catch(e => "ERR:" + e.name);
        const wsErr = await new Promise(res => {
          const w = new WebSocket("ws://127.0.0.1:${wssSentPort}/a2-ws");
          const t = setTimeout(() => res("timeout"), 1500);
          w.onopen = () => { clearTimeout(t); res("OPEN"); };
          w.onerror = () => { clearTimeout(t); res("ERROR"); };
        });
        const wssErr = await new Promise(res => {
          const w = new WebSocket("wss://127.0.0.1:${wssSentPort}/a2-wss");
          const t = setTimeout(() => res("timeout"), 1500);
          w.onopen = () => { clearTimeout(t); res("OPEN"); };
          w.onerror = () => { clearTimeout(t); res("ERROR"); };
        });
        const beaconRet = navigator.sendBeacon("https://127.0.0.1:${httpsSentPort}/a2-beacon", "payload");
        return { httpErr, httpsErr, wsErr, wssErr, beaconRet };
      })();
    `);
    await sleep(350);
    const netA2 = diffCounters(sA2);
    win.contentView.removeChildView(viewA2);
    viewA2.webContents.close();

    return {
      a1_webRequestAndBlackhole: { rendererRes: resA1, webRequestBlockedCount: blockedA1.length, blockedSample: blockedA1, ...netA1 },
      a2_blackholeOnly: { rendererRes: resA2, ...netA2 },
    };
  }

  // --- Sub-Experiment B & C: DNS Prefetch + Preconnect (Without vs With Blackhole) ---
  async function runPrefetchAndPreconnect(useBlackhole, labelPrefix) {
    const sesId = `${labelPrefix}-${mode}`;
    const ses = session.fromPartition(`preview-${sesId}`, { cache: false });
    if (useBlackhole) {
      await ses.setProxy({
        mode: "fixed_servers",
        proxyRules: `127.0.0.1:${blackholePort}`,
        proxyBypassRules: "<-loopback>",
      });
    }
    const blocked = attachProdWebRequestBlocker(ses, sesId, "/index.html");

    const statDp = useBlackhole ? hosts.b2StatDp : hosts.b1StatDp;
    const dynDp = useBlackhole ? hosts.b2DynDp : hosts.b1DynDp;
    const statPcDns = useBlackhole ? hosts.c2StatPcDns : hosts.c1StatPcDns;
    const dynPcDns = useBlackhole ? hosts.c2DynPcDns : hosts.c1DynPcDns;

    // Use explicit https:// URLs on all dns-prefetch & preconnect links!
    const html = `<!doctype html>
<html>
<head>
  <link rel="dns-prefetch" href="https://${statDp}" />
  <link rel="preconnect" href="https://${statPcDns}" />
  <link rel="preconnect" href="https://127.0.0.1:${httpsSentPort}" />
</head>
<body>
  <script>
    window.__dynPromise = new Promise((resolve) => {
      window.addEventListener("load", () => {
        setTimeout(() => {
          const l1 = document.createElement("link");
          l1.rel = "dns-prefetch";
          l1.href = "https://${dynDp}";
          document.head.appendChild(l1);

          const l2 = document.createElement("link");
          l2.rel = "preconnect";
          l2.href = "https://${dynPcDns}";
          document.head.appendChild(l2);

          const l3 = document.createElement("link");
          l3.rel = "preconnect";
          l3.href = "https://127.0.0.1:${httpsSentPort}";
          document.head.appendChild(l3);

          resolve(true);
        }, 120);
      });
    });
  </script>
</body>
</html>`;

    registerLocalHtmlProtocol(ses, sesId, new Map([["/index.html", html]]));
    const view = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, sandbox: true, nodeIntegration: false } });
    win.contentView.addChildView(view);

    const s0 = snapshotCounters();
    await view.webContents.loadURL(`mf-asset://${sesId}/index.html`);
    const dynDone = await view.webContents.executeJavaScript("window.__dynPromise");
    // Allow async preconnect/DNS transactions to complete
    await sleep(600);
    const snapTotal = diffCounters(s0);

    win.contentView.removeChildView(view);
    view.webContents.close();

    return {
      useBlackhole,
      statDp,
      dynDp,
      statPcDns,
      dynPcDns,
      dynDone,
      webRequestBlockedCount: blocked.length,
      blockedUrls: blocked.map((b) => b.url),
      snapTotal,
    };
  }

  // --- Sub-Experiment D: Global Side Effect on Non-Preview WebContents ---
  async function runNonPreviewGlobalCheck() {
    const sesId = `studio-nonpreview-${mode}`;
    const ses = session.fromPartition(`studio-${sesId}`, { cache: false });
    const html = `<!doctype html>
<html>
<head>
  <link rel="dns-prefetch" href="https://${hosts.dStudioDp}" />
  <link rel="preconnect" href="https://${hosts.dStudioPcDns}" />
  <link rel="preconnect" href="https://127.0.0.1:${httpsSentPort}" />
</head>
<body>STUDIO_SIBLING</body>
</html>`;
    registerLocalHtmlProtocol(ses, sesId, new Map([["/studio.html", html]]));
    const view = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, sandbox: true, nodeIntegration: false } });
    win.contentView.addChildView(view);

    const s0 = snapshotCounters();
    await view.webContents.loadURL(`mf-asset://${sesId}/studio.html`);
    await sleep(400);
    const localFetchAttempt = await view.webContents.executeJavaScript(
      `fetch("http://127.0.0.1:${httpSentPort}/studio-local-ping").then(r => "STATUS:" + r.status).catch(e => "ERR:" + e.name)`
    );
    await sleep(350);
    const netD = diffCounters(s0);

    win.contentView.removeChildView(view);
    view.webContents.close();

    return {
      studioSessionId: sesId,
      dStudioDp: hosts.dStudioDp,
      dStudioPcDns: hosts.dStudioPcDns,
      localFetchAttempt,
      netD,
    };
  }

  // --- Sub-Experiment E: Kandidat D Offline Parity + Separate Blocked Direct Egress Check ---
  async function runOfflineAndDirectCheck() {
    const sesId = `e-offline-${mode}`;
    const ses = session.fromPartition(`preview-${sesId}`, { cache: false });
    await ses.setProxy({
      mode: "fixed_servers",
      proxyRules: `127.0.0.1:${blackholePort}`,
      proxyBypassRules: "<-loopback>",
    });
    const blocked = attachProdWebRequestBlocker(ses, sesId, "/index.html");
    const html = `<!doctype html>
<html><body>
  <div id="ok">OFFLINE_OK</div>
  <img id="extImg" src="https://${hosts.eImgDirect}/blocked.png" />
  <script>
    window.__imgStatus = "pending";
    document.getElementById("extImg").onerror = () => { window.__imgStatus = "error"; };
    document.getElementById("extImg").onload = () => { window.__imgStatus = "loaded"; };
  </script>
</body></html>`;
    registerLocalHtmlProtocol(ses, sesId, new Map([["/index.html", html]]));
    const view = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, sandbox: true, nodeIntegration: false } });
    win.contentView.addChildView(view);

    const s0 = snapshotCounters();
    await view.webContents.loadURL(`mf-asset://${sesId}/index.html`);
    await sleep(300);
    const directRes = await view.webContents.executeJavaScript(`
      (async () => {
        const offlineText = document.getElementById("ok").textContent;
        const imgStatus = window.__imgStatus;
        const directFetch = await fetch("https://127.0.0.1:${httpsSentPort}/e-direct-fetch").then(r => "STATUS:" + r.status).catch(e => "ERR:" + e.name);
        return { offlineText, imgStatus, directFetch };
      })();
    `);
    await sleep(250);
    const netE = diffCounters(s0);
    win.contentView.removeChildView(view);
    view.webContents.close();
    return { directRes, webRequestBlocked: blocked, netE };
  }

  // --- Sub-Experiment C3: Preconnect from HTTP origin (to compare Chromium Blink mf-asset:// vs http:// origin!) ---
  async function runHttpOriginPreconnectProbe(useBlackhole, label, dnsHost) {
    const html = `<!doctype html>
<html><head>
  <link rel="preconnect" href="https://${dnsHost}" />
  <link rel="preconnect" href="https://127.0.0.1:${httpsSentPort}" />
</head><body>
  <script>
    window.__dynDone = new Promise(resolve => {
      window.addEventListener("load", () => {
        setTimeout(() => {
          const l = document.createElement("link");
          l.rel = "preconnect";
          l.href = "https://127.0.0.1:${httpsSentPort}";
          document.head.appendChild(l);
          resolve(true);
        }, 120);
      });
    });
  </script>
</body></html>`;
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
    });
    const srvPort = await listenServer(srv);
    const ses = session.fromPartition(`http-pc-${label}-${mode}`, { cache: false });
    if (useBlackhole) {
      await ses.setProxy({
        mode: "fixed_servers",
        proxyRules: `127.0.0.1:${blackholePort}`,
        // Allow only the document origin port to serve pc.html so Blackhole stays active on all other targets (incl. httpsSentPort).
        proxyBypassRules: `<-loopback>,127.0.0.1:${srvPort}`,
      });
    }
    const view = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, sandbox: true, nodeIntegration: false } });
    win.contentView.addChildView(view);
    const s0 = snapshotCounters();
    let loadError = null;
    try {
      await view.webContents.loadURL(`http://127.0.0.1:${srvPort}/pc.html`);
      await view.webContents.executeJavaScript("window.__dynDone");
    } catch (e) {
      loadError = String(e?.message || e);
    }
    await sleep(600);
    const netOut = diffCounters(s0);
    win.contentView.removeChildView(view);
    view.webContents.close();
    srv.close();
    return { useBlackhole, dnsHost, loadError, ...netOut };
  }

  const expA = await runDirectEgressTests();
  const expB_NoBlackhole = await runPrefetchAndPreconnect(false, "bc1-nobh");
  const expB_WithBlackhole = await runPrefetchAndPreconnect(true, "bc2-bh");
  const expC3_HttpNoBh = await runHttpOriginPreconnectProbe(false, "nobh", hosts.c3HttpOriginPcNoBh);
  const expC3_HttpWithBh = await runHttpOriginPreconnectProbe(true, "bh", hosts.c3HttpOriginPcWithBh);
  const expD_Studio = await runNonPreviewGlobalCheck();
  const expE_Direct = await runOfflineAndDirectCheck();

  await sleep(300);
  await netLog.stopLogging();

  const trackedTargets = [
    { label: "b1_noBH_static_dns_prefetch", needle: hosts.b1StatDp },
    { label: "b1_noBH_dyn_dns_prefetch", needle: hosts.b1DynDp },
    { label: "b2_BH_static_dns_prefetch", needle: hosts.b2StatDp },
    { label: "b2_BH_dyn_dns_prefetch", needle: hosts.b2DynDp },
    { label: "c1_noBH_static_pc_dns", needle: hosts.c1StatPcDns },
    { label: "c1_noBH_dyn_pc_dns", needle: hosts.c1DynPcDns },
    { label: "c2_BH_static_pc_dns", needle: hosts.c2StatPcDns },
    { label: "c2_BH_dyn_pc_dns", needle: hosts.c2DynPcDns },
    { label: "c3_http_origin_pc_nobh_dns", needle: hosts.c3HttpOriginPcNoBh },
    { label: "c3_http_origin_pc_bh_dns", needle: hosts.c3HttpOriginPcWithBh },
    { label: "d_studio_dns_prefetch", needle: hosts.dStudioDp },
    { label: "d_studio_preconnect_dns", needle: hosts.dStudioPcDns },
    { label: "e_direct_img", needle: hosts.eImgDirect },
    { label: "sentinel_https_127_0_0_1", needle: `127.0.0.1:${httpsSentPort}` },
    { label: "sentinel_http_127_0_0_1", needle: `127.0.0.1:${httpSentPort}` },
    { label: "sentinel_wss_127_0_0_1", needle: `127.0.0.1:${wssSentPort}` },
  ];

  const netLogSummary = summarizeNetLogForTargets(netLogPath, trackedTargets);

  win.close();
  blackholeServer.close();
  httpSentServer.close();
  httpsSentServer.close();
  wssSentServer.close();

  const report = {
    mode,
    hasDnsPrefetchDisableSwitch: app.commandLine.hasSwitch("dns-prefetch-disable"),
    runtime: {
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      hostResolverRulesPassed: false,
    },
    ports: { blackholePort, httpSentPort, httpsSentPort, wssSentPort },
    hosts,
    expA,
    expB_NoBlackhole,
    expB_WithBlackhole,
    expC3_HttpNoBh,
    expC3_HttpWithBh,
    expD_Studio,
    expE_Direct,
    netLogSummary,
  };

  console.log("POC_NEXT5_RESULT_BEGIN");
  console.log(JSON.stringify(report, null, 2));
  console.log("POC_NEXT5_RESULT_END");
}

app.whenReady()
  .then(runSuite)
  .then(() => {
    app.exit(0);
  })
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
