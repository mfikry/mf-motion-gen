import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, WebContentsView, protocol, session } from "electron";
import { ensureFontFixtures, ensureMp4Fixture, ensureTlsCert } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(__dirname, "fixtures");
app.setPath("userData", path.join(__dirname, ".userdata"));
app.setPath("temp", path.join(__dirname, ".tmp"));
app.commandLine.appendSwitch("enable-logging", "stderr");

// 1. Register mf-asset:// identically to production src/main/security/assetProtocolHandler.ts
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

// Resolve synthetic external hostnames cleanly to loopback without external network DNS
app.commandLine.appendSwitch(
  "host-resolver-rules",
  [
    "MAP poc-origin.test 127.0.0.1",
    "MAP escape.poc.test 127.0.0.1",
    "MAP ws-escape.poc.test 127.0.0.1",
    "MAP prefetch.poc.test 127.0.0.1",
    "MAP alt-target.poc.test 127.0.0.1",
  ].join(", ")
);
app.disableHardwareAcceleration();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function listenServer(server, host = "127.0.0.1", port = 0) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server.address().port));
  });
}

function createSentinelTcpServer(name) {
  const events = [];
  const server = net.createServer((socket) => {
    const info = {
      name,
      remoteAddress: socket.remoteAddress,
      remotePort: socket.remotePort,
      ts: Date.now(),
      firstChunkHex: "",
    };
    events.push(info);
    socket.once("data", (buf) => {
      info.firstChunkHex = buf.subarray(0, 32).toString("hex");
      info.firstChunkAscii = buf.subarray(0, 64).toString("utf8").replace(/[^\x20-\x7e]/g, ".");
    });
    socket.on("error", () => {});
    setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, 50);
  });
  return { server, events };
}

function createBlackholeServer() {
  const hits = [];
  const server = net.createServer((socket) => {
    const entry = {
      remoteAddress: socket.remoteAddress,
      remotePort: socket.remotePort,
      ts: Date.now(),
      previewAscii: "",
    };
    hits.push(entry);
    socket.on("data", (buf) => {
      entry.previewAscii += buf.subarray(0, 128).toString("utf8").replace(/[^\x20-\x7e]/g, ".");
      socket.destroy();
    });
    socket.on("error", () => {});
    // Fail-closed: destroy any socket immediately after inspecting or short tick
    setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, 20);
  });
  return { server, hits };
}

function forwardHttpsRequest({ url, method = "GET", headers = {}, ca }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method,
        headers,
        ca,
        servername: "poc-origin.test",
        rejectUnauthorized: true,
        // Pin DNS resolution deterministically to 127.0.0.1 like PinnedDnsResolver (§9.2)
        // Node 24 net.connect uses autoSelectFamily (options.all === true) -> return array when opts?.all!
        lookup: (_host, opts, cb) => {
          if (opts && opts.all) {
            cb(null, [{ address: "127.0.0.1", family: 4 }]);
          } else {
            cb(null, "127.0.0.1", 4);
          }
        },
      },
      (res) => resolve(res)
    );
    req.on("error", reject);
    req.end();
  });
}

function setupLocalHtmlProtocol(ses, sessionId, htmlMap) {
  ses.protocol.handle("mf-asset", (request) => {
    const u = new URL(request.url);
    const body = htmlMap.get(u.pathname);
    if (!body) return new Response("Not Found", { status: 404 });
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  });
}

