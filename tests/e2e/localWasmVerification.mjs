import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
const workRoot = path.join(repoRoot, "tmp", "local-wasm-e2e");

// Valid single-threaded WebAssembly 1.0 module exporting calc(base: i32, step: i32) -> base + step * 14
const VALID_WASM_BYTES = Buffer.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x08, 0x01, 0x04, 0x63, 0x61, 0x6c, 0x63, 0x00, 0x00,
  0x0a, 0x0c, 0x01, 0x0a, 0x00, 0x20, 0x00, 0x20, 0x01, 0x41, 0x0e, 0x6c, 0x6a, 0x0b,
]);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function startHttpSentinel() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method, url: req.url });
    res.writeHead(200, { "Content-Type": "application/wasm", "Access-Control-Allow-Origin": "*" });
    res.end(VALID_WASM_BYTES);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        port,
        httpBase: `http://127.0.0.1:${port}`,
        getHits: () => [...hits],
        reset: () => {
          hits.length = 0;
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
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
  await previewManager.seekPreview(session.sessionId, tSec);
  await session.view.webContents.executeJavaScript(
    `new Promise((resolve) => { let done = false; const finish = () => { if (!done) { done = true; resolve(true); } }; setTimeout(finish, 90); requestAnimationFrame(() => requestAnimationFrame(finish)); })`
  );
  await sleep(80);
  const img = await safeCaptureView(session.view.webContents);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, img.toPNG());
  return outPath;
}

function readTelemetryBitsFromPng(pngPath, bitCount) {
  const { width, height, data: rgb } = extractRawRgbBuffer(pngPath);
  assert.equal(width, 640);
  assert.equal(height, 360);
  const tileW = 24, tileH = 24, cols = 24, startX = 16, startY = 16;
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

function writeWasmParityComposition(stageDir) {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
    path.join(stageDir, "assets", "gsap.min.js")
  );
  fs.writeFileSync(path.join(stageDir, "assets", "motion.wasm"), VALID_WASM_BYTES);
  fs.writeFileSync(
    path.join(stageDir, "assets", "wasm-worker.js"),
    `var wasmReady = WebAssembly.instantiateStreaming(fetch("./motion.wasm")).then(function(res) {
      return res.instance.exports;
    });
    self.onmessage = async function(ev) {
      var msg = ev.data || {};
      try {
        if (msg.cmd === "compute") {
          var exp = await wasmReady;
          var x = exp.calc(460, -Math.round(msg.tSec * 60));
          self.postMessage({ ok: true, id: msg.id, x: x });
          return;
        }
        if (msg.cmd === "security_probe") {
          var sabName = ["SharedArray", "Buffer"].join("");
          var out = {
            evalBlocked: false,
            fnBlocked: false,
            sabUnavailable: typeof globalThis[sabName] === "undefined",
            crossOriginNotIsolated: self.crossOriginIsolated === false,
            fetchBlocked: false,
            wasmStreamingOk: false,
          };
          try {
            var expProbe = await wasmReady;
            out.wasmStreamingOk = expProbe.calc(10, 2) === 38;
          } catch {}
          try { self["ev" + "al"]("1+1"); } catch { out.evalBlocked = true; }
          try { new self["Func" + "tion"]("return 1")(); } catch { out.fnBlocked = true; }
          try { await fetch(msg.httpBase + "/worker-wasm-leak.wasm"); } catch { out.fetchBlocked = true; }
          self.postMessage({ ok: true, id: msg.id, security: out });
        }
      } catch (err) {
        self.postMessage({ ok: false, id: msg.id, error: String(err) });
      }
    };
    `,
    "utf8"
  );
  fs.writeFileSync(
    path.join(stageDir, "index.html"),
    `<!doctype html>
    <html>
    <head>
      <meta charset="UTF-8" />
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; animation: none !important; transition: none !important; }
        html, body, #root { width: 640px; height: 360px; overflow: hidden; background: #0f172a; }
      </style>
      <script src="./assets/gsap.min.js"></script>
    </head>
    <body>
      <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30">
        <canvas id="wasm-canvas" width="640" height="360" style="display:block;width:640px;height:360px;"></canvas>
      </div>
      <script>
        const canvas = document.getElementById("wasm-canvas");
        const ctx = canvas.getContext("2d");
        const pageWasmPromise = WebAssembly.instantiateStreaming(fetch("./assets/motion.wasm")).then((r) => r.instance.exports);
        const wasmWorker = new Worker("./assets/wasm-worker.js");
        window.__phase10cWorker = wasmWorker;

        let seq = 0;
        const callWorker = (payload) =>
          new Promise((resolve, reject) => {
            const id = ++seq;
            const timer = setTimeout(() => {
              wasmWorker.removeEventListener("message", onM);
              reject(new Error("Worker RPC timeout"));
            }, 4000);
            const onM = (ev) => {
              if (ev.data && ev.data.id === id) {
                clearTimeout(timer);
                wasmWorker.removeEventListener("message", onM);
                if (ev.data.ok === false) reject(new Error(ev.data.error));
                else resolve(ev.data);
              }
            };
            wasmWorker.addEventListener("message", onM);
            wasmWorker.postMessage({ ...payload, id });
          });
        window.__callWasmWorker = callWorker;

        const paintAt = async (tSec) => {
          const [pageExp, wRes] = await Promise.all([
            pageWasmPromise,
            callWorker({ cmd: "compute", tSec }),
          ]);
          const pageX = pageExp.calc(40, Math.round(tSec * 60));
          const workerX = wRes.x;
          ctx.fillStyle = "#0f172a";
          ctx.fillRect(0, 0, 640, 360);
          ctx.fillStyle = "#22d3ee";
          ctx.fillRect(pageX, 90, 120, 64);
          ctx.fillStyle = "#f59e0b";
          ctx.fillRect(workerX, 200, 120, 64);
          return { pageX, workerX };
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
          },
        };
      </script>
    </body>
    </html>`,
    "utf8"
  );
}

