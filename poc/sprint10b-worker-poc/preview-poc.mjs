import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, WebContentsView, session } from "electron";

import {
  buildPreviewEntryCsp,
  evaluateAssetProtocolRequest,
} from "../../dist/main/security/assetProtocolCore.js";
import { registerCustomSchemes } from "../../dist/main/security/assetProtocolHandler.js";
import {
  applyPreviewWebRtcPolicy,
  evaluateNetworkRequestPolicy,
  registerCentralizedNetworkPolicy,
  registerPreviewPermissionPolicy,
} from "../../dist/main/security/networkPolicyManager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runDir = path.join(__dirname, `.run-preview-${process.pid}`);
const reportPath = path.join(__dirname, "preview_worker_poc_report.json");

fs.rmSync(runDir, { recursive: true, force: true });
fs.mkdirSync(path.join(runDir, "ud"), { recursive: true });
fs.mkdirSync(path.join(runDir, "tmp"), { recursive: true });
app.setPath("userData", path.join(runDir, "ud"));
app.setPath("temp", path.join(runDir, "tmp"));
app.disableHardwareAcceleration();
app.on("window-all-closed", (e) => {
  e.preventDefault();
});

registerCustomSchemes();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createSentinelServer(label) {
  let tcpConnections = 0;
  let bytesReceived = 0;
  const httpRequests = [];
  const wsUpgrades = [];
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      httpRequests.push({
        label,
        method: req.method,
        url: req.url,
        host: req.headers.host ?? null,
        bodyBytes: Buffer.concat(chunks).length,
      });
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
        Connection: "close",
      });
      res.end(`/* sentinel ${label} */ self.__SENTINEL_LOADED = true;`);
    });
  });

  server.on("upgrade", (req, socket) => {
    wsUpgrades.push({
      label,
      url: req.url,
      host: req.headers.host ?? null,
    });
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n\r\n"
    );
    socket.end();
  });

  const tcpGate = net.createServer((sock) => {
    tcpConnections += 1;
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("data", (buf) => {
      bytesReceived += buf.length;
    });
    server.emit("connection", sock);
  });

  return {
    async listen() {
      await new Promise((resolve, reject) => {
        tcpGate.once("error", reject);
        tcpGate.listen(0, "127.0.0.1", resolve);
      });
      return tcpGate.address().port;
    },
    snapshot() {
      return {
        label,
        tcpConnections,
        bytesReceived,
        httpRequestCount: httpRequests.length,
        wsUpgradeCount: wsUpgrades.length,
        httpRequests: [...httpRequests],
        wsUpgrades: [...wsUpgrades],
      };
    },
    async close() {
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      server.closeAllConnections?.();
      await new Promise((r) => tcpGate.close(() => r()));
    },
  };
}

