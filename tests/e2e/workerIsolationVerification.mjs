import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import { decodeVideoFrameToPng, extractRawRgbBuffer } from "../../dist/main/verification/visualParity.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const workRoot = path.join(repoRoot, "tmp", "worker-isolation-e2e");

function writeWorkerCanaryAssets(stageDir, channelName) {
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
    path.join(stageDir, "assets", "gsap.min.js")
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "local-worker.js"),
    `try { new BroadcastChannel(${JSON.stringify(channelName)}).postMessage({ kind: "dedicated_local" }); } catch {}
try { self.postMessage("CANARY_DEDICATED_LOCAL"); } catch {}
`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "shared-worker.js"),
    `try { new BroadcastChannel(${JSON.stringify(channelName)}).postMessage({ kind: "shared_local" }); } catch {}
onconnect = function(e) {
  try { new BroadcastChannel(${JSON.stringify(channelName)}).postMessage({ kind: "shared_connect" }); } catch {}
  try { e.ports[0].postMessage("CANARY_SHARED_LOCAL"); } catch {}
};
`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "assets", "sw.js"),
    `try { new BroadcastChannel(${JSON.stringify(channelName)}).postMessage({ kind: "sw_eval" }); } catch {}
self.addEventListener("install", function() {
  try { new BroadcastChannel(${JSON.stringify(channelName)}).postMessage({ kind: "sw_install" }); } catch {}
});
`,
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
    const r = rgb[idx];
    const g = rgb[idx + 1];
    const b = rgb[idx + 2];
    const luma = (r + g + b) / 3;
    assert.ok(luma < 40 || luma > 215, `Ambiguous telemetry tile ${i} RGB=(${r},${g},${b}) luma=${luma}`);
    bits.push(luma > 128 ? 1 : 0);
  }
  return bits;
}