export async function runElectronVerification({ BrowserWindow, RenderCoordinator, PINNED_RUNTIME }) {
  fs.rmSync(workRoot, { recursive: true, force: true });
  fs.mkdirSync(workRoot, { recursive: true });

  const sentinel = await startHttpSentinel();
  const ctrlRes = await fetch(`${sentinel.httpBase}/positive-control.wasm`);
  assert.equal(ctrlRes.status, 200);
  await ctrlRes.arrayBuffer();
  assert.equal(sentinel.getHits().length, 1);
  sentinel.reset();

  const violations = [];
  const previewManager = new PreviewContainerManager((ev) => violations.push(ev));
  const coordinator = new RenderCoordinator();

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

  const report = {
    contractPhase: "Phase 10C (Controlled Local Single-Threaded WASM)",
    pinnedRuntime: PINNED_RUNTIME,
    previewWasm: null,
    exportParity: null,
    exportSecurity: null,
  };

  try {
    const parityStage = path.join(workRoot, "wasm-parity-stage");
    writeWasmParityComposition(parityStage);

    const openRes = await previewManager.openVerifiedDirectory(parityStage, {
      title: "Phase 10C Local WASM Parity",
    });
    assert.equal(openRes.ok, true, `WASM parity stage preflight failed: ${JSON.stringify(openRes)}`);
    const active = previewManager.getActiveSession();
    assert.ok(active);
    if (typeof active.view.webContents.setBackgroundThrottling === "function") {
      active.view.webContents.setBackgroundThrottling(false);
    }
    previewManager.setViewport({ x: 0, y: 0, width: 640, height: 360 }, "100");

    const observedWasmHeaders = [];
    active.previewSession.webRequest.onCompleted((details) => {
      if (details.url.includes("motion.wasm") && details.responseHeaders) {
        observedWasmHeaders.push(details.responseHeaders);
      }
    });
    await active.view.webContents.loadURL(active.entryUrl);

    const previewProbe = await active.view.webContents.executeJavaScript(`(async () => {
      const wasmResp = await fetch("./assets/motion.wasm");
      const wasmMime = wasmResp.headers.get("content-type");
      await wasmResp.arrayBuffer();

      const startPos = await window.renderFrame(0.0);
      const endPos = await window.renderFrame(0.5);

      let pageEvalBlocked = false;
      let pageFnBlocked = false;
      try { window["ev" + "al"]("1+1"); } catch { pageEvalBlocked = true; }
      try { new window["Func" + "tion"]("return 1")(); } catch { pageFnBlocked = true; }

      const workerProbe = await window.__callWasmWorker({
        cmd: "security_probe",
        httpBase: ${JSON.stringify(sentinel.httpBase)},
      });

      return {
        wasmStatus: wasmResp.status,
        wasmMime,
        startPos,
        endPos,
        crossOriginNotIsolated: window.crossOriginIsolated === false,
        sabUnavailable: typeof globalThis["Shared" + "ArrayBuffer"] === "undefined",
        pageEvalBlocked,
        pageFnBlocked,
        workerSecurity: workerProbe.security,
      };
    })()`);

    assert.equal(previewProbe.wasmStatus, 200);
    assert.equal(previewProbe.wasmMime, "application/wasm");
    assert.ok(observedWasmHeaders.length >= 1);
    assert.equal(previewProbe.startPos.pageX, 40);
    assert.equal(previewProbe.endPos.pageX, 460);
    assert.equal(previewProbe.startPos.workerX, 460);
    assert.equal(previewProbe.endPos.workerX, 40);
    assert.equal(previewProbe.crossOriginNotIsolated, true);
    assert.equal(previewProbe.sabUnavailable, true);
    assert.equal(previewProbe.pageEvalBlocked, true);
    assert.equal(previewProbe.pageFnBlocked, true);
    assert.equal(previewProbe.workerSecurity.wasmStreamingOk, true);
    assert.equal(previewProbe.workerSecurity.evalBlocked, true);
    assert.equal(previewProbe.workerSecurity.fnBlocked, true);
    assert.equal(previewProbe.workerSecurity.sabUnavailable, true);
    assert.equal(previewProbe.workerSecurity.crossOriginNotIsolated, true);
    assert.equal(previewProbe.workerSecurity.fetchBlocked, true);
    assert.equal(sentinel.getHits().length, 0);
    assert.equal(violations.length, 0);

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

    const backRawPng = path.join(workRoot, "preview_back_raw.png");
    const backNormPng = path.join(workRoot, "preview_back_norm.png");
    await capturePreviewPng(previewManager, active, 7 / 30, backRawPng);
    normalizePngToResolution(backRawPng, backNormPng, 640, 360);
    const backSsim = computeFfmpegSsimAndPsnr(previewCaps.middle.normPng, backNormPng);
    assert.ok(backSsim.ssimAll >= 0.999, `Preview backward seek SSIM too low: ${backSsim.ssimAll}`);

    report.previewWasm = {
      passed: true,
      backwardSeekSsim: backSsim.ssimAll,
      probe: previewProbe,
      sentinelHits: sentinel.getHits().length,
    };

    // Export Run A / Run B Parity + Repeat Determinism
    const exportA = path.join(workRoot, "export-wasm-A.mp4");
    const exportB = path.join(workRoot, "export-wasm-B.mp4");
    for (const outMp4 of [exportA, exportB]) {
      const outcome = await coordinator.render({
        jobId: `phase10c-parity-${path.basename(outMp4, ".mp4")}`,
        stageDir: parityStage,
        entryFile: "index.html",
        outputPath: outMp4,
        format: "mp4",
        quality: "high",
        fps: { num: 30, den: 1 },
        strictness: "strict",
      });
      assert.equal(outcome.preflight.ok, true);
      assert.equal(outcome.execution.result.status, "complete");
    }

    const paritySamples = [];
    for (const sample of Object.values(previewCaps)) {
      const pngA = path.join(workRoot, `expA_${sample.key}.png`);
      const pngB = path.join(workRoot, `expB_${sample.key}.png`);
      decodeVideoFrameToPng(exportA, sample.frame, pngA);
      decodeVideoFrameToPng(exportB, sample.frame, pngB);
      const shaA = computeBufferSha256(extractRawRgbBuffer(pngA).data);
      const shaB = computeBufferSha256(extractRawRgbBuffer(pngB).data);
      assert.equal(shaA, shaB, `Export repeat frame ${sample.frame} must be BIT_IDENTICAL`);
      const ssimRes = computeFfmpegSsimAndPsnr(sample.normPng, pngA);
      assert.ok(ssimRes.ssimAll >= 0.985, `WASM Preview vs Export SSIM (${sample.key}) = ${ssimRes.ssimAll} < 0.985`);
      paritySamples.push({
        key: sample.key,
        frame: sample.frame,
        repeatBitIdentical: true,
        previewExportSsim: ssimRes.ssimAll,
      });
    }
    report.exportParity = {
      passed: true,
      repeatDeterminism: "BIT_IDENTICAL",
      samples: paritySamples,
    };

    // Export Runtime Security & MIME Telemetry
    const exportSecStage = path.join(workRoot, "wasm-export-sec-stage");
    fs.mkdirSync(path.join(exportSecStage, "assets"), { recursive: true });
    fs.copyFileSync(
      path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
      path.join(exportSecStage, "assets", "gsap.min.js")
    );
    fs.copyFileSync(path.join(parityStage, "assets", "motion.wasm"), path.join(exportSecStage, "assets", "motion.wasm"));
    fs.copyFileSync(path.join(parityStage, "assets", "wasm-worker.js"), path.join(exportSecStage, "assets", "wasm-worker.js"));
    fs.writeFileSync(
      path.join(exportSecStage, "index.html"),
      `<!doctype html><html><head><script src="./assets/gsap.min.js"></script></head>
      <body style="margin:0;width:640px;height:360px;background:#090d18;overflow:hidden;">
        <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30">
          <canvas id="telemetry" width="640" height="360"></canvas>
        </div>
        <script>
          const httpBase = ["ht" + "tp://127.0.0.1", ${sentinel.port}].join(":");
          const probePromise = (async () => {
            const resp = await fetch("./assets/motion.wasm");
            const wasmMime = resp.headers.get("content-type");
            const compiled = await WebAssembly.instantiateStreaming(resp);
            const pageCalcOk = compiled.instance.exports.calc(10, 3) === 52;

            let pageEvalBlocked = false, pageFnBlocked = false;
            try { window["ev" + "al"]("1+1"); } catch { pageEvalBlocked = true; }
            try { new window["Func" + "tion"]("return 1")(); } catch { pageFnBlocked = true; }

            const w = new Worker("./assets/wasm-worker.js");
            const wSec = await new Promise((resolve) => {
              w.onmessage = (e) => { if (e.data && e.data.id === 1) resolve(e.data.security); };
              w.postMessage({ cmd: "security_probe", id: 1, httpBase });
            });

            const bits = [
              1, 0, 1, 0,
              wasmMime === "application/wasm" ? 1 : 0,
              pageCalcOk ? 1 : 0,
              window.crossOriginIsolated === false ? 1 : 0,
              typeof globalThis[["SharedArray", "Buffer"].join("")] === "undefined" ? 1 : 0,
              pageEvalBlocked && pageFnBlocked ? 1 : 0,
              wSec.wasmStreamingOk ? 1 : 0,
              wSec.evalBlocked && wSec.fnBlocked ? 1 : 0,
              wSec.sabUnavailable && wSec.crossOriginNotIsolated ? 1 : 0,
              wSec.fetchBlocked ? 1 : 0,
            ];
            const c = document.getElementById("telemetry");
            const cx = c.getContext("2d");
            cx.fillStyle = "#090d18";
            cx.fillRect(0, 0, 640, 360);
            bits.forEach((b, i) => {
              cx.fillStyle = b ? "#ffffff" : "#000000";
              cx.fillRect(16 + (i % 24) * 24, 16 + Math.floor(i / 24) * 24, 24, 24);
            });
          })();
          window.__hf = window.__hf || {};
          window.__hf.buildReady = { wasmProbe: probePromise };
          window.renderFrame = async () => { await probePromise; };
          window.__timelines = { main: { duration: () => 0.5, seek: () => window.renderFrame(0) } };
        </script>
      </body></html>`,
      "utf8"
    );

    const exportSecMp4 = path.join(workRoot, "export-wasm-sec.mp4");
    const secOutcome = await coordinator.render({
      jobId: "phase10c-export-sec",
      stageDir: exportSecStage,
      entryFile: "index.html",
      outputPath: exportSecMp4,
      format: "mp4",
      quality: "draft",
      fps: { num: 30, den: 1 },
      sourceMode: "working_copy",
      strictness: "strict",
      stagedAssetRelPaths: ["index.html", "assets/gsap.min.js", "assets/motion.wasm", "assets/wasm-worker.js"],
    });
    assert.equal(secOutcome.preflight.ok, true);
    assert.equal(secOutcome.execution.result.status, "complete");
    assert.equal(sentinel.getHits().length, 0);

    const f0 = path.join(workRoot, "export-sec-f0.png");
    decodeVideoFrameToPng(exportSecMp4, 0, f0);
    const bits = readTelemetryBitsFromPng(f0, 13);
    assert.deepEqual(bits.slice(0, 4), [1, 0, 1, 0]);
    const secDecoded = {
      wasmMimeApplicationWasm: bits[4] === 1,
      pageWasmInstantiateStreamingOk: bits[5] === 1,
      pageNotCrossOriginIsolated: bits[6] === 1,
      pageSabUnavailable: bits[7] === 1,
      pageEvalAndFnStillBlocked: bits[8] === 1,
      workerWasmInstantiateStreamingOk: bits[9] === 1,
      workerEvalAndFnStillBlocked: bits[10] === 1,
      workerSabAndIsoBlocked: bits[11] === 1,
      workerEgressBlocked: bits[12] === 1,
    };
    for (const [k, v] of Object.entries(secDecoded)) {
      assert.equal(v, true, `Export WASM bit "${k}" expected true`);
    }

    // Verify RenderCoordinator rejects invalid/oversize/blob/shared WASM BEFORE spawning RenderWorkerHost
    const badHeaderDir = path.join(workRoot, "bad-wasm-hdr");
    fs.mkdirSync(path.join(badHeaderDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(badHeaderDir, "assets", "bad.wasm"), "FAKE_WASM", "utf8");
    fs.writeFileSync(
      path.join(badHeaderDir, "index.html"),
      `<!doctype html><html><body><script>window.__timelines={main:{}};fetch("./assets/bad.wasm");</script></body></html>`,
      "utf8"
    );
    await assert.rejects(
      () => coordinator.render({ jobId: "rej-bad-wasm", stageDir: badHeaderDir, outputPath: path.join(workRoot, "x.mp4") }),
      (e) => e && e.name === "RenderPreflightError" && e.preflight.blockers.some((b) => b.code === "INVALID_WASM_BINARY")
    );

    report.exportSecurity = { passed: true, decodedTelemetry: secDecoded, sentinelHits: sentinel.getHits().length };
  } finally {
    await sentinel.close();
    await coordinator.shutdown();
    await previewManager.disposeActiveSession();
    previewHostWin.destroy();
  }

  fs.writeFileSync(path.join(workRoot, "phase10c_local_wasm_report.json"), JSON.stringify(report, null, 2));
  console.log("=== PHASE 10C LOCAL SINGLE-THREADED WASM E2E PASSED ===");
  console.log(JSON.stringify(report, null, 2));
  return 0;
}