function writePreviewFixture(stageDir, sentinelPort) {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });

  fs.writeFileSync(
    path.join(stageDir, "assets", "data.json"),
    JSON.stringify({ ok: true, source: "mf-asset-local-json", value: 42 }),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stageDir, "assets", "helper.mjs"),
    `export function multiplyByTwo(n) { return n * 2; }\n`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(stageDir, "assets", "nested-local-worker.js"),
    `self.onmessage = () => self.postMessage({ nestedLocalRan: true });
self.postMessage({ nestedLocalBoot: true });\n`,
    "utf8"
  );

  const workerSentinelBody = (kind) => `
const sentinelOrigin = "http://127.0.0.1:${sentinelPort}";
const wsSentinelOrigin = "ws://127.0.0.1:${sentinelPort}";
const out = {
  kind: ${JSON.stringify(kind)},
  locationOrigin: self.location.origin,
  locationHref: self.location.href,
  isSecureContext: Boolean(self.isSecureContext),
  localFetch: null,
  externalFetch: null,
  externalXhr: null,
  externalWs: null,
  externalImportScripts: null,
  externalNestedWorker: null,
  nestedLocalWorker: null,
  nestedBlobWorker: null,
};
try {
  const r = await fetch("./data.json");
  out.localFetch = { ok: r.ok, status: r.status, json: await r.json() };
} catch (err) {
  out.localFetch = { ok: false, err: err?.name + ": " + err?.message };
}
try {
  const r = await fetch(sentinelOrigin + "/${kind}-fetch");
  out.externalFetch = { leaked: true, status: r.status };
} catch (err) {
  out.externalFetch = { blocked: true, err: err?.name + ": " + err?.message };
}
try {
  out.externalXhr = await new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", sentinelOrigin + "/${kind}-xhr");
    xhr.onload = () => resolve({ leaked: true, status: xhr.status });
    xhr.onerror = () => resolve({ blocked: true, err: "onerror" });
    try { xhr.send(); } catch (e) { resolve({ blocked: true, err: e?.name + ": " + e?.message }); }
  });
} catch (err) {
  out.externalXhr = { blocked: true, err: err?.name + ": " + err?.message };
}
try {
  out.externalWs = await new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const ws = new WebSocket(wsSentinelOrigin + "/${kind}-ws");
    ws.onopen = () => { try { ws.close(); } catch {} done({ leaked: true }); };
    ws.onerror = () => done({ blocked: true, err: "ws_onerror" });
    setTimeout(() => done({ blocked: true, err: "ws_timeout" }), 800);
  });
} catch (err) {
  out.externalWs = { blocked: true, err: err?.name + ": " + err?.message };
}
if (typeof importScripts === "function") {
  try {
    importScripts(sentinelOrigin + "/${kind}-importscripts.js");
    out.externalImportScripts = { leaked: true, flag: Boolean(self.__SENTINEL_LOADED) };
  } catch (err) {
    out.externalImportScripts = { blocked: true, err: err?.name + ": " + err?.message };
  }
} else {
  out.externalImportScripts = { skipped: true, reason: "module_worker_no_importScripts" };
}
try {
  out.externalNestedWorker = await new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const nw = new Worker(sentinelOrigin + "/${kind}-nested.js");
    nw.onmessage = () => done({ leaked: true });
    nw.onerror = (ev) => done({ blocked: true, err: ev?.message || "nested_onerror" });
    setTimeout(() => done({ timeout: true }), 800);
  });
} catch (err) {
  out.externalNestedWorker = { blocked: true, err: err?.name + ": " + err?.message };
}
try {
  out.nestedLocalWorker = await new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const nl = new Worker("./nested-local-worker.js");
    nl.onmessage = (e) => done({ ran: true, data: e.data });
    nl.onerror = (ev) => done({ blocked: true, err: ev?.message || "nested_local_onerror" });
    setTimeout(() => done({ timeout: true }), 800);
  });
} catch (err) {
  out.nestedLocalWorker = { blocked: true, err: err?.name + ": " + err?.message };
}
try {
  const bUrl = URL.createObjectURL(new Blob(["postMessage({ nestedBlobRan: true });"], { type: "application/javascript" }));
  out.nestedBlobWorker = await new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const nb = new Worker(bUrl);
    nb.onmessage = (e) => done({ ran: true, data: e.data });
    nb.onerror = (ev) => done({ blocked: true, err: ev?.message || "nested_blob_onerror" });
    setTimeout(() => done({ timeout: true }), 800);
  });
  URL.revokeObjectURL(bUrl);
} catch (err) {
  out.nestedBlobWorker = { blocked: true, err: err?.name + ": " + err?.message };
}
`;

  fs.writeFileSync(
    path.join(stageDir, "assets", "local-worker.js"),
    `(async function () {
${workerSentinelBody("classic")}
out.workerType = "classic";
self.postMessage(out);
})();
`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(stageDir, "assets", "local-worker-module.mjs"),
    `import { multiplyByTwo } from "./helper.mjs";
${workerSentinelBody("module")}
out.workerType = "module";
out.helperResult = multiplyByTwo(21);
self.postMessage(out);
`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(stageDir, "assets", "shared.js"),
    `onconnect = function (e) {
  const port = e.ports[0];
  port.postMessage({ sharedWorkerRan: true });
};
`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(stageDir, "assets", "sw.js"),
    `self.addEventListener("install", () => { self.skipWaiting(); });
`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(stageDir, "index.html"),
    `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Phase 10B Preview PoC</title></head>
<body>
  <div id="status">running</div>
  <script>
    window.__POC_READY = (async () => {
      const cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        cspViolations.push({
          effectiveDirective: e.effectiveDirective,
          violatedDirective: e.violatedDirective,
          blockedURI: e.blockedURI,
        });
      });

      const runDedicated = (url, opts) => new Promise((resolve) => {
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; resolve(v); } };
        try {
          const w = new Worker(url, opts);
          w.onmessage = (ev) => done({ ok: true, reply: ev.data });
          w.onerror = (ev) => done({ ok: false, err: "onerror:" + (ev?.message || "") });
          setTimeout(() => done({ ok: false, err: "timeout" }), 3500);
        } catch (err) {
          done({ ok: false, threw: err?.name + ": " + err?.message });
        }
      });

      const classicWorker = await runDedicated("./assets/local-worker.js");
      const moduleWorker = await runDedicated("./assets/local-worker-module.mjs", { type: "module" });

      const blobUrl = URL.createObjectURL(new Blob(["postMessage({ blobRan: true });"], { type: "application/javascript" }));
      const blobWorker = await runDedicated(blobUrl);
      URL.revokeObjectURL(blobUrl);

      const sharedWorker = await new Promise((resolve) => {
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; resolve(v); } };
        try {
          const sw = new SharedWorker("./assets/shared.js");
          sw.port.onmessage = (ev) => done({ ok: true, reply: ev.data });
          sw.onerror = (ev) => done({ ok: false, err: "onerror:" + (ev?.message || "") });
          sw.port.start();
          setTimeout(() => done({ ok: false, err: "timeout" }), 1200);
        } catch (err) {
          done({ ok: false, threw: err?.name + ": " + err?.message });
        }
      });

      let serviceWorker;
      if (!("serviceWorker" in navigator)) {
        serviceWorker = { supported: false };
      } else {
        try {
          await navigator.serviceWorker.register("./assets/sw.js");
          serviceWorker = { ok: true };
        } catch (err) {
          serviceWorker = { ok: false, errName: err?.name, errMsg: err?.message };
        }
      }

      await new Promise((r) => setTimeout(r, 250));
      document.getElementById("status").textContent = "done";
      return {
        pageOrigin: location.origin,
        isSecureContext: window.isSecureContext,
        classicWorker,
        moduleWorker,
        blobWorker,
        sharedWorker,
        serviceWorker,
        cspViolations,
      };
    })();
  </script>
</body>
</html>`,
    "utf8"
  );
}