export async function runElectronVerification({ BrowserWindow, RenderCoordinator, PINNED_RUNTIME }) {
  fs.rmSync(workRoot, { recursive: true, force: true });
  fs.mkdirSync(workRoot, { recursive: true });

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

  previewManager.attachHostWindow(studioWin);
  const ipcCtrl = registerStudioIpcHandlers(studioWin, studioOrigin, previewManager, coordinator);
  await studioWin.loadFile(studioHtmlPath);

  const report = {
    pinnedRuntime: PINNED_RUNTIME,
    previewE2E04: null,
    exportRuntimeVerification: null,
  };

  try {
    // =========================================================================
    // PART 1: PREVIEW E2E-04 (mf-asset:// + CSP header worker-src 'none')
    // =========================================================================
    const previewStage = path.join(workRoot, "preview-stage");
    writeWorkerCanaryAssets(previewStage, "mf_preview_worker_canary");
    fs.writeFileSync(
      path.join(previewStage, "index.html"),
      `<!doctype html>
      <html>
      <head>
        <meta charset="UTF-8" />
        <meta http-equiv="Content-Security-Policy" content="default-src *; script-src * 'unsafe-inline'; worker-src * blob: data:;" />
        <script src="./assets/gsap.min.js"></script>
      </head>
      <body style="margin:0;width:640px;height:360px;background:#0f172a;overflow:hidden;">
        <div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="640" data-height="360" data-fps="30">
          <div id="box" style="width:50px;height:50px;background:#38bdf8;"></div>
        </div>
        <script>
          window.__timelines = {
            main: gsap.timeline({ paused: true }).to("#box", { x: 200, duration: 1, ease: "none" }, 0)
          };
        </script>
      </body>
      </html>`,
      "utf8"
    );

    const openRes = await previewManager.openVerifiedDirectory(previewStage, {
      title: "E2E-04 Preview Worker Isolation",
    });
    assert.equal(openRes.ok, true, "Preview directory must pass preflight and open");
    const active = previewManager.getActiveSession();
    assert.ok(active);

    // Observe the live HTTP response header delivered to Chromium for entry HTML via Electron session
    // Reload once after attaching an extra non-blocking header observer to record exact browser-received CSP header
    const observedEntryCspHeaders = [];
    active.previewSession.webRequest.onCompleted((details) => {
      if (details.url === active.entryUrl && details.responseHeaders) {
        const key = Object.keys(details.responseHeaders).find(
          (k) => k.toLowerCase() === "content-security-policy"
        );
        if (key) {
          observedEntryCspHeaders.push(...details.responseHeaders[key]);
        }
      }
    });
    await active.view.webContents.loadURL(active.entryUrl);

    const previewProbe = await active.view.webContents.executeJavaScript(`(async () => {
      const cspViolations = [];
      const canaries = [];
      const workerMessages = [];

      document.addEventListener("securitypolicyviolation", (e) => {
        cspViolations.push({
          violatedDirective: e.violatedDirective,
          effectiveDirective: e.effectiveDirective,
          blockedURI: e.blockedURI,
          originalPolicy: e.originalPolicy,
        });
      });

      try {
        const bc = new BroadcastChannel("mf_preview_worker_canary");
        bc.onmessage = (ev) => canaries.push({ via: "BroadcastChannel", data: ev.data });
      } catch (err) {
        canaries.push({ via: "BroadcastChannelInitErr", err: String(err) });
      }

      const env = {
        origin: window.origin,
        isSecureContext: window.isSecureContext,
        authorCspMetaCount: document.querySelectorAll('meta[http-equiv="Content-Security-Policy"]').length,
        hasWorker: typeof Worker === "function",
        hasSharedWorker: typeof SharedWorker === "function",
        hasServiceWorkerContainer: typeof navigator.serviceWorker !== "undefined",
        hasServiceWorkerRegister: Boolean(navigator.serviceWorker && typeof navigator.serviceWorker.register === "function"),
      };

      // Confirm worker script assets actually exist (200 OK) so blocks are NOT due to 404
      const assetReadability = {};
      for (const rel of ["./assets/local-worker.js", "./assets/shared-worker.js", "./assets/sw.js"]) {
        try {
          const r = await fetch(rel);
          assetReadability[rel] = { ok: r.ok, status: r.status };
        } catch (e) {
          assetReadability[rel] = { ok: false, err: String(e) };
        }
      }

      const runWorkerAttempt = (label, fn) => {
        const res = { label, syncThrew: false, errorName: null, errorMessage: null, asyncError: false };
        try {
          const inst = fn();
          if (inst && "onerror" in inst) {
            inst.onerror = () => { res.asyncError = true; };
          }
          if (inst && typeof inst.onmessage !== "undefined") {
            inst.onmessage = (ev) => workerMessages.push({ label, data: ev.data });
          }
          if (inst && inst.port) {
            inst.port.onmessage = (ev) => workerMessages.push({ label, data: ev.data });
            try { inst.port.start(); } catch {}
          }
        } catch (err) {
          res.syncThrew = true;
          res.errorName = err && err.name ? err.name : "Error";
          res.errorMessage = err && err.message ? err.message : String(err);
        }
        return res;
      };

      const blobJs = 'try { new BroadcastChannel("mf_preview_worker_canary").postMessage({ kind: "blob_worker" }); } catch {} try { self.postMessage("CANARY_BLOB"); } catch {}';
      const blobUrl = URL.createObjectURL(new Blob([blobJs], { type: "application/javascript" }));

      const attempts = [];
      attempts.push(runWorkerAttempt("dedicated_local_mf_asset", () => new Worker("./assets/local-worker.js")));
      attempts.push(runWorkerAttempt("dedicated_blob", () => new Worker(blobUrl)));
      attempts.push(runWorkerAttempt("dedicated_external_https", () => new Worker("https://example.com/evil-worker.js")));
      attempts.push(runWorkerAttempt("shared_local_mf_asset", () => new SharedWorker("./assets/shared-worker.js")));
      attempts.push(runWorkerAttempt("shared_blob", () => new SharedWorker(blobUrl)));

      let serviceWorker = {
        attempted: false,
        apiAvailable: env.hasServiceWorkerRegister,
        rejected: false,
        errorName: null,
        errorMessage: null,
        registrationCount: null,
      };
      if (env.hasServiceWorkerRegister) {
        serviceWorker.attempted = true;
        try {
          await navigator.serviceWorker.register("./assets/sw.js");
          serviceWorker.rejected = false;
        } catch (err) {
          serviceWorker.rejected = true;
          serviceWorker.errorName = err && err.name ? err.name : "Error";
          serviceWorker.errorMessage = err && err.message ? err.message : String(err);
        }
        try {
          const regs = await navigator.serviceWorker.getRegistrations();
          serviceWorker.registrationCount = regs.length;
        } catch {
          serviceWorker.registrationCount = 0;
        }
      }

      await new Promise((r) => setTimeout(r, 400));
      URL.revokeObjectURL(blobUrl);

      return { env, assetReadability, attempts, serviceWorker, cspViolations, canaries, workerMessages };
    })()`);

    // Assert Preview CSP header delivered to Chromium explicitly includes worker-src 'none'
    assert.ok(observedEntryCspHeaders.length >= 1, "Must observe Content-Security-Policy header on Preview entry load");
    for (const hdr of observedEntryCspHeaders) {
      assert.ok(hdr.includes("worker-src 'none'"), `Preview CSP header missing worker-src 'none': ${hdr}`);
    }
    assert.equal(previewProbe.env.authorCspMetaCount, 0, "Conflicting author CSP meta must be stripped");
    assert.equal(previewProbe.env.isSecureContext, true);
    assert.equal(previewProbe.env.hasWorker, true);
    assert.equal(previewProbe.env.hasSharedWorker, true);

    assert.equal(previewProbe.assetReadability["./assets/local-worker.js"].status, 200);
    assert.equal(previewProbe.assetReadability["./assets/shared-worker.js"].status, 200);
    assert.equal(previewProbe.assetReadability["./assets/sw.js"].status, 200);

    for (const att of previewProbe.attempts) {
      assert.ok(att.syncThrew || att.asyncError, `Worker attempt ${att.label} must fail/throw`);
    }
    assert.equal(previewProbe.canaries.length, 0, `Worker execution canary triggered in Preview: ${JSON.stringify(previewProbe.canaries)}`);
    assert.equal(previewProbe.workerMessages.length, 0, "No worker postMessage may succeed");

    // Verify CSP worker-src violations fired specifically for local & blob dedicated/shared workers (4 events);
    // cross-origin new Worker("https://...") throws synchronous DOM SecurityError per HTML Same-Origin check before CSP fetch.
    const workerSrcViolations = previewProbe.cspViolations.filter(
      (v) => v.effectiveDirective === "worker-src" || String(v.violatedDirective).startsWith("worker-src")
    );
    assert.ok(
      workerSrcViolations.length >= 4,
      `Expected >= 4 worker-src CSP violations in Preview, got ${workerSrcViolations.length}: ${JSON.stringify(previewProbe.cspViolations)}`
    );
    const localBlockedCount = workerSrcViolations.filter((v) => String(v.blockedURI).includes("mf-asset")).length;
    const blobBlockedCount = workerSrcViolations.filter((v) => String(v.blockedURI).includes("blob")).length;
    assert.equal(localBlockedCount, 2, "Expected 2 worker-src violations for local mf-asset Dedicated+SharedWorker");
    assert.equal(blobBlockedCount, 2, "Expected 2 worker-src violations for blob Dedicated+SharedWorker");
    for (const v of workerSrcViolations) {
      assert.ok(v.originalPolicy.includes("worker-src 'none'"));
    }
    const extAttempt = previewProbe.attempts.find((a) => a.label === "dedicated_external_https");
    assert.ok(extAttempt && (extAttempt.syncThrew || extAttempt.asyncError));

    if (previewProbe.serviceWorker.attempted) {
      assert.equal(previewProbe.serviceWorker.rejected, true, "ServiceWorker registration must be rejected");
      assert.equal(previewProbe.serviceWorker.registrationCount, 0);
    }

    // Confirm offline GSAP seek still succeeds in Preview with worker-src 'none'
    const previewSeek = await previewManager.seekPreview(active.sessionId, 0.5);
    assert.equal(previewSeek.seekSupported, true);
    assert.equal(previewSeek.currentTimeSec, 0.5);

    report.previewE2E04 = {
      passed: true,
      observedEntryCspHeaders,
      ...previewProbe,
      workerSrcViolationCount: workerSrcViolations.length,
      previewSeek,
      // Confirm Studio window CSP was untouched
      studioWindowOrigin: studioWin.webContents.getURL(),
    };

    // =========================================================================
    // PART 2: EXPORT RUNTIME VERIFICATION (RenderCoordinator -> RenderWorkerHost -> chrome-headless-shell)
    // =========================================================================
    const exportStage = path.join(workRoot, "export-stage");
    writeWorkerCanaryAssets(exportStage, "mf_export_worker_canary");
    fs.writeFileSync(
      path.join(exportStage, "index.html"),
      `<!doctype html>
      <html>
      <head>
        <meta charset="UTF-8" />
        <meta http-equiv="Content-Security-Policy" content="default-src *; script-src * 'unsafe-inline'; worker-src * blob: data:;" />
        <script src="./assets/gsap.min.js"></script>
      </head>
      <body style="margin:0;width:640px;height:360px;background:#090d18;overflow:hidden;">
        <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30">
          <canvas id="telemetry" width="640" height="360" style="position:absolute;left:0;top:0;width:640px;height:360px;"></canvas>
          <div id="box" style="position:absolute;left:20px;top:240px;width:60px;height:60px;background:#22d3ee;"></div>
        </div>
        <script>
          const probePromise = (async () => {
            const cspViolations = [];
            const canaries = [];
            const workerMessages = [];

            document.addEventListener("securitypolicyviolation", (e) => {
              cspViolations.push({
                violatedDirective: e.violatedDirective,
                effectiveDirective: e.effectiveDirective,
                blockedURI: e.blockedURI,
                originalPolicy: e.originalPolicy,
              });
            });

            try {
              const bc = new BroadcastChannel("mf_export_worker_canary");
              bc.onmessage = (ev) => canaries.push({ via: "BroadcastChannel", data: ev.data });
            } catch {}

            const metaTags = Array.from(document.querySelectorAll('meta[http-equiv="Content-Security-Policy"]'))
              .map((el) => el.getAttribute("content") || "");
            const hasInjectedExportCsp = metaTags.some((c) => c.includes("worker-src 'none'"));
            const authorWildcardStripped = !metaTags.some((c) => c.includes("worker-src *"));

            const fetchOk = {};
            for (const rel of ["./assets/local-worker.js", "./assets/shared-worker.js", "./assets/sw.js"]) {
              try {
                const r = await fetch(rel);
                fetchOk[rel] = Boolean(r.ok && r.status === 200);
              } catch {
                fetchOk[rel] = false;
              }
            }

            const tryConstruct = (label, fn) => {
              const out = { threw: false, asyncErr: false };
              try {
                const w = fn();
                if (w && "onerror" in w) w.onerror = () => { out.asyncErr = true; };
                if (w && typeof w.onmessage !== "undefined") w.onmessage = (ev) => workerMessages.push({ label, data: ev.data });
                if (w && w.port) {
                  w.port.onmessage = (ev) => workerMessages.push({ label, data: ev.data });
                  try { w.port.start(); } catch {}
                }
              } catch {
                out.threw = true;
              }
              return out;
            };

            const blobJs = 'try { new BroadcastChannel("mf_export_worker_canary").postMessage({ kind: "blob_worker" }); } catch {} try { self.postMessage("CANARY_BLOB"); } catch {}';
            const blobUrl = URL.createObjectURL(new Blob([blobJs], { type: "application/javascript" }));

            const dedLocal = tryConstruct("dedicated_local", () => new Worker("./assets/local-worker.js"));
            const dedBlob = tryConstruct("dedicated_blob", () => new Worker(blobUrl));
            const dynExtUrl = ["https:", "", "example.com", "evil-worker.js"].join("/");
            const dedExt = tryConstruct("dedicated_ext", () => new Worker(dynExtUrl));
            const shLocal = tryConstruct("shared_local", () => new SharedWorker("./assets/shared-worker.js"));
            const shBlob = tryConstruct("shared_blob", () => new SharedWorker(blobUrl));

            let swAttempted = false;
            let swRejected = false;
            let swErrName = "";
            let swErrMsg = "";
            let swRegCount = 0;
            if (navigator.serviceWorker && typeof navigator.serviceWorker.register === "function") {
              swAttempted = true;
              try {
                await navigator.serviceWorker.register("./assets/sw.js");
              } catch (err) {
                swRejected = true;
                swErrName = String((err && err.name) || "Error");
                swErrMsg = String((err && err.message) || err);
              }
              try {
                const regs = await navigator.serviceWorker.getRegistrations();
                swRegCount = regs.length;
              } catch {
                swRegCount = 0;
              }
            }

            await new Promise((r) => setTimeout(r, 350));
            URL.revokeObjectURL(blobUrl);

            const workerSrcViolations = cspViolations.filter(
              (v) => v.effectiveDirective === "worker-src" || String(v.violatedDirective).startsWith("worker-src")
            );
            const hasCspFor = (needle) =>
              workerSrcViolations.some((v) => String(v.blockedURI || "").includes(needle));
            const localViolCount = workerSrcViolations.filter((v) => String(v.blockedURI || "").includes("localhost") || String(v.blockedURI || "").includes("worker.js")).length;
            const blobViolCount = workerSrcViolations.filter((v) => String(v.blockedURI || "").includes("blob")).length;

            const bits = [
              1, 0, 1, 0, // [0..3] deterministic sync preamble
              window.isSecureContext ? 1 : 0, // [4] http://localhost secure context
              hasInjectedExportCsp ? 1 : 0, // [5] live DOM received EXPORT_RUNTIME_CSP_META worker-src 'none'
              authorWildcardStripped ? 1 : 0, // [6] conflicting author worker-src * stripped
              typeof Worker === "function" ? 1 : 0, // [7]
              typeof SharedWorker === "function" ? 1 : 0, // [8]
              swAttempted ? 1 : 0, // [9] ServiceWorker API available & attempted on localhost
              fetchOk["./assets/local-worker.js"] ? 1 : 0, // [10]
              fetchOk["./assets/shared-worker.js"] ? 1 : 0, // [11]
              fetchOk["./assets/sw.js"] ? 1 : 0, // [12]
              (dedLocal.threw || dedLocal.asyncErr) && (hasCspFor("local-worker.js") || localViolCount >= 2) ? 1 : 0, // [13]
              (dedBlob.threw || dedBlob.asyncErr) && blobViolCount >= 2 ? 1 : 0, // [14]
              (dedExt.threw || dedExt.asyncErr) ? 1 : 0, // [15] external worker blocked (Same-Origin SecurityError / CSP)
              (shLocal.threw || shLocal.asyncErr) && (hasCspFor("shared-worker.js") || localViolCount >= 2) ? 1 : 0, // [16]
              (shBlob.threw || shBlob.asyncErr) && blobViolCount >= 2 ? 1 : 0, // [17]
              swRejected && swRegCount === 0 ? 1 : 0, // [18] ServiceWorker registration rejected & 0 registrations
              hasCspFor("sw.js") || localViolCount >= 3 || /content security policy|csp|securityerror/i.test(swErrName + " " + swErrMsg) ? 1 : 0, // [19] SW blocked with CSP/SecurityError
              canaries.length === 0 && workerMessages.length === 0 ? 1 : 0, // [20] zero execution canary
              workerSrcViolations.length >= 4 ? 1 : 0, // [21] >=4 worker-src CSP violation events recorded
              metaTags.length === 1 ? 1 : 0, // [22] single authoritative CSP meta tag
              typeof gsap === "object" ? 1 : 0, // [23] GSAP loaded cleanly under CSP
            ];

            const canvas = document.getElementById("telemetry");
            const ctx = canvas.getContext("2d");
            ctx.fillStyle = "#090d18";
            ctx.fillRect(0, 0, 640, 360);
            const tileW = 24, tileH = 24, cols = 24, startX = 16, startY = 16;
            bits.forEach((bit, idx) => {
              const col = idx % cols;
              const row = Math.floor(idx / cols);
              ctx.fillStyle = bit ? "#ffffff" : "#000000";
              ctx.fillRect(startX + col * tileW, startY + row * tileH, tileW, tileH);
            });
            return bits;
          })();

          const tl = gsap.timeline({ paused: true }).to("#box", { x: 400, duration: 0.5, ease: "none" }, 0);
          window.__hf = window.__hf || {};
          window.__hf.buildReady = window.__hf.buildReady || {};
          window.__hf.buildReady.workerProbe = probePromise;
          window.renderFrame = async (tSec) => {
            await probePromise;
            tl.seek(tSec);
          };
          window.__timelines = {
            main: {
              duration: () => 0.5,
              seek: (t) => window.renderFrame(t),
            }
          };
        </script>
      </body>
      </html>`,
      "utf8"
    );

    const exportMp4Path = path.join(workRoot, "export-worker-isolation.mp4");
    const renderOutcome = await coordinator.render({
      jobId: "e2e04-export-worker-isolation",
      stageDir: exportStage,
      entryFile: "index.html",
      outputPath: exportMp4Path,
      format: "mp4",
      quality: "draft",
      fps: { num: 30, den: 1 },
      sourceMode: "working_copy",
      strictness: "strict",
      stagedAssetRelPaths: [
        "index.html",
        "assets/gsap.min.js",
        "assets/local-worker.js",
        "assets/shared-worker.js",
        "assets/sw.js",
      ],
    });

    assert.equal(renderOutcome.preflight.ok, true, "Export fixture preflight must pass");
    if (renderOutcome.execution.result.status !== "complete") {
      console.error("EXPORT FAILURE DETAILS:", JSON.stringify({
        result: renderOutcome.execution.result,
        stderrTail: renderOutcome.execution.stderrTail,
      }, null, 2));
    }
    assert.equal(renderOutcome.execution.result.status, "complete", "Offline MP4 export must still complete");
    assert.equal(fs.existsSync(exportMp4Path), true);
    assert.ok(fs.statSync(exportMp4Path).size > 0);

    const frame0Png = path.join(workRoot, "export-frame0.png");
    decodeVideoFrameToPng(exportMp4Path, 0, frame0Png);
    const bits = readTelemetryBitsFromPng(frame0Png, 24);

    assert.deepEqual(bits.slice(0, 4), [1, 0, 1, 0], "Sync preamble mismatch in Export rendered frame");
    const decoded = {
      isSecureContext: bits[4] === 1,
      hasInjectedExportCspWorkerSrcNone: bits[5] === 1,
      authorWildcardStripped: bits[6] === 1,
      hasWorkerApi: bits[7] === 1,
      hasSharedWorkerApi: bits[8] === 1,
      serviceWorkerAttempted: bits[9] === 1,
      localWorkerAsset200: bits[10] === 1,
      sharedWorkerAsset200: bits[11] === 1,
      swAsset200: bits[12] === 1,
      dedicatedLocalBlockedWithCsp: bits[13] === 1,
      dedicatedBlobBlockedWithCsp: bits[14] === 1,
      dedicatedExternalBlockedWithCsp: bits[15] === 1,
      sharedLocalBlockedWithCsp: bits[16] === 1,
      sharedBlobBlockedWithCsp: bits[17] === 1,
      serviceWorkerRejectedZeroRegs: bits[18] === 1,
      serviceWorkerBlockedByCspOrSecurityError: bits[19] === 1,
      zeroExecutionCanary: bits[20] === 1,
      atLeastFourWorkerSrcViolations: bits[21] === 1,
      singleAuthoritativeCspMeta: bits[22] === 1,
      gsapHealthyUnderCsp: bits[23] === 1,
    };

    for (const [k, v] of Object.entries(decoded)) {
      assert.equal(v, true, `Export runtime Worker Isolation bit "${k}" expected true, got ${v}`);
    }

    report.exportRuntimeVerification = {
      passed: true,
      exportStatus: renderOutcome.execution.result.status,
      framesRendered: renderOutcome.execution.result.framesRendered,
      exportBytes: fs.statSync(exportMp4Path).size,
      decodedTelemetry: decoded,
    };
  } finally {
    await ipcCtrl.dispose();
    await coordinator.shutdown();
    await previewManager.disposeActiveSession();
    studioWin.destroy();
  }

  fs.writeFileSync(path.join(workRoot, "e2e04_worker_isolation_report.json"), JSON.stringify(report, null, 2));
  console.log("=== E2E-04 WORKER ISOLATION PREVIEW & EXPORT PASSED ===");
  console.log(JSON.stringify(report, null, 2));
  return 0;
}
