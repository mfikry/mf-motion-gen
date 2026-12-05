import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

import { resolvePinnedChromePath } from "../../dist/worker/adapters/hyperFramesProducerAdapter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const reportPath = path.join(__dirname, "export_worker_poc_report.json");
const runDir = path.join(__dirname, `.run-export-${process.pid}`);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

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
    wsUpgrades.push({ label, url: req.url, host: req.headers.host ?? null });
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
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

function buildExportFixture(stageDir, sentinelPort) {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });

  fs.writeFileSync(
    path.join(stageDir, "assets", "data.json"),
    JSON.stringify({ ok: true, source: "localhost-local-json", value: 99 }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "helper.mjs"),
    `export function greet(name) { return "hello-" + name; }\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "nested-local-worker.js"),
    `self.postMessage({ nestedLocalRan: true });\n`,
    "utf8"
  );

  const workerBody = (kind) => `
const sentinelOrigin = "http://127.0.0.1:${sentinelPort}";
const wsSentinelOrigin = "ws://127.0.0.1:${sentinelPort}";
const out = {
  kind: ${JSON.stringify(kind)},
  locationOrigin: self.location.origin,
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
${workerBody("classic")}
out.workerType = "classic";
self.postMessage(out);
})();
`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "local-worker-module.mjs"),
    `import { greet } from "./helper.mjs";
${workerBody("module")}
out.workerType = "module";
out.greet = greet("export");
self.postMessage(out);
`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "shared.js"),
    `onconnect = function (e) {
  e.ports[0].postMessage({ sharedWorkerRan: true });
};
`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "sw.js"),
    `self.addEventListener("install", (ev) => { self.skipWaiting(); });
self.addEventListener("activate", (ev) => { ev.waitUntil(self.clients.claim()); });
`,
    "utf8"
  );

  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; frame-src 'none'; object-src 'none';" />`;
  fs.writeFileSync(
    path.join(stageDir, "index.html"),
    `<!DOCTYPE html>
<html>
<head>
  ${cspMeta}
  <meta charset="utf-8">
  <title>Phase 10B Export PoC</title>
  <style>body { margin: 0; background: #101826; color: #fff; font-family: sans-serif; }</style>
</head>
<body>
  <div id="worker-out">pending</div>
  <script>
    window.__EXPORT_POC = (async () => {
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
      try {
        const reg = await navigator.serviceWorker.register("./assets/sw.js");
        const regs = await navigator.serviceWorker.getRegistrations();
        serviceWorker = { ok: true, scope: reg.scope, regCount: regs.length };
        await reg.unregister();
      } catch (err) {
        let regCount = -1;
        try { regCount = (await navigator.serviceWorker.getRegistrations()).length; } catch {}
        serviceWorker = { ok: false, errName: err?.name, errMsg: err?.message, regCount };
      }

      document.getElementById("worker-out").textContent =
        "classic=" + Boolean(classicWorker.ok) +
        ";module=" + Boolean(moduleWorker.ok) +
        ";json=" + (classicWorker.reply?.localFetch?.json?.value ?? "none");

      await new Promise((r) => setTimeout(r, 250));
      return {
        pageOrigin: location.origin,
        isSecureContext: window.isSecureContext,
        domTextAfterWorker: document.getElementById("worker-out").textContent,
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

function createStaticServer(stageDir, { blockServiceWorkerFetch, attachWorkerHttpCspHeader }) {
  const swHeaderLogs = [];
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || "/").split("?")[0];
    const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
    const abs = path.resolve(stageDir, rel);
    if (!abs.startsWith(path.resolve(stageDir)) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const swHeader = req.headers["service-worker"];
    const secFetchDest = req.headers["sec-fetch-dest"];
    if (swHeader || secFetchDest === "serviceworker") {
      swHeaderLogs.push({ url: reqPath, swHeader: swHeader ?? null, secFetchDest: secFetchDest ?? null });
    }

    if (blockServiceWorkerFetch && (swHeader === "script" || secFetchDest === "serviceworker")) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }

    const ext = path.extname(abs).toLowerCase();
    const headers = {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    };

    const isJsWorker =
      rel.endsWith("local-worker.js") ||
      rel.endsWith("local-worker-module.mjs") ||
      rel.endsWith("shared.js");
    if (attachWorkerHttpCspHeader && isJsWorker) {
      headers["Content-Security-Policy"] =
        "default-src 'none'; script-src 'self'; connect-src 'self'; worker-src 'none'; object-src 'none';";
    }

    res.writeHead(200, headers);
    fs.createReadStream(abs).pipe(res);
  });

  return {
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      return server.address().port;
    },
    getSwHeaderLogs() {
      return [...swHeaderLogs];
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }
  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.once("open", resolve);
      this.ws.once("error", reject);
    });
    this.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          else p.resolve(msg.result);
        }
      } else {
        this.events.push(msg);
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function runHeadlessMode(modeName, shellExe, stageDir, sentinelPort, opts) {
  const staticSrv = createStaticServer(stageDir, opts);
  const port = await staticSrv.listen();
  const userDataDir = path.join(runDir, `profile-${modeName}`);
  fs.mkdirSync(userDataDir, { recursive: true });

  const cdpPort = await new Promise((resolve, reject) => {
    const tmpSrv = net.createServer();
    tmpSrv.once("error", reject);
    tmpSrv.listen(0, "127.0.0.1", () => {
      const p = tmpSrv.address().port;
      tmpSrv.close(() => resolve(p));
    });
  });

  const child = spawn(
    shellExe,
    [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      "--window-size=640,360",
      "--no-sandbox",
      `http://localhost:${port}/index.html`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  let cdp = null;
  try {
    let targetWs = null;
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        const list = await res.json();
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) {
          targetWs = page.webSocketDebuggerUrl;
          break;
        }
      } catch {}
    }
    if (!targetWs) {
      throw new Error(`CDP did not open in time for ${modeName}`);
    }

    cdp = new CdpClient(targetWs);
    await cdp.connect();
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");

    let ready = false;
    for (let i = 0; i < 60; i++) {
      const checkRes = await cdp.send("Runtime.evaluate", {
        expression: "location.href.includes('localhost') && Boolean(window.__EXPORT_POC)",
        returnByValue: true,
      });
      if (checkRes?.result?.value === true) {
        ready = true;
        break;
      }
      await sleep(100);
    }
    if (!ready) {
      throw new Error(`window.__EXPORT_POC did not initialize in time for ${modeName}`);
    }

    const evalRes = await cdp.send("Runtime.evaluate", {
      expression: "window.__EXPORT_POC",
      awaitPromise: true,
      returnByValue: true,
    });
    if (evalRes.exceptionDetails) {
      throw new Error(`Runtime exception in ${modeName}: ${JSON.stringify(evalRes.exceptionDetails)}`);
    }
    const probe = evalRes.result?.value;
    if (!probe) {
      throw new Error(`Empty probe result in ${modeName}: ${JSON.stringify(evalRes)}`);
    }

    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    const pngBytes = Buffer.from(shot.data, "base64").length;

    return {
      modeName,
      opts,
      localhostOrigin: `http://localhost:${port}`,
      sentinelPort,
      probe,
      frameCaptureOk: pngBytes > 100 && probe?.domTextAfterWorker === "classic=true;module=true;json=99",
      capturedPngBytes: pngBytes,
      swHeaderLogs: staticSrv.getSwHeaderLogs(),
    };
  } finally {
    if (cdp) cdp.close();
    child.kill();
    await sleep(200);
    await staticSrv.close();
  }
}

