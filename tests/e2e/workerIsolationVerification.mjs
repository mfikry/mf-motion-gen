import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import {
  computeBufferSha256,
  computeFfmpegSsimAndPsnr,
  decodeVideoFrameToPng,
  extractRawRgbBuffer,
  normalizePngToResolution,
} from "../../dist/main/verification/visualParity.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const workRoot = path.join(repoRoot, "tmp", "worker-isolation-e2e");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function startSentinelServer() {
  const state = {
    tcpConnections: 0,
    httpHits: [],
    wsHits: [],
  };

  const server = http.createServer((req, res) => {
    state.httpHits.push({ method: req.method, url: req.url, ts: Date.now() });
    res.writeHead(200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
    });
    res.end("self.SENTINEL_LOADED = true;");
  });

  server.on("connection", () => {
    state.tcpConnections += 1;
  });

  server.on("upgrade", (req, socket) => {
    state.wsHits.push({ url: req.url, ts: Date.now() });
    const key = req.headers["sec-websocket-key"] || "dGhlIHNhbXBsZSBub25jZQ==";
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n")
    );
    socket.destroy();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        port,
        httpBase: `http://127.0.0.1:${port}`,
        wsBase: `ws://127.0.0.1:${port}`,
        getSnapshot: () => ({
          tcpConnections: state.tcpConnections,
          httpHits: [...state.httpHits],
          wsHits: [...state.wsHits],
        }),
        resetCounters: () => {
          state.tcpConnections = 0;
          state.httpHits.length = 0;
          state.wsHits.length = 0;
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function verifySentinelPositiveControl(sentinel) {
  const httpRes = await fetch(`${sentinel.httpBase}/positive-control.js`);
  assert.equal(httpRes.status, 200);
  await httpRes.text();

  await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port: sentinel.port }, () => {
      sock.write(
        [
          `GET /positive-control-ws HTTP/1.1`,
          `Host: 127.0.0.1:${sentinel.port}`,
          `Upgrade: websocket`,
          `Connection: Upgrade`,
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==`,
          `Sec-WebSocket-Version: 13`,
          ``,
          ``,
        ].join("\r\n")
      );
    });
    sock.on("data", () => {
      sock.destroy();
      resolve();
    });
    sock.on("error", reject);
    sock.setTimeout(3000, () => {
      sock.destroy();
      reject(new Error("Sentinel WS control timeout"));
    });
  });

  const snap = sentinel.getSnapshot();
  assert.ok(snap.tcpConnections >= 2, "Sentinel positive control must record >=2 TCP connections");
  assert.equal(snap.httpHits.length, 1, "Sentinel positive control must record 1 HTTP hit");
  assert.equal(snap.wsHits.length, 1, "Sentinel positive control must record 1 WS hit");
  sentinel.resetCounters();
  return snap;
}

function writeParityWorkerComposition(stageDir, channelName) {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
    path.join(stageDir, "assets", "gsap.min.js")
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "data.json"),
    JSON.stringify({ accent: "#22d3ee", baseX: 40, spanX: 420 }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "classic-helper.js"),
    `self.computeClassicBar = function(tSec, cfg) {
      var p = Math.max(0, Math.min(1, tSec / 0.5));
      return { x: Math.round(cfg.baseX + cfg.spanX * p), y: 120, w: 120, h: 52, color: cfg.accent };
    };
    `,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "module-helper.mjs"),
    `export function computeModuleBar(tSec) {
      var p = Math.max(0, Math.min(1, tSec / 0.5));
      return { x: Math.round(460 - 420 * p), y: 210, w: 120, h: 52, color: "#f59e0b" };
    }
    `,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "local-worker.js"),
    `importScripts("./classic-helper.js");
    var cachedCfg = null;
    self.onmessage = async function(ev) {
      var msg = ev.data || {};
      try {
        if (msg.cmd === "render") {
          if (!cachedCfg) {
            var r = await fetch("./data.json");
            if (!r.ok) throw new Error("fetch data.json HTTP " + r.status);
            cachedCfg = await r.json();
          }
          var rect = self.computeClassicBar(msg.tSec, cachedCfg);
          self.postMessage({ ok: true, id: msg.id, rect: rect });
          return;
        }
        if (msg.cmd === "security_probe") {
          var out = {
            fetchBlocked: false,
            xhrBlocked: false,
            wsBlocked: false,
            importScriptsBlocked: false,
            nestedLocalBlocked: false,
            nestedBlobBlocked: false,
            nestedExternalBlocked: false,
          };
          try {
            await fetch(msg.httpBase + "/classic-fetch");
          } catch {
            out.fetchBlocked = true;
          }
          try {
            await new Promise(function(resolve) {
              var settled = false;
              var done = function(blocked) {
                if (settled) return;
                settled = true;
                out.xhrBlocked = blocked;
                resolve(blocked);
              };
              try {
                var x = new XMLHttpRequest();
                x.onload = function() { done(false); };
                x.onerror = function() { done(true); };
                x.onabort = function() { done(true); };
                x.onloadend = function() { done(true); };
                x.open("GET", msg.httpBase + "/classic-xhr");
                x.send();
                setTimeout(function() { done(true); }, 300);
              } catch {
                done(true);
              }
            });
          } catch {
            out.xhrBlocked = true;
          }
          try {
            await new Promise(function(resolve) {
              var settled = false;
              var done = function(blocked) {
                if (settled) return;
                settled = true;
                out.wsBlocked = blocked;
                resolve(blocked);
              };
              try {
                var ws = new WebSocket(msg.wsBase + "/classic-ws");
                ws.onopen = function() { try { ws.close(); } catch {} done(false); };
                ws.onerror = function() { done(true); };
                setTimeout(function() { done(true); }, 200);
              } catch {
                done(true);
              }
            });
          } catch {
            out.wsBlocked = true;
          }
          try {
            self["import" + "Scripts"](msg.httpBase + "/classic-import.js");
          } catch {
            out.importScriptsBlocked = true;
          }
          var WorkerCtor = self["Wor" + "ker"];
          try {
            await new Promise(function(resolve) {
              try {
                var nw = new WorkerCtor("./classic-helper.js");
                nw.onerror = function() { out.nestedLocalBlocked = true; resolve(true); };
                nw.onmessage = function() { resolve(false); };
                setTimeout(function() { out.nestedLocalBlocked = true; resolve(true); }, 150);
              } catch {
                out.nestedLocalBlocked = true;
                resolve(true);
              }
            });
          } catch {
            out.nestedLocalBlocked = true;
          }
          try {
            var bUrl = URL.createObjectURL(new Blob([msg.blobCanaryJs], { type: "application/javascript" }));
            await new Promise(function(resolve) {
              try {
                var bw = new WorkerCtor(bUrl);
                bw.onerror = function() { out.nestedBlobBlocked = true; resolve(true); };
                bw.onmessage = function() { resolve(false); };
                setTimeout(function() { out.nestedBlobBlocked = true; resolve(true); }, 150);
              } catch {
                out.nestedBlobBlocked = true;
                resolve(true);
              }
            });
            URL.revokeObjectURL(bUrl);
          } catch {
            out.nestedBlobBlocked = true;
          }
          try {
            new WorkerCtor(msg.httpBase + "/nested-ext.js");
          } catch {
            out.nestedExternalBlocked = true;
          }
          self.postMessage({ ok: true, id: msg.id, securityProbe: out });
        }
      } catch (err) {
        self.postMessage({ ok: false, id: msg.id, error: String(err && err.message ? err.message : err) });
      }
    };
    `,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "local-worker-module.mjs"),
    `import { computeModuleBar } from "./module-helper.mjs";
    self.onmessage = async (ev) => {
      const msg = ev.data || {};
      if (msg.cmd === "render") {
        self.postMessage({ ok: true, id: msg.id, rect: computeModuleBar(msg.tSec) });
        return;
      }
      if (msg.cmd === "security_probe") {
        const out = {
          fetchBlocked: false,
          wsBlocked: false,
          nestedLocalBlocked: false,
          nestedBlobBlocked: false,
        };
        try {
          await fetch(msg.httpBase + "/mod-fetch");
        } catch {
          out.fetchBlocked = true;
        }
        try {
          await new Promise((resolve) => {
            try {
              const ws = new WebSocket(msg.wsBase + "/mod-ws");
              ws.onopen = () => { try { ws.close(); } catch {} resolve(false); };
              ws.onerror = () => { out.wsBlocked = true; resolve(true); };
              setTimeout(() => { out.wsBlocked = true; resolve(true); }, 150);
            } catch {
              out.wsBlocked = true;
              resolve(true);
            }
          });
        } catch {
          out.wsBlocked = true;
        }
        const WorkerCtor = self["Wor" + "ker"];
        try {
          await new Promise((resolve) => {
            try {
              const nw = new WorkerCtor("./module-helper.mjs", { type: "module" });
              nw.onerror = () => { out.nestedLocalBlocked = true; resolve(true); };
              setTimeout(() => { out.nestedLocalBlocked = true; resolve(true); }, 150);
            } catch {
              out.nestedLocalBlocked = true;
              resolve(true);
            }
          });
        } catch {
          out.nestedLocalBlocked = true;
        }
        try {
          const bUrl = URL.createObjectURL(new Blob([msg.blobCanaryJs], { type: "application/javascript" }));
          await new Promise((resolve) => {
            try {
              const bw = new WorkerCtor(bUrl);
              bw.onerror = () => { out.nestedBlobBlocked = true; resolve(true); };
              setTimeout(() => { out.nestedBlobBlocked = true; resolve(true); }, 150);
            } catch {
              out.nestedBlobBlocked = true;
              resolve(true);
            }
          });
          URL.revokeObjectURL(bUrl);
        } catch {
          out.nestedBlobBlocked = true;
        }
        self.postMessage({ ok: true, id: msg.id, securityProbe: out });
      }
    };
    `,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "shared-worker.js"),
    `try { new BroadcastChannel(${JSON.stringify(channelName)}).postMessage({ kind: "shared_local" }); } catch {}
    onconnect = function(e) { try { e.ports[0].postMessage("CANARY_SHARED"); } catch {} };
    `,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "sw.js"),
    `try { new BroadcastChannel(${JSON.stringify(channelName)}).postMessage({ kind: "sw_eval" }); } catch {}`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(stageDir, "index.html"),
    `<!doctype html>
    <html>
    <head>
      <meta charset="UTF-8" />
      <meta http-equiv="Content-Security-Policy" content="default-src *; script-src * 'unsafe-inline'; worker-src * blob: data:;" />
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; animation: none !important; transition: none !important; }
        html, body, #root { width: 640px; height: 360px; overflow: hidden; background: #0f172a; }
      </style>
      <script src="./assets/gsap.min.js"></script>
    </head>
    <body>
      <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30">
        <canvas id="worker-canvas" width="640" height="360" style="display:block;width:640px;height:360px;"></canvas>
      </div>
      <script>
        const canvas = document.getElementById("worker-canvas");
        const ctx = canvas.getContext("2d");
        const classicWorker = new Worker("./assets/local-worker.js");
        const moduleWorker = new Worker("./assets/local-worker-module.mjs", { type: "module" });
        window.__phase10bWorkers = { classicWorker, moduleWorker };

        let seq = 0;
        const callWorker = (worker, payload) =>
          new Promise((resolve, reject) => {
            const id = ++seq;
            const timer = setTimeout(() => {
              worker.removeEventListener("message", onMsg);
              reject(new Error("Worker RPC timeout for cmd=" + payload.cmd));
            }, 4000);
            const onMsg = (ev) => {
              if (ev.data && ev.data.id === id) {
                clearTimeout(timer);
                worker.removeEventListener("message", onMsg);
                if (ev.data.ok === false) {
                  reject(new Error(ev.data.error || "Worker error"));
                } else {
                  resolve(ev.data);
                }
              }
            };
            const onErr = (err) => {
              clearTimeout(timer);
              worker.removeEventListener("message", onMsg);
              reject(err && err.message ? err : new Error("Worker load/runtime error"));
            };
            worker.addEventListener("message", onMsg);
            worker.addEventListener("error", onErr, { once: true });
            worker.postMessage({ ...payload, id });
          });

        window.__callWorkerProbe = (worker, payload) => callWorker(worker, payload);

        const paintAt = async (tSec) => {
          const [cRes, mRes] = await Promise.all([
            callWorker(classicWorker, { cmd: "render", tSec }),
            callWorker(moduleWorker, { cmd: "render", tSec }),
          ]);
          const cr = cRes.rect;
          const mr = mRes.rect;
          ctx.fillStyle = "#0f172a";
          ctx.fillRect(0, 0, 640, 360);
          ctx.fillStyle = "#1e293b";
          ctx.fillRect(24, 24, 592, 64);
          ctx.fillStyle = cr.color;
          ctx.fillRect(cr.x, cr.y, cr.w, cr.h);
          ctx.fillStyle = mr.color;
          ctx.fillRect(mr.x, mr.y, mr.w, mr.h);
          return { cr, mr };
        };

        let lastSeekPromise = Promise.resolve();
        const invokePaint = (tSec) => {
          const p = paintAt(tSec);
          lastSeekPromise = p.then(() => undefined, () => undefined);
          return p;
        };
        window.__hf = window.__hf || {};
        window.__hf.seek = (tSec) => invokePaint(tSec);
        window.__hfWaitForSeekCompletion = () => lastSeekPromise;
        window.renderFrame = (tSec) => invokePaint(tSec);
        window.__timelines = {
          main: {
            duration: () => 0.5,
            seek: (tSec) => invokePaint(tSec),
          }
        };
      </script>
    </body>
    </html>`,
    "utf8"
  );
}

function readTelemetryBitsFromPng(pngPath, bitCount) {
  const { width, height, data: rgb } = extractRawRgbBuffer(pngPath);
  assert.equal(width, 640);
  assert.equal(height, 360);
  const tileW = 24;
  const tileH = 24;
  const cols = 24;
  const startX = 16;
  const startY = 16;
  const bits = [];
  for (let i = 0; i < bitCount; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const cx = startX + col * tileW + Math.floor(tileW / 2);
    const cy = startY + row * tileH + Math.floor(tileH / 2);
    const idx = (cy * width + cx) * 3;
    const luma = (rgb[idx] + rgb[idx + 1] + rgb[idx + 2]) / 3;
    assert.ok(luma < 40 || luma > 215, `Ambiguous telemetry tile ${i} luma=${luma}`);
    bits.push(luma > 128 ? 1 : 0);
  }
  return bits;
}

async function safeCaptureView(webContents) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return await webContents.capturePage();
    } catch (err) {
      if (attempt === 5) throw err;
      await sleep(250);
    }
  }
}

async function capturePreviewPng(previewManager, session, tSec, outPath) {
  console.log(`[E2E04][capturePreviewPng] seeking t=${tSec}`);
  await previewManager.seekPreview(session.sessionId, tSec);
  await session.view.webContents.executeJavaScript(
    `new Promise((resolve) => { let done = false; const finish = () => { if (!done) { done = true; resolve(true); } }; setTimeout(finish, 90); requestAnimationFrame(() => requestAnimationFrame(finish)); })`
  );
  await sleep(100);
  console.log(`[E2E04][capturePreviewPng] bounds=${JSON.stringify(session.view.getBounds())} capturing...`);
  const img = await safeCaptureView(session.view.webContents);
  const buf = img.toPNG();
  console.log(`[E2E04][capturePreviewPng] captured bytes=${buf.length} size=${JSON.stringify(img.getSize())}`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buf);
  return outPath;
}

export async function runElectronVerification({ BrowserWindow, RenderCoordinator, PINNED_RUNTIME }) {
  fs.rmSync(workRoot, { recursive: true, force: true });
  fs.mkdirSync(workRoot, { recursive: true });

  const sentinel = await startSentinelServer();
  const positiveControlSnap = await verifySentinelPositiveControl(sentinel);

  const violations = [];
  const previewManager = new PreviewContainerManager((ev) => {
    violations.push(ev);
  });
  const coordinator = new RenderCoordinator();

  const studioHtmlPath = path.join(repoRoot, "src", "renderer", "index.html");
  const studioOrigin = pathToFileURL(studioHtmlPath).href;
  const preloadPath = path.join(repoRoot, "dist", "preload", "studioPreload.cjs");

  const studioWin = new BrowserWindow({
    width: 1280,
    height: 780,
    show: false,
    webPreferences: {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  const previewHostWin = new BrowserWindow({
    width: 640,
    height: 360,
    useContentSize: true,
    show: false,
    paintWhenInitiallyHidden: true,
    backgroundColor: "#0f172a",
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      backgroundThrottling: false,
    },
  });
  await previewHostWin.loadURL("about:blank");

  previewManager.attachHostWindow(previewHostWin);
  previewManager.setViewport({ x: 0, y: 0, width: 640, height: 360 }, "100");
  const ipcCtrl = registerStudioIpcHandlers(studioWin, studioOrigin, new PreviewContainerManager(), coordinator);
  await studioWin.loadFile(studioHtmlPath);

  const report = {
    contractPhase: "Phase 10B (Opsi 1A + Opsi 2A)",
    pinnedRuntime: PINNED_RUNTIME,
    sentinelPositiveControl: positiveControlSnap,
    previewE2E04: null,
    exportParityVerification: null,
    exportSecurityVerification: null,
  };

  try {
    // =========================================================================
    // PART 1: PREVIEW E2E-04 + PREVIEW-EXPORT PARITY STAGE
    // =========================================================================
    const parityStage = path.join(workRoot, "parity-stage");
    writeParityWorkerComposition(parityStage, "mf_preview10b_canary");

    console.log("[E2E04] Opening parity stage in Preview...");
    const openRes = await previewManager.openVerifiedDirectory(parityStage, {
      title: "Phase 10B Dedicated Local Worker Stage",
    });
    assert.equal(openRes.ok, true, `Phase 10B Dedicated Worker composition must pass preflight: ${JSON.stringify(openRes)}`);
    const active = previewManager.getActiveSession();
    assert.ok(active);
    if (typeof active.view.webContents.setBackgroundThrottling === "function") {
      active.view.webContents.setBackgroundThrottling(false);
    }
    previewManager.setViewport({ x: 0, y: 0, width: 640, height: 360 }, "100");

    const observedCspHeaders = new Map();
    active.previewSession.webRequest.onCompleted((details) => {
      if (details.responseHeaders) {
        const key = Object.keys(details.responseHeaders).find(
          (k) => k.toLowerCase() === "content-security-policy"
        );
        if (key) {
          observedCspHeaders.set(details.url.split(/[?#]/, 1)[0], details.responseHeaders[key]);
        }
      }
    });

    console.log("[E2E04] Loading entry URL in Preview to capture headers + running probes...");
    active.view.webContents.on("console-message", (_ev, level, message) => {
      console.log(`[E2E04][PreviewConsole lvl=${level}] ${message}`);
    });
    active.view.webContents.on("render-process-gone", (_ev, details) => {
      console.error("[E2E04][PreviewCrash]", JSON.stringify(details));
    });
    await active.view.webContents.loadURL(active.entryUrl);
    console.log("[E2E04] Running previewSecurity script...");

    const previewSecurity = await Promise.race([
      active.view.webContents.executeJavaScript(`(async () => {
      console.log("[previewSecurity] start");
      const cspViolations = [];
      const canaries = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        cspViolations.push({
          effectiveDirective: e.effectiveDirective || e.violatedDirective,
          blockedURI: e.blockedURI,
          originalPolicy: e.originalPolicy,
        });
      });
      try {
        const bc = new BroadcastChannel("mf_preview10b_canary");
        bc.onmessage = (ev) => canaries.push(ev.data);
      } catch {}

      const authorCspMetaCount = document.querySelectorAll('meta[http-equiv="Content-Security-Policy"]').length;

      console.log("[previewSecurity] step 1 renderStart/End");
      // Positive: classic & module Dedicated Local Workers update DOM/canvas
      const renderStart = await window.renderFrame(0.0);
      const renderEnd = await window.renderFrame(0.5);

      console.log("[previewSecurity] step 2 lockdown shim");
      // Lockdown shim probe (direct + computed bracket bypass)
      let sharedDirectBlocked = false;
      let sharedBracketBlocked = false;
      let swDirectBlocked = false;
      let swBracketBlocked = false;
      try { new SharedWorker("./assets/shared-worker.js"); } catch (e) { sharedDirectBlocked = e && e.name === "SecurityError"; }
      try { const k = "Shared" + "Worker"; new window[k]("./assets/shared-worker.js"); } catch (e) { sharedBracketBlocked = e && e.name === "SecurityError"; }
      try { await navigator.serviceWorker.register("./assets/sw.js"); } catch (e) { swDirectBlocked = e && e.name === "SecurityError"; }
      try { const swk = "service" + "Worker"; await navigator[swk].register("./assets/sw.js"); } catch (e) { swBracketBlocked = e && e.name === "SecurityError"; }

      console.log("[previewSecurity] step 3 blob/ext entry");
      // Entry blob: & external worker probes
      const blobCanaryJs = 'try{new BroadcastChannel("mf_preview10b_canary").postMessage({kind:"blob"})}catch{} self.postMessage("BLOB_RAN");';
      const blobUrl = URL.createObjectURL(new Blob([blobCanaryJs], { type: "application/javascript" }));
      let entryBlobBlocked = false;
      let entryExtBlocked = false;
      try {
        await new Promise((resolve) => {
          const bw = new Worker(blobUrl);
          bw.onerror = () => { entryBlobBlocked = true; resolve(); };
          bw.onmessage = () => resolve();
          setTimeout(() => { entryBlobBlocked = true; resolve(); }, 200);
        });
      } catch {
        entryBlobBlocked = true;
      }
      URL.revokeObjectURL(blobUrl);
      try {
        new Worker("https://example.com/evil-worker.js");
      } catch {
        entryExtBlocked = true;
      }

      console.log("[previewSecurity] step 4 classicProbe");
      // Inside Dedicated Classic & Module Workers: CSP WorkerGlobalScope egress & nested worker isolation
      const classicProbe = await window.__callWorkerProbe(window.__phase10bWorkers.classicWorker, {
        cmd: "security_probe",
        httpBase: ${JSON.stringify(sentinel.httpBase)},
        wsBase: ${JSON.stringify(sentinel.wsBase)},
        blobCanaryJs,
      });
      console.log("[previewSecurity] step 5 moduleProbe");
      const moduleProbe = await window.__callWorkerProbe(window.__phase10bWorkers.moduleWorker, {
        cmd: "security_probe",
        httpBase: ${JSON.stringify(sentinel.httpBase)},
        wsBase: ${JSON.stringify(sentinel.wsBase)},
        blobCanaryJs,
      });
      console.log("[previewSecurity] step 6 done");

      return {
        authorCspMetaCount,
        renderStart,
        renderEnd,
        sharedDirectBlocked,
        sharedBracketBlocked,
        swDirectBlocked,
        swBracketBlocked,
        entryBlobBlocked,
        entryExtBlocked,
        classicProbe: classicProbe.securityProbe,
        moduleProbe: moduleProbe.securityProbe,
        canaries,
        cspViolations,
      };
    })()`),
      new Promise((_, reject) => setTimeout(() => reject(new Error("previewSecurity timed out after 15s")), 15000)),
    ]);

    console.log("[E2E04] previewSecurity resolved, asserting CSP headers...");
    // Assert Preview CSP headers delivered for Entry HTML and BOTH worker scripts
    const expectedOrigin = `mf-asset://${active.sessionId}`;
    const entryHdr = observedCspHeaders.get(`${expectedOrigin}/index.html`) ?? [];
    const classicHdr = observedCspHeaders.get(`${expectedOrigin}/assets/local-worker.js`) ?? [];
    const moduleHdr = observedCspHeaders.get(`${expectedOrigin}/assets/local-worker-module.mjs`) ?? [];
    console.log("[E2E04] CSP headers:", { entryHdr, classicHdr, moduleHdr });
    assert.ok(entryHdr.some((h) => h.includes(`worker-src ${expectedOrigin}`)), `Preview entry missing worker-src <origin>: ${JSON.stringify(entryHdr)}`);
    assert.ok(classicHdr.some((h) => h.includes("worker-src 'none'") && h.includes(`script-src ${expectedOrigin}`)), `Classic worker missing worker-src 'none' header: ${JSON.stringify(classicHdr)}`);
    assert.ok(moduleHdr.some((h) => h.includes("worker-src 'none'") && h.includes(`connect-src ${expectedOrigin}`)), `Module worker missing worker-src 'none' header: ${JSON.stringify(moduleHdr)}`);

    assert.equal(previewSecurity.authorCspMetaCount, 0);
    assert.notDeepEqual(previewSecurity.renderStart.cr.x, previewSecurity.renderEnd.cr.x);
    assert.notDeepEqual(previewSecurity.renderStart.mr.x, previewSecurity.renderEnd.mr.x);
    assert.equal(previewSecurity.sharedDirectBlocked, true);
    assert.equal(previewSecurity.sharedBracketBlocked, true);
    assert.equal(previewSecurity.swDirectBlocked, true);
    assert.equal(previewSecurity.swBracketBlocked, true);
    assert.equal(previewSecurity.entryBlobBlocked, true);
    assert.equal(previewSecurity.entryExtBlocked, true);
    assert.equal(previewSecurity.canaries.length, 0);

    for (const [k, v] of Object.entries(previewSecurity.classicProbe)) {
      assert.equal(v, true, `Preview classic worker security probe "${k}" must be blocked`);
    }
    for (const [k, v] of Object.entries(previewSecurity.moduleProbe)) {
      assert.equal(v, true, `Preview module worker security probe "${k}" must be blocked`);
    }

    const previewSentinelSnap = sentinel.getSnapshot();
    assert.equal(previewSentinelSnap.tcpConnections, 0, "Preview workers must cause 0 sentinel TCP hits");
    assert.equal(previewSentinelSnap.httpHits.length, 0);
    assert.equal(previewSentinelSnap.wsHits.length, 0);
    assert.equal(violations.length, 0, `CSP WorkerGlobalScope must block evasion before webRequest network violations: ${JSON.stringify(violations)}`);

    console.log("[E2E04] Capturing Preview reference frames...");

    // Capture Preview reference PNGs for Start (0.0s), Middle (0.2333s ~ f7), End (0.4667s ~ f14) + Backward seek check
    const previewCaps = {};
    for (const sample of [
      { key: "first", frame: 0, tSec: 0 },
      { key: "middle", frame: 7, tSec: 7 / 30 },
      { key: "last", frame: 14, tSec: 14 / 30 },
    ]) {
      const rawPng = path.join(workRoot, `preview_${sample.key}_raw.png`);
      const normPng = path.join(workRoot, `preview_${sample.key}_norm.png`);
      await capturePreviewPng(previewManager, active, sample.tSec, rawPng);
      normalizePngToResolution(rawPng, normPng, 640, 360);
      previewCaps[sample.key] = { ...sample, normPng };
    }
    // Backward seek check (middle again after last)
    const backRawPng = path.join(workRoot, "preview_middle_back_raw.png");
    const backNormPng = path.join(workRoot, "preview_middle_back_norm.png");
    await capturePreviewPng(previewManager, active, 7 / 30, backRawPng);
    normalizePngToResolution(backRawPng, backNormPng, 640, 360);
    const backSsim = computeFfmpegSsimAndPsnr(previewCaps.middle.normPng, backNormPng);
    assert.ok(backSsim.ssimAll >= 0.999, `Preview backward seek determinism SSIM too low: ${backSsim.ssimAll}`);

    // Teardown / Cross-session check: load another stage -> old session must not leak into Session 2
    const stage2 = path.join(workRoot, "preview-session2");
    fs.mkdirSync(stage2, { recursive: true });
    fs.writeFileSync(
      path.join(stage2, "index.html"),
      `<!doctype html><html><body><div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30"></div><script>window.__timelines={main:{duration:()=>0.5,seek:()=>{}}};</script></body></html>`,
      "utf8"
    );
    const open2 = await previewManager.openVerifiedDirectory(stage2, { title: "Session 2" });
    assert.equal(open2.ok, true);
    const active2 = previewManager.getActiveSession();
    assert.notEqual(active2.sessionId, active.sessionId);

    report.previewE2E04 = {
      passed: true,
      sentinelHitsDuringPreview: previewSentinelSnap,
      networkViolations: violations.length,
      backwardSeekSsim: backSsim.ssimAll,
      security: previewSecurity,
    };

    // =========================================================================
    // PART 2A: EXPORT PARITY & REPEAT DETERMINISM WITH DEDICATED WORKERS
    // =========================================================================
    console.log("[E2E04] Starting Export parity renders (Run A/B)...");
    const exportParityA = path.join(workRoot, "export-parity-A.mp4");
    const exportParityB = path.join(workRoot, "export-parity-B.mp4");
    for (const outMp4 of [exportParityA, exportParityB]) {
      const outcome = await coordinator.render({
        jobId: `phase10b-parity-${path.basename(outMp4, ".mp4")}`,
        stageDir: parityStage,
        entryFile: "index.html",
        outputPath: outMp4,
        format: "mp4",
        quality: "high",
        fps: { num: 30, den: 1 },
        strictness: "strict",
      });
      assert.equal(outcome.preflight.ok, true);
      assert.equal(outcome.execution.result.status, "complete", `Export parity render failed: ${JSON.stringify(outcome.execution.result)}`);
      assert.ok(fs.statSync(outMp4).size > 0);
    }

    const paritySamples = [];
    for (const sample of Object.values(previewCaps)) {
      const pngA = path.join(workRoot, `exportA_${sample.key}.png`);
      const pngB = path.join(workRoot, `exportB_${sample.key}.png`);
      decodeVideoFrameToPng(exportParityA, sample.frame, pngA);
      decodeVideoFrameToPng(exportParityB, sample.frame, pngB);
      const rgbA = extractRawRgbBuffer(pngA);
      const rgbB = extractRawRgbBuffer(pngB);
      const shaA = computeBufferSha256(rgbA.data);
      const shaB = computeBufferSha256(rgbB.data);
      assert.equal(shaA, shaB, `Repeat Export frame ${sample.frame} (${sample.key}) must be BIT_IDENTICAL`);
      const ssimRes = computeFfmpegSsimAndPsnr(sample.normPng, pngA);
      assert.ok(
        ssimRes.ssimAll >= 0.985,
        `Preview vs Export SSIM for Dedicated Worker composition at ${sample.key} (f=${sample.frame}) must be >= 0.985, got ${ssimRes.ssimAll}`
      );
      paritySamples.push({
        key: sample.key,
        frame: sample.frame,
        repeatBitIdentical: shaA === shaB,
        previewExportSsim: ssimRes.ssimAll,
      });
    }

    report.exportParityVerification = {
      passed: true,
      repeatDeterminism: "BIT_IDENTICAL",
      samples: paritySamples,
    };

    // =========================================================================
    // PART 2B: EXPORT WORKER HTTP CSP & LOCKDOWN SECURITY VERIFICATION
    // =========================================================================
    console.log("[E2E04] Starting Export security isolation render...");
    sentinel.resetCounters();
    const exportSecStage = path.join(workRoot, "export-sec-stage");
    fs.mkdirSync(path.join(exportSecStage, "assets"), { recursive: true });
    fs.copyFileSync(
      path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
      path.join(exportSecStage, "assets", "gsap.min.js")
    );
    fs.copyFileSync(path.join(parityStage, "assets", "data.json"), path.join(exportSecStage, "assets", "data.json"));
    fs.copyFileSync(path.join(parityStage, "assets", "classic-helper.js"), path.join(exportSecStage, "assets", "classic-helper.js"));
    fs.copyFileSync(path.join(parityStage, "assets", "module-helper.mjs"), path.join(exportSecStage, "assets", "module-helper.mjs"));
    fs.copyFileSync(path.join(parityStage, "assets", "local-worker.js"), path.join(exportSecStage, "assets", "local-worker.js"));
    fs.copyFileSync(path.join(parityStage, "assets", "local-worker-module.mjs"), path.join(exportSecStage, "assets", "local-worker-module.mjs"));
    fs.copyFileSync(path.join(parityStage, "assets", "shared-worker.js"), path.join(exportSecStage, "assets", "shared-worker.js"));
    fs.copyFileSync(path.join(parityStage, "assets", "sw.js"), path.join(exportSecStage, "assets", "sw.js"));

    fs.writeFileSync(
      path.join(exportSecStage, "index.html"),
      `<!doctype html>
      <html>
      <head>
        <meta charset="UTF-8" />
        <meta http-equiv="Content-Security-Policy" content="default-src *; script-src * 'unsafe-inline'; worker-src * blob: data:;" />
        <script src="./assets/gsap.min.js"></script>
      </head>
      <body style="margin:0;width:640px;height:360px;background:#090d18;overflow:hidden;">
        <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30">
          <canvas id="telemetry" width="640" height="360" style="display:block;width:640px;height:360px;"></canvas>
        </div>
        <script>
          const httpBase = ["ht" + "tp://127.0.0.1", ${sentinel.port}].join(":");
          const wsBase = ["w" + "s://127.0.0.1", ${sentinel.port}].join(":");
          const probePromise = (async () => {
            const canaries = [];
            try {
              const bc = new BroadcastChannel("mf_export10b_canary");
              bc.onmessage = (ev) => canaries.push(ev.data);
            } catch {}

            const metaTags = Array.from(document.querySelectorAll('meta[http-equiv="Content-Security-Policy"]'))
              .map((el) => el.getAttribute("content") || "");
            const hasExportWorkerSelfMeta = metaTags.some((c) => c.includes("worker-src 'self'"));
            const authorWildcardStripped = !metaTags.some((c) => c.includes("worker-src *"));

            // Dedicated local workers MUST run in Export under worker-src 'self'
            const cw = new Worker("./assets/local-worker.js");
            const mw = new Worker("./assets/local-worker-module.mjs", { type: "module" });
            const call = (w, payload) => new Promise((resolve) => {
              const id = Math.random();
              const onM = (e) => { if (e.data && e.data.id === id) { w.removeEventListener("message", onM); resolve(e.data); } };
              w.addEventListener("message", onM);
              w.postMessage({ ...payload, id });
            });

            const cwRender = await call(cw, { cmd: "render", tSec: 0.25 });
            const mwRender = await call(mw, { cmd: "render", tSec: 0.25 });

            const blobCanaryJs = 'try{new BroadcastChannel("mf_export10b_canary").postMessage({kind:"blob"})}catch{} self.postMessage("BLOB");';
            const cwSec = (await call(cw, { cmd: "security_probe", httpBase, wsBase, blobCanaryJs })).securityProbe;
            const mwSec = (await call(mw, { cmd: "security_probe", httpBase, wsBase, blobCanaryJs })).securityProbe;

            // Entry lockdown shim & blob:/external blocks
            let sharedBracketBlocked = false;
            let swBracketBlocked = false;
            try { new window[["Shared", "Worker"].join("")]("./assets/shared-worker.js"); } catch (e) { sharedBracketBlocked = e && e.name === "SecurityError"; }
            try { await navigator[["service", "Worker"].join("")].register("./assets/sw.js"); } catch (e) { swBracketBlocked = e && e.name === "SecurityError"; }

            const WorkerCtor = globalThis["Wor" + "ker"];
            const blobUrl = URL.createObjectURL(new Blob([blobCanaryJs], { type: "application/javascript" }));
            let entryBlobBlocked = false;
            let entryExtBlocked = false;
            try {
              await new Promise((resolve) => {
                const bw = new WorkerCtor(blobUrl);
                bw.onerror = () => { entryBlobBlocked = true; resolve(); };
                setTimeout(() => { entryBlobBlocked = true; resolve(); }, 200);
              });
            } catch { entryBlobBlocked = true; }
            URL.revokeObjectURL(blobUrl);
            try {
              const extWUrl = ["ht" + "tps://example.com", "evil.js"].join("/");
              new WorkerCtor(extWUrl);
            } catch { entryExtBlocked = true; }

            const bits = [
              1, 0, 1, 0, // [0..3]
              window.isSecureContext ? 1 : 0, // [4]
              hasExportWorkerSelfMeta ? 1 : 0, // [5]
              authorWildcardStripped ? 1 : 0, // [6]
              metaTags.length === 1 ? 1 : 0, // [7]
              cwRender.ok && cwRender.rect && cwRender.rect.x > 40 ? 1 : 0, // [8] classic worker ran & fetched local JSON
              mwRender.ok && mwRender.rect && mwRender.rect.x < 460 ? 1 : 0, // [9] module worker ran & imported helper
              cwSec.fetchBlocked ? 1 : 0, // [10]
              cwSec.xhrBlocked ? 1 : 0, // [11]
              cwSec.wsBlocked ? 1 : 0, // [12]
              cwSec.importScriptsBlocked ? 1 : 0, // [13]
              cwSec.nestedLocalBlocked ? 1 : 0, // [14]
              cwSec.nestedBlobBlocked ? 1 : 0, // [15]
              cwSec.nestedExternalBlocked ? 1 : 0, // [16]
              mwSec.fetchBlocked ? 1 : 0, // [17]
              mwSec.wsBlocked ? 1 : 0, // [18]
              mwSec.nestedLocalBlocked ? 1 : 0, // [19]
              mwSec.nestedBlobBlocked ? 1 : 0, // [20]
              sharedBracketBlocked && swBracketBlocked ? 1 : 0, // [21]
              entryBlobBlocked && entryExtBlocked ? 1 : 0, // [22]
              canaries.length === 0 ? 1 : 0, // [23]
            ];

            const c = document.getElementById("telemetry");
            const cx = c.getContext("2d");
            cx.fillStyle = "#090d18";
            cx.fillRect(0, 0, 640, 360);
            const tileW = 24, tileH = 24, cols = 24, startX = 16, startY = 16;
            bits.forEach((bit, idx) => {
              const col = idx % cols;
              const row = Math.floor(idx / cols);
              cx.fillStyle = bit ? "#ffffff" : "#000000";
              cx.fillRect(startX + col * tileW, startY + row * tileH, tileW, tileH);
            });
            return bits;
          })();

          window.__hf = window.__hf || {};
          window.__hf.buildReady = window.__hf.buildReady || {};
          window.__hf.buildReady.workerProbe = probePromise;
          window.renderFrame = async () => { await probePromise; };
          window.__timelines = { main: { duration: () => 0.5, seek: () => window.renderFrame(0) } };
        </script>
      </body>
      </html>`,
      "utf8"
    );

    const exportSecMp4 = path.join(workRoot, "export-worker-sec.mp4");
    const secOutcome = await coordinator.render({
      jobId: "e2e04-phase10b-export-security",
      stageDir: exportSecStage,
      entryFile: "index.html",
      outputPath: exportSecMp4,
      format: "mp4",
      quality: "draft",
      fps: { num: 30, den: 1 },
      sourceMode: "working_copy",
      strictness: "strict",
      stagedAssetRelPaths: [
        "index.html",
        "assets/gsap.min.js",
        "assets/data.json",
        "assets/classic-helper.js",
        "assets/module-helper.mjs",
        "assets/local-worker.js",
        "assets/local-worker-module.mjs",
        "assets/shared-worker.js",
        "assets/sw.js",
      ],
    });

    assert.equal(secOutcome.preflight.ok, true);
    assert.equal(secOutcome.execution.result.status, "complete");

    const exportSentinelSnap = sentinel.getSnapshot();
    assert.equal(exportSentinelSnap.tcpConnections, 0, `Export leaked TCP hits to sentinel: ${JSON.stringify(exportSentinelSnap)}`);
    assert.equal(exportSentinelSnap.httpHits.length, 0);
    assert.equal(exportSentinelSnap.wsHits.length, 0);

    const frame0Png = path.join(workRoot, "export-sec-frame0.png");
    decodeVideoFrameToPng(exportSecMp4, 0, frame0Png);
    const bits = readTelemetryBitsFromPng(frame0Png, 24);
    assert.deepEqual(bits.slice(0, 4), [1, 0, 1, 0]);

    const decoded = {
      isSecureContext: bits[4] === 1,
      hasExportWorkerSelfMeta: bits[5] === 1,
      authorWildcardStripped: bits[6] === 1,
      singleAuthoritativeCspMeta: bits[7] === 1,
      classicWorkerRanAndFetchedLocalJson: bits[8] === 1,
      moduleWorkerRanAndImportedHelper: bits[9] === 1,
      classicWorkerFetchBlockedByCsp: bits[10] === 1,
      classicWorkerXhrBlockedByCsp: bits[11] === 1,
      classicWorkerWsBlockedByCsp: bits[12] === 1,
      classicWorkerImportScriptsBlockedByCsp: bits[13] === 1,
      classicWorkerNestedLocalBlockedByHttpCsp: bits[14] === 1,
      classicWorkerNestedBlobBlockedByHttpCsp: bits[15] === 1,
      classicWorkerNestedExternalBlocked: bits[16] === 1,
      moduleWorkerFetchBlockedByCsp: bits[17] === 1,
      moduleWorkerWsBlockedByCsp: bits[18] === 1,
      moduleWorkerNestedLocalBlockedByHttpCsp: bits[19] === 1,
      moduleWorkerNestedBlobBlockedByHttpCsp: bits[20] === 1,
      sharedAndServiceWorkerLockdownShimBlocked: bits[21] === 1,
      entryBlobAndExternalWorkerBlocked: bits[22] === 1,
      zeroExecutionCanary: bits[23] === 1,
    };

    for (const [k, v] of Object.entries(decoded)) {
      assert.equal(v, true, `Export Phase 10B bit "${k}" expected true, got ${v}`);
    }

    report.exportSecurityVerification = {
      passed: true,
      exportStatus: secOutcome.execution.result.status,
      sentinelHitsDuringExport: exportSentinelSnap,
      decodedTelemetry: decoded,
    };

    // =========================================================================
    // PART 3: RENDER COORDINATOR PREFLIGHT WORKER BLOCKER ENFORCEMENT (NEVER SPAWN)
    // =========================================================================
    const blockedCases = [
      ["shared-worker", `new SharedWorker("./assets/classic-helper.js");`, "UNSUPPORTED_SHARED_WORKER"],
      ["service-worker", `navigator.serviceWorker.register("./assets/sw.js");`, "UNSUPPORTED_SERVICE_WORKER"],
      ["blob-worker", `new Worker("blob:https://local/abc");`, "UNSUPPORTED_BLOB_WORKER"],
      ["dynamic-worker", `const dyn = "./assets/classic-helper.js"; new Worker(dyn);`, "UNRESOLVED_DYNAMIC_WORKER"],
    ];
    for (const [label, snippet, expectedCode] of blockedCases) {
      const badDir = path.join(workRoot, `blocked-${label}`);
      fs.mkdirSync(path.join(badDir, "assets"), { recursive: true });
      fs.writeFileSync(path.join(badDir, "assets", "classic-helper.js"), "self.postMessage(1);", "utf8");
      fs.writeFileSync(path.join(badDir, "assets", "sw.js"), "// sw", "utf8");
      fs.writeFileSync(
        path.join(badDir, "index.html"),
        `<!doctype html><html><body><script>window.__timelines={main:{}}; ${snippet}</script></body></html>`,
        "utf8"
      );
      await assert.rejects(
        () =>
          coordinator.render({
            jobId: `reject-${label}`,
            stageDir: badDir,
            entryFile: "index.html",
            outputPath: path.join(workRoot, `reject-${label}.mp4`),
          }),
        (err) =>
          err &&
          err.name === "RenderPreflightError" &&
          err.preflight &&
          err.preflight.blockers.some((b) => b.code === expectedCode)
      );
    }
  } catch (err) {
    console.error("[E2E04][FATAL]", err);
    throw err;
  } finally {
    await sentinel.close();
    await ipcCtrl.dispose();
    await coordinator.shutdown();
    await previewManager.disposeActiveSession();
    previewHostWin.destroy();
    studioWin.destroy();
  }

  fs.writeFileSync(path.join(workRoot, "e2e04_worker_isolation_report.json"), JSON.stringify(report, null, 2));
  console.log("=== E2E-04 PHASE 10B CONTROLLED WORKER & ISOLATION PASSED ===");
  console.log(JSON.stringify(report, null, 2));
  return 0;
}