async function runPoc1({ win, tlsCreds, httpsPort, blackholePort }) {
  const log = [];
  const sessionIdA = "poc1-ses-a";
  const sessionIdB = "poc1-ses-b";
  const sesA = session.fromPartition(`preview-${sessionIdA}`, { cache: false });
  const sesB = session.fromPartition(`preview-${sessionIdB}`, { cache: false });

  await sesA.setProxy({ mode: "fixed_servers", proxyRules: `127.0.0.1:${blackholePort}`, proxyBypassRules: "<-loopback>" });
  await sesB.setProxy({ mode: "fixed_servers", proxyRules: `127.0.0.1:${blackholePort}`, proxyBypassRules: "<-loopback>" });

  const registryByNonce = new Map();
  const registryBySessionReqId = new Map();
  const eventsA = [];
  const eventsB = [];
  const consoleA = [];

  sesA.webRequest.onBeforeRequest({ urls: ["https://*/*"] }, (details, cb) => {
    const nonce = crypto.randomBytes(16).toString("base64url");
    const ticket = {
      nonce,
      sessionId: sessionIdA,
      webRequestId: details.id,
      resourceType: details.resourceType,
      url: details.url,
      method: details.method,
      initiatorOrigin: details.initiatorOrigin ?? null,
      consumed: false,
    };
    registryByNonce.set(nonce, ticket);
    registryBySessionReqId.set(`${sessionIdA}:${details.id}`, ticket);
    eventsA.push({
      hook: "onBeforeRequest",
      ts: performance.now(),
      id: details.id,
      url: details.url,
      method: details.method,
      resourceType: details.resourceType,
      initiatorOrigin: details.initiatorOrigin ?? null,
      hasWebContentsId: typeof details.webContentsId === "number",
      hasFrame: Boolean(details.frame),
      mintedNonce: nonce,
    });
    cb({ cancel: false });
  });

  sesA.webRequest.onBeforeSendHeaders({ urls: ["https://*/*"] }, (details, cb) => {
    const reqHeaders = { ...details.requestHeaders };
    const rendererSupplied = reqHeaders["X-MF-Egress-Ticket"] || reqHeaders["x-mf-egress-ticket"] || null;
    for (const k of Object.keys(reqHeaders)) {
      if (k.toLowerCase() === "x-mf-egress-ticket") delete reqHeaders[k];
    }
    const ticket = registryBySessionReqId.get(`${sessionIdA}:${details.id}`);
    if (ticket) {
      reqHeaders["X-MF-Egress-Ticket"] = ticket.nonce;
    }
    eventsA.push({
      hook: "onBeforeSendHeaders",
      ts: performance.now(),
      id: details.id,
      url: details.url,
      resourceType: details.resourceType,
      rendererSuppliedTicket: rendererSupplied,
      injectedNonce: ticket?.nonce ?? null,
      headerKeys: Object.keys(reqHeaders),
    });
    cb({ cancel: false, requestHeaders: reqHeaders });
  });

  sesA.protocol.handle("https", async (globalRequest) => {
    const rawHeaderTicket = globalRequest.headers.get("x-mf-egress-ticket");
    const secFetchDest = globalRequest.headers.get("sec-fetch-dest");
    const headerNames = [];
    globalRequest.headers.forEach((_, k) => headerNames.push(k));

    const matchedTicket = rawHeaderTicket ? registryByNonce.get(rawHeaderTicket) : null;
    const valid = Boolean(
      matchedTicket &&
        matchedTicket.sessionId === sessionIdA &&
        matchedTicket.url === globalRequest.url &&
        !matchedTicket.consumed
    );
    if (matchedTicket && valid) matchedTicket.consumed = true;

    eventsA.push({
      hook: "protocol.handle",
      ts: performance.now(),
      url: globalRequest.url,
      method: globalRequest.method,
      destination: globalRequest.destination ?? null,
      secFetchDest: secFetchDest ?? null,
      receivedTicketHeader: rawHeaderTicket ?? null,
      matchedTicketResourceType: matchedTicket?.resourceType ?? null,
      matchedTicketWebRequestId: matchedTicket?.webRequestId ?? null,
      valid,
      globalHeaderNames: headerNames,
    });

    if (globalRequest.url.endsWith("/asset.css")) {
      return new Response("body { background: #112233; }", {
        status: 200,
        headers: { "Content-Type": "text/css", "Access-Control-Allow-Origin": "*" },
      });
    }
    if (globalRequest.url.endsWith("/shared-resource")) {
      return new Response(JSON.stringify({ ok: true, ts: Date.now() }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": `mf-asset://${sessionIdA}`,
          "Cache-Control": "no-store",
        },
      });
    }
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );
    return new Response(png1x1, {
      status: 200,
      headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
    });
  });

  // Session B: verify session isolation + cross-session ticket rejection when presenting Session A ticket
  sesB.protocol.handle("https", async (globalRequest) => {
    const hdr = globalRequest.headers.get("x-mf-egress-ticket");
    const matched = hdr ? registryByNonce.get(hdr) : null;
    let ownerMismatch = false;
    if (matched && matched.sessionId !== sessionIdB) {
      ownerMismatch = true;
      // Fail-closed WITHOUT consuming session A's ticket
      eventsB.push({ hook: "protocol.handle.B", url: globalRequest.url, hdr, ownerMismatch, consumedState: matched.consumed });
      return new Response("ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT", { status: 403 });
    }
    eventsB.push({ hook: "protocol.handle.B", url: globalRequest.url, hdr, ownerMismatch });
    return new Response(JSON.stringify({ ok: true, session: sessionIdB }), {
      status: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    });
  });

  const htmlA = `<!doctype html><html><head>
    <link id="csslink" rel="stylesheet" href="https://poc-origin.test:${httpsPort}/poc1/asset.css" />
  </head><body>
    <img id="img1" src="https://poc-origin.test:${httpsPort}/poc1/img.png" />
    <script>
      window.__poc1 = {};
      window.runConcurrencyTest = async function(foreignTicket) {
        const pImg = new Promise((resolve) => {
          const im = new Image();
          im.onload = () => resolve({ imgOk: true });
          im.onerror = () => resolve({ imgOk: false });
          im.src = "https://poc-origin.test:${httpsPort}/poc1/shared-resource?t=" + Date.now();
        });
        // Concurrent request with identical URL path triggered immediately alongside img:
        const base = imSrc();
        function imSrc() { return document.querySelectorAll('img')[document.querySelectorAll('img').length - 1].src; }
        const pFetch = fetch(base).then(r => r.status).catch(e => String(e));
        const pSpoof = fetch("https://poc-origin.test:${httpsPort}/poc1/spoof-check", {
          headers: { "X-MF-Egress-Ticket": foreignTicket }
        }).then(r => r.status).catch(e => String(e));
        const [r1, r2, r3] = await Promise.all([pImg, pFetch, pSpoof]);
        window.__poc1 = { r1, r2, r3 };
        return window.__poc1;
      };
    </script>
  </body></html>`;

  const htmlB = `<!doctype html><html><body>OK_B</body></html>`;
  setupLocalHtmlProtocol(sesA, sessionIdA, new Map([["/index.html", htmlA]]));
  setupLocalHtmlProtocol(sesB, sessionIdB, new Map([["/index.html", htmlB]]));

  const viewA = new WebContentsView({ webPreferences: { session: sesA, contextIsolation: true, sandbox: true, nodeIntegration: false } });
  const viewB = new WebContentsView({ webPreferences: { session: sesB, contextIsolation: true, sandbox: true, nodeIntegration: false } });
  win.contentView.addChildView(viewA);
  win.contentView.addChildView(viewB);

  viewA.webContents.on("console-message", (ev) => consoleA.push({ level: ev.level, msg: ev.message }));
  await viewA.webContents.loadURL(`mf-asset://${sessionIdA}/index.html`);
  await viewB.webContents.loadURL(`mf-asset://${sessionIdB}/index.html`);
  await sleep(400);

  // Mint unconsumed session A ticket directly for spoof / cross-session test:
  const foreignSecret = crypto.randomBytes(16).toString("base64url");
  registryByNonce.set(foreignSecret, {
    nonce: foreignSecret,
    sessionId: sessionIdA,
    webRequestId: 999999,
    resourceType: "image",
    url: `https://poc-origin.test:${httpsPort}/poc1/spoof-check`,
    method: "GET",
    consumed: false,
  });

  // Trigger concurrent identical-URL img + fetch + spoof header in viewA
  // Wait: ensure <img> and fetch() use literally the EXACT SAME URL string simultaneously!
  const concurrencyRes = await viewA.webContents.executeJavaScript(`
    (async () => {
      const sameUrl = "https://poc-origin.test:${httpsPort}/poc1/shared-resource";
      const pImg = new Promise((resolve) => {
        const im = new Image();
        im.onload = () => resolve("loaded");
        im.onerror = () => resolve("error");
        im.src = sameUrl;
      });
      const pFetch = fetch(sameUrl).then(r => r.status).catch(e => String(e));
      const pSpoof = fetch("https://poc-origin.test:${httpsPort}/poc1/spoof-check", {
        headers: { "X-MF-Egress-Ticket": ${JSON.stringify(foreignSecret)} }
      }).then(r => r.status).catch(e => String(e));
      return await Promise.all([pImg, pFetch, pSpoof]);
    })();
  `);

  // Cross-session test: viewB sends request carrying Session A's unconsumed ticket via net/fetch inside viewB
  // Wait: in session B, fetch goes to sesB.protocol.handle("https"); let's call fetch in viewB with A's ticket!
  const crossSessionRes = await viewB.webContents.executeJavaScript(`
    fetch("https://poc-origin.test:${httpsPort}/poc1/spoof-check", {
      headers: { "X-MF-Egress-Ticket": ${JSON.stringify(foreignSecret)} }
    }).then(async r => ({ status: r.status, body: await r.text() })).catch(e => ({ err: String(e) }));
  `);

  await sleep(200);
  const foreignTicketStillUnconsumed = registryByNonce.get(foreignSecret)?.consumed === false;

  win.contentView.removeChildView(viewA);
  win.contentView.removeChildView(viewB);
  viewA.webContents.close();
  viewB.webContents.close();

  return {
    concurrencyRes,
    crossSessionRes,
    foreignTicketStillUnconsumed,
    eventsA,
    eventsB,
    consoleA,
  };
}