async function main() {
  fs.rmSync(runDir, { recursive: true, force: true });
  fs.mkdirSync(runDir, { recursive: true });
  const shellExe = resolvePinnedChromePath();

  const posSentinel = createSentinelServer("export-positive-control");
  const posPort = await posSentinel.listen();
  const posRes = await fetch(`http://127.0.0.1:${posPort}/pos`);
  if (posRes.status !== 200) throw new Error("Export positive control failed");
  const positiveControlSnapshot = posSentinel.snapshot();
  await posSentinel.close();

  const probeSentinel = createSentinelServer("export-probe-sentinel");
  const sentinelPort = await probeSentinel.listen();
  const stageDir = path.join(runDir, "stage");
  buildExportFixture(stageDir, sentinelPort);

  try {
    const mode1 = await runHeadlessMode("mode1_metaOnly_plainServer", shellExe, stageDir, sentinelPort, {
      blockServiceWorkerFetch: false,
      attachWorkerHttpCspHeader: false,
    });
    const snapAfterMode1 = probeSentinel.snapshot();

    // Use separate clean probe sentinel per mode so leaks are isolated per mode
    const probeSentinel2 = createSentinelServer("export-probe-mode2");
    const sentinelPort2 = await probeSentinel2.listen();
    buildExportFixture(stageDir, sentinelPort2);
    const mode2 = await runHeadlessMode("mode2_metaOnly_fileServerSwBlock", shellExe, stageDir, sentinelPort2, {
      blockServiceWorkerFetch: true,
      attachWorkerHttpCspHeader: false,
    });
    const snapAfterMode2 = probeSentinel2.snapshot();
    await probeSentinel2.close();

    const probeSentinel3 = createSentinelServer("export-probe-mode3");
    const sentinelPort3 = await probeSentinel3.listen();
    buildExportFixture(stageDir, sentinelPort3);
    const mode3 = await runHeadlessMode("mode3_withWorkerHttpCspHeader", shellExe, stageDir, sentinelPort3, {
      blockServiceWorkerFetch: true,
      attachWorkerHttpCspHeader: true,
    });
    const snapAfterMode3 = probeSentinel3.snapshot();
    await probeSentinel3.close();

    const report = {
      generatedAt: new Date().toISOString(),
      shellExe,
      positiveControlSnapshot,
      results: {
        mode1: { ...mode1, sentinelSnapshot: snapAfterMode1 },
        mode2: { ...mode2, sentinelSnapshot: snapAfterMode2 },
        mode3: { ...mode3, sentinelSnapshot: snapAfterMode3 },
      },
    };
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
    console.log(JSON.stringify({
      ok: true,
      reportPath,
      mode1_sentinel: snapAfterMode1,
      mode1_classic: mode1.probe.classicWorker.ok,
      mode1_sharedOk: mode1.probe.sharedWorker.ok,
      mode1_swOk: mode1.probe.serviceWorker.ok,
      mode1_blobBlocked: !mode1.probe.blobWorker.ok,
      mode1_classicExternalFetch: mode1.probe.classicWorker.reply?.externalFetch,
      mode1_classicNestedBlob: mode1.probe.classicWorker.reply?.nestedBlobWorker,
      mode2_sentinel: snapAfterMode2,
      mode2_sw: mode2.probe.serviceWorker,
      mode3_sentinel: snapAfterMode3,
      mode3_classicExternalFetch: mode3.probe.classicWorker.reply?.externalFetch,
      mode3_classicNestedBlob: mode3.probe.classicWorker.reply?.nestedBlobWorker,
    }, null, 2));
  } finally {
    await probeSentinel.close();
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  fs.rmSync(runDir, { recursive: true, force: true });
  process.exit(1);
});