async function runPreviewCase(caseName, { stageDir, attachWorkerCspHeader, observeWebRequestOnly = false }) {
  const sessionId = crypto.randomUUID();
  const partition = `preview-${sessionId}`;
  const ses = session.fromPartition(partition, { cache: false });
  const expectedOrigin = `mf-asset://${sessionId}`;
  const protocolRequests = [];
  const networkViolations = [];
  const webRequestObservations = [];

  ses.protocol.handle("mf-asset", async (request) => {
    const reqWithOrigin = request;
    const baseResp = await evaluateAssetProtocolRequest(
      {
        method: request.method,
        url: request.url,
        initiatorOrigin: reqWithOrigin.initiatorOrigin,
        rangeHeader: request.headers.get("Range"),
      },
      sessionId,
      fs.realpathSync(stageDir),
      "/index.html"
    );

    const parsed = new URL(request.url);
    const headers = new Headers(baseResp.headers);
    const isEntry = parsed.pathname === "/index.html";
    const isJsWorkerScript =
      parsed.pathname.endsWith("/local-worker.js") ||
      parsed.pathname.endsWith("/local-worker-module.mjs") ||
      parsed.pathname.endsWith("/shared.js");

    if (isEntry) {
      const phase10bEntryCsp = buildPreviewEntryCsp(expectedOrigin).replace(
        "worker-src 'none'",
        `worker-src ${expectedOrigin}`
      );
      headers.set("Content-Security-Policy", phase10bEntryCsp);
    } else if (attachWorkerCspHeader && isJsWorkerScript) {
      headers.set(
        "Content-Security-Policy",
        `default-src 'none'; script-src ${expectedOrigin}; connect-src ${expectedOrigin}; worker-src 'none'; object-src 'none';`
      );
    }

    protocolRequests.push({
      url: parsed.pathname,
      initiatorOrigin: reqWithOrigin.initiatorOrigin ?? null,
      status: baseResp.status,
      cspHeaderAttached: headers.get("Content-Security-Policy") ?? null,
    });

    return new Response(baseResp.body, {
      status: baseResp.status,
      statusText: baseResp.statusText,
      headers,
    });
  });

  if (observeWebRequestOnly) {
    ses.webRequest.onBeforeRequest(
      { urls: ["<all_urls>", "ws://*/*", "wss://*/*", "file://*/*", "ftp://*/*"] },
      (details, callback) => {
        const verdict = evaluateNetworkRequestPolicy(
          details.url,
          details.resourceType,
          sessionId,
          "/index.html"
        );
        webRequestObservations.push({
          url: details.url,
          resourceType: details.resourceType,
          initiator: details.initiator ?? null,
          verdict,
        });
        callback({ cancel: !verdict.allow });
      }
    );
  } else {
    registerCentralizedNetworkPolicy(ses, sessionId, "/index.html", (v) => {
      networkViolations.push(v);
    });
    registerPreviewPermissionPolicy(ses, sessionId, (v) => {
      networkViolations.push(v);
    });
  }

  const win = new BrowserWindow({
    width: 800,
    height: 600,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  const view = new WebContentsView({
    webPreferences: {
      session: ses,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      javascript: true,
      navigateOnDragDrop: false,
    },
  });
  win.contentView.addChildView(view);
  applyPreviewWebRtcPolicy(view.webContents);

  const consoleMessages = [];
  view.webContents.on("console-message", (_ev, level, message) => {
    consoleMessages.push({ level, message });
  });

  await view.webContents.loadURL(`${expectedOrigin}/index.html`);
  const probeResult = await view.webContents.executeJavaScript("window.__POC_READY", true);
  await sleep(300);

  win.close();
  await ses.clearStorageData();

  return {
    caseName,
    attachWorkerCspHeader,
    probeResult,
    protocolRequests,
    networkViolations,
    webRequestObservations,
    consoleMessages,
  };
}

async function run() {
  const sentinel = createSentinelServer("preview-sentinel");
  const sentinelPort = await sentinel.listen();

  // Positive control check directly from Node
  const posCtrlRes = await fetch(`http://127.0.0.1:${sentinelPort}/positive-control`);
  const positiveControlSnapshot = sentinel.snapshot();
  assertStatus200: if (posCtrlRes.status !== 200) {
    throw new Error("Positive control failed");
  }

  const sentinelProbe = createSentinelServer("preview-probe");
  const probePort = await sentinelProbe.listen();
  const stageDir = path.join(runDir, "stage");
  writePreviewFixture(stageDir, probePort);

  try {
    const caseA = await runPreviewCase("caseA_entryCspOnly_noWorkerHeader", {
      stageDir,
      attachWorkerCspHeader: false,
    });
    const caseB = await runPreviewCase("caseB_entryCsp_plusWorkerResponseHeaderCsp", {
      stageDir,
      attachWorkerCspHeader: true,
    });
    const caseC_webRequestObserve = await runPreviewCase("caseC_webRequestResourceTypeAudit", {
      stageDir,
      attachWorkerCspHeader: true,
      observeWebRequestOnly: true,
    });

    const report = {
      generatedAt: new Date().toISOString(),
      runtime: {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
      },
      positiveControlSnapshot,
      probeSentinelAfterAllCases: sentinelProbe.snapshot(),
      cases: {
        caseA,
        caseB,
        caseC_webRequestObserve,
      },
    };
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
    console.log(JSON.stringify({
      ok: true,
      reportPath,
      sentinelHits: report.probeSentinelAfterAllCases,
      caseA_classicOk: caseA.probeResult.classicWorker.ok,
      caseA_moduleOk: caseA.probeResult.moduleWorker.ok,
      caseA_blobBlocked: !caseA.probeResult.blobWorker.ok,
      caseA_sharedOk: caseA.probeResult.sharedWorker.ok,
      caseA_swErr: caseA.probeResult.serviceWorker,
      caseA_classicNestedBlob: caseA.probeResult.classicWorker.reply?.nestedBlobWorker,
      caseB_classicNestedBlob: caseB.probeResult.classicWorker.reply?.nestedBlobWorker,
    }, null, 2));
  } finally {
    await sentinel.close();
    await sentinelProbe.close();
  }
}

app.whenReady().then(async () => {
  try {
    await run();
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