async function runPoc2({ win, tlsCreds, httpsPort, blackholePort }) {
  const sessionId = "poc2-ses";
  const ses = session.fromPartition(`preview-${sessionId}`, { cache: false });
  await ses.setProxy({ mode: "fixed_servers", proxyRules: `127.0.0.1:${blackholePort}`, proxyBypassRules: "<-loopback>" });

  const consoleLogs = [];
  const gatewayLogs = [];

  // Mirror Phase 10A gateway forwarding `protocol.handle("https")` -> real HTTPS TLS origin
  ses.protocol.handle("https", async (globalRequest) => {
    const reqHeaders = {};
    const range = globalRequest.headers.get("range");
    if (range) reqHeaders["Range"] = range;

    const upstreamRes = await forwardHttpsRequest({
      url: globalRequest.url,
      method: globalRequest.method,
      headers: reqHeaders,
      ca: tlsCreds.cert,
    });

    const respHeaders = new Headers();
    for (const [k, v] of Object.entries(upstreamRes.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        v.forEach((item) => respHeaders.append(k, item));
      } else {
        respHeaders.set(k, String(v));
      }
    }

    gatewayLogs.push({
      url: globalRequest.url,
      reqRange: range ?? null,
      destination: globalRequest.destination ?? null,
      upstreamStatus: upstreamRes.statusCode,
      contentRange: upstreamRes.headers["content-range"] ?? null,
      contentLength: upstreamRes.headers["content-length"] ?? null,
      acao: upstreamRes.headers["access-control-allow-origin"] ?? null,
    });

    upstreamRes.on("error", () => {});
    const webStream = Readable.toWeb(upstreamRes);
    return new Response(webStream, {
      status: upstreamRes.statusCode,
      headers: respHeaders,
    });
  });

  // 1) Font CORS test page (valid ACAO vs missing ACAO) + 2) Video 206 Seek page
  const htmlFontAndVideo = `<!doctype html>
<html>
<head>
  <meta charset="UTF-8" />
  <style>
    @font-face {
      font-family: 'PocAllowedWoff';
      src: url('https://poc-origin.test:${httpsPort}/fonts/poc-wide.woff?cors=allow') format('woff');
    }
    @font-face {
      font-family: 'PocBlockedWoff';
      src: url('https://poc-origin.test:${httpsPort}/fonts/poc-wide.woff?cors=deny') format('woff');
    }
    #s1 { font-family: 'PocAllowedWoff', sans-serif; font-size: 40px; }
    #s2 { font-family: 'PocBlockedWoff', sans-serif; font-size: 40px; }
    #sBase { font-family: sans-serif; font-size: 40px; }
  </style>
  <link rel="stylesheet" href="https://poc-origin.test:${httpsPort}/poc2/external.css" />
</head>
<body>
  <span id="s1">MMMM</span>
  <span id="s2">MMMM</span>
  <span id="sBase">MMMM</span>
  <video id="vid" preload="metadata" width="320" height="180" src="https://poc-origin.test:${httpsPort}/media/sample-6s.mp4"></video>
</body>
</html>`;

  setupLocalHtmlProtocol(ses, sessionId, new Map([["/media-font.html", htmlFontAndVideo]]));

  const view = new WebContentsView({
    webPreferences: { session: ses, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.contentView.addChildView(view);
  view.webContents.on("console-message", (ev) => consoleLogs.push({ level: ev.level, msg: ev.message }));

  await view.webContents.loadURL(`mf-asset://${sessionId}/media-font.html`);

  const fontAndCssResult = await view.webContents.executeJavaScript(`
    (async () => {
      await document.fonts.load("40px PocAllowedWoff");
      await document.fonts.load("40px PocBlockedWoff").catch(() => {});
      await document.fonts.ready;
      const fonts = [...document.fonts].map(f => ({ family: f.family, status: f.status }));
      const wAllowed = document.getElementById("s1").getBoundingClientRect().width;
      const wBlocked = document.getElementById("s2").getBoundingClientRect().width;
      const wBase = document.getElementById("sBase").getBoundingClientRect().width;
      const extCssColor = getComputedStyle(document.body).borderTopColor;
      return { fonts, wAllowed, wBlocked, wBase, extCssColor };
    })();
  `);

  const videoResult = await view.webContents.executeJavaScript(`
    (async () => {
      const vid = document.getElementById("vid");
      await new Promise((resolve, reject) => {
        if (vid.readyState >= 1) return resolve();
        const t = setTimeout(() => reject(new Error("timeout waiting loadedmetadata")), 10000);
        vid.addEventListener("loadedmetadata", () => { clearTimeout(t); resolve(); }, { once: true });
        vid.addEventListener("error", () => { clearTimeout(t); reject(new Error("video error code=" + (vid.error?.code))); }, { once: true });
      });
      const duration = vid.duration;
      const w = vid.videoWidth;
      const h = vid.videoHeight;

      const seekProm = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("timeout waiting seeked")), 10000);
        vid.addEventListener("seeked", () => { clearTimeout(t); resolve(vid.currentTime); }, { once: true });
        vid.addEventListener("error", () => { clearTimeout(t); reject(new Error("seek error code=" + (vid.error?.code))); }, { once: true });
      });
      vid.currentTime = 3.5;
      const seekedTime = await seekProm;

      // Second random backward seek to 0.75s to observe additional 206 ranges
      const seekProm2 = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("timeout waiting seeked2")), 10000);
        vid.addEventListener("seeked", () => { clearTimeout(t); resolve(vid.currentTime); }, { once: true });
        vid.addEventListener("error", () => { clearTimeout(t); reject(new Error("seek2 error")); }, { once: true });
      });
      vid.currentTime = 0.75;
      const seekedTime2 = await seekProm2;

      return { duration, videoWidth: w, videoHeight: h, seekedTime, seekedTime2, error: vid.error ? vid.error.code : null };
    })();
  `);

  win.contentView.removeChildView(view);
  view.webContents.close();

  return { fontAndCssResult, videoResult, gatewayLogs, consoleLogs };
}

async function runPoc3({ win, blackholePort, blackholeHits, httpsPort, httpsSentinelEvents, wssPort, wssSentinelEvents, altPort, altSentinelEvents, prefetchPort, prefetchSentinelEvents }) {
  // Compare BOTH proxyBypassRules: "" vs "<-loopback>" for literal 127.0.0.1 vs *.poc.test hostnames!
  const results = {};

  for (const bypassRule of ["", "<-loopback>"]) {
    const sesId = `poc3-${bypassRule === "" ? "empty" : "no-loopback"}`;
    const ses = session.fromPartition(`preview-${sesId}`, { cache: false });
    await ses.setProxy({
      mode: "fixed_servers",
      proxyRules: `127.0.0.1:${blackholePort}`,
      proxyBypassRules: bypassRule,
    });

    // Register protocol.handle("https") ONLY for Alt-Svc delivery, then unhandle("https") to simulate bypass!
    let altSvcServed = false;
    ses.protocol.handle("https", async (req) => {
      if (req.url.includes("/deliver-alt-svc")) {
        altSvcServed = true;
        return new Response("alt-svc-test", {
          status: 200,
          headers: {
            "Content-Type": "text/plain",
            "Alt-Svc": `h2="alt-target.poc.test:${altPort}"; ma=3600`,
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }
      return new Response("unexpected", { status: 404 });
    });

    const consoleMsgs = [];
    const html = `<!doctype html>
    <html>
    <head>
      <link rel="dns-prefetch" href="//prefetch.poc.test:${prefetchPort}" />
      <link rel="preconnect" href="https://prefetch.poc.test:${prefetchPort}" />
    </head>
    <body>POCTEST</body>
    </html>`;
    setupLocalHtmlProtocol(ses, sesId, new Map([["/index.html", html]]));

    const view = new WebContentsView({
      webPreferences: { session: ses, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    win.contentView.addChildView(view);
    view.webContents.on("console-message", (ev) => consoleMsgs.push({ level: ev.level, msg: ev.message }));

    const startBlackhole = blackholeHits.length;
    const startHttpsSent = httpsSentinelEvents.length;
    const startWssSent = wssSentinelEvents.length;
    const startAltSent = altSentinelEvents.length;
    const startPrefetchSent = prefetchSentinelEvents.length;

    await view.webContents.loadURL(`mf-asset://${sesId}/index.html`);
    await sleep(300);

    // 1. Trigger Alt-Svc response while protocol.handle("https") IS registered, then issue 2nd fetch to same host
    const altRes1 = await view.webContents.executeJavaScript(
      `fetch("https://poc-origin.test:${httpsPort}/deliver-alt-svc").then(r => r.status).catch(e => String(e))`
    );
    const altRes2 = await view.webContents.executeJavaScript(
      `fetch("https://poc-origin.test:${httpsPort}/post-alt-svc").then(r => r.status).catch(e => String(e))`
    );

    // 2. Test wss:// while protocol.handle("https") IS STILL REGISTERED (no webRequest block installed here to isolate setProxy!)
    const wssDomainRes = await view.webContents.executeJavaScript(`
      new Promise((resolve) => {
        const ws = new WebSocket("wss://ws-escape.poc.test:${wssPort}/leak");
        const t = setTimeout(() => resolve("timeout"), 3000);
        ws.onopen = () => { clearTimeout(t); resolve("OPENED"); };
        ws.onerror = () => { clearTimeout(t); resolve("ERROR"); };
        ws.onclose = (ev) => { clearTimeout(t); resolve("CLOSED:" + ev.code); };
      });
    `);
    const wssLoopbackRes = await view.webContents.executeJavaScript(`
      new Promise((resolve) => {
        const ws = new WebSocket("wss://127.0.0.1:${wssPort}/leak-loopback");
        const t = setTimeout(() => resolve("timeout"), 3000);
        ws.onopen = () => { clearTimeout(t); resolve("OPENED"); };
        ws.onerror = () => { clearTimeout(t); resolve("ERROR"); };
        ws.onclose = (ev) => { clearTimeout(t); resolve("CLOSED:" + ev.code); };
      });
    `);

    // 3. Unregister protocol.handle("https") to verify direct fallback fails closed at Blackhole Sink
    ses.protocol.unhandle("https");
    const httpsDomainFallback = await view.webContents.executeJavaScript(
      `fetch("https://escape.poc.test:${httpsPort}/bypass").then(r => "STATUS:" + r.status).catch(e => "ERR:" + String(e))`
    );
    const httpsLoopbackFallback = await view.webContents.executeJavaScript(
      `fetch("https://127.0.0.1:${httpsPort}/bypass-loopback").then(r => "STATUS:" + r.status).catch(e => "ERR:" + String(e))`
    );
    const beaconRes = await view.webContents.executeJavaScript(
      `navigator.sendBeacon("https://escape.poc.test:${httpsPort}/beacon", "leak")`
    );

    await sleep(400);

    results[sesId] = {
      proxyBypassRules: bypassRule,
      altSvcServed,
      altRes1,
      altRes2,
      wssDomainRes,
      wssLoopbackRes,
      httpsDomainFallback,
      httpsLoopbackFallback,
      beaconQueued: beaconRes,
      deltaBlackholeHits: blackholeHits.slice(startBlackhole),
      deltaHttpsSentinelHits: httpsSentinelEvents.slice(startHttpsSent),
      deltaWssSentinelHits: wssSentinelEvents.slice(startWssSent),
      deltaAltSentinelHits: altSentinelEvents.slice(startAltSent),
      deltaPrefetchSentinelHits: prefetchSentinelEvents.slice(startPrefetchSent),
      consoleMsgs,
    };

    win.contentView.removeChildView(view);
    view.webContents.close();
  }

  return results;
}

app.whenReady().then(async () => {
  const report = {
    runtime: {
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      platform: process.platform,
      arch: process.arch,
    },
  };

  let originServer;
  let blackhole;
  let httpsSentinel;
  let wssSentinel;
  let altSentinel;
  let prefetchSentinel;
  let win;

  try {
    const tlsCreds = ensureTlsCert(fixturesDir);
    const mp4Path = ensureMp4Fixture(fixturesDir);
    const { woffPath, ttfPath } = ensureFontFixtures(fixturesDir);
    const mp4Buf = fs.readFileSync(mp4Path);
    const woffBuf = fs.readFileSync(woffPath);

    const originRequestLog = [];
    originServer = https.createServer({ pfx: tlsCreds.pfx, passphrase: tlsCreds.passphrase }, (req, res) => {
      const u = new URL(req.url, "https://poc-origin.test");
      const rangeHeader = req.headers["range"] ?? null;
      originRequestLog.push({ path: u.pathname + u.search, range: rangeHeader });

      if (u.pathname === "/fonts/poc-wide.woff") {
        const allowCors = u.searchParams.get("cors") !== "deny";
        const hdrs = {
          "Content-Type": "font/woff",
          "Content-Length": String(woffBuf.length),
          "Cache-Control": "no-store",
        };
        if (allowCors) hdrs["Access-Control-Allow-Origin"] = "*";
        res.writeHead(200, hdrs);
        res.end(woffBuf);
        return;
      }

      if (u.pathname === "/poc2/external.css") {
        res.writeHead(200, {
          "Content-Type": "text/css",
          "Cache-Control": "no-store",
        });
        res.end("body { border-top: 4px solid rgb(12, 34, 56); }");
        return;
      }

      if (u.pathname === "/media/sample-6s.mp4") {
        const total = mp4Buf.length;
        if (rangeHeader && /^bytes=(\d+)-(\d*)$/.test(rangeHeader)) {
          const [, sStr, eStr] = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
          const start = Number(sStr);
          const end = eStr ? Math.min(Number(eStr), total - 1) : total - 1;
          const slice = mp4Buf.subarray(start, end + 1);
          res.writeHead(206, {
            "Content-Type": "video/mp4",
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Content-Length": String(slice.length),
            ETag: '"poc-mp4-v1"',
            "Cache-Control": "no-store",
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "video/mp4",
          "Accept-Ranges": "bytes",
          "Content-Length": String(total),
          ETag: '"poc-mp4-v1"',
          "Cache-Control": "no-store",
        });
        res.end(mp4Buf);
        return;
      }

      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    });

    blackhole = createBlackholeServer();
    httpsSentinel = createSentinelTcpServer("https-fallback-sentinel");
    wssSentinel = createSentinelTcpServer("wss-sentinel");
    altSentinel = createSentinelTcpServer("alt-svc-sentinel");
    prefetchSentinel = createSentinelTcpServer("prefetch-sentinel");

    const httpsPort = await listenServer(originServer);
    const blackholePort = await listenServer(blackhole.server);
    const httpsSentinelPort = await listenServer(httpsSentinel.server);
    const wssPort = await listenServer(wssSentinel.server);
    const altPort = await listenServer(altSentinel.server);
    const prefetchPort = await listenServer(prefetchSentinel.server);

    report.fixtures = {
      mp4Bytes: mp4Buf.length,
      woffBytes: woffBuf.length,
      ttfBytes: fs.statSync(ttfPath).size,
      ports: { httpsPort, blackholePort, httpsSentinelPort, wssPort, altPort, prefetchPort },
    };

    win = new BrowserWindow({ width: 900, height: 600, show: false });

    try {
      report.poc1 = await runPoc1({ win, tlsCreds, httpsPort, blackholePort });
    } catch (e) {
      report.poc1 = { fatalError: e?.stack || String(e) };
    }
    try {
      report.poc2 = await runPoc2({ win, tlsCreds, httpsPort, blackholePort });
      report.poc2.originRequestLog = originRequestLog;
    } catch (e) {
      report.poc2 = { fatalError: e?.stack || e?.message || JSON.stringify(e), originRequestLog };
    }
    try {
      report.poc3 = await runPoc3({
        win,
        blackholePort,
        blackholeHits: blackhole.hits,
        httpsPort: httpsSentinelPort,
        httpsSentinelEvents: httpsSentinel.events,
        wssPort,
        wssSentinelEvents: wssSentinel.events,
        altPort,
        altSentinelEvents: altSentinel.events,
        prefetchPort,
        prefetchSentinelEvents: prefetchSentinel.events,
      });
    } catch (e) {
      report.poc3 = { fatalError: e?.stack || String(e) };
    }

    console.log("GATE0_POC_REPORT_BEGIN");
    console.log(JSON.stringify(report, null, 2));
    console.log("GATE0_POC_REPORT_END");
  } catch (err) {
    console.error("GATE0_POC_FATAL:", err?.stack || String(err));
    process.exitCode = 1;
  } finally {
    try { win?.close(); } catch {}
    try { originServer?.close(); } catch {}
    try { blackhole?.server?.close(); } catch {}
    try { httpsSentinel?.server?.close(); } catch {}
    try { wssSentinel?.server?.close(); } catch {}
    try { altSentinel?.server?.close(); } catch {}
    try { prefetchSentinel?.server?.close(); } catch {}
    app.quit();
  }
});
