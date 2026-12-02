import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decodePngFileToCanonicalRgba, compareCanonicalRgbaBuffers, computeFfmpegSsimPsnr } from "./lib/image-metrics.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const pocRoot = path.join(repoRoot, "poc", "hyperframes-spike");
const artifactsDir = path.join(__dirname, "artifacts", "t6");
const fixturesDir = path.join(__dirname, "fixtures", "t6");
fs.mkdirSync(artifactsDir, { recursive: true });
fs.mkdirSync(fixturesDir, { recursive: true });

const C0_BIN = "C:\\Users\\User\\.cache\\hyperframes\\chrome\\chrome-headless-shell\\win64-158.0.8127.36\\chrome-headless-shell-win64\\chrome-headless-shell.exe";

// Create synthetic fixtures inside spikes/spike-4.1a-renderer/fixtures/t6/
function writeFixtures() {
  const gsapSrc = fs.readFileSync(path.join(pocRoot, "assets", "gsap.min.js"), "utf8");
  fs.writeFileSync(path.join(fixturesDir, "gsap.min.js"), gsapSrc);

  // 1. .clip 5-point boundary fixture: data-start="1" data-duration="2" => active window [1.0, 3.0)
  const clipHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <script src="./gsap.min.js"></script>
  <style>
    html, body { margin: 0; padding: 0; width: 1280px; height: 720px; background: #000; }
    #root { position: relative; width: 1280px; height: 720px; background: #101828; }
    #target-clip { position: absolute; left: 100px; top: 100px; width: 300px; height: 200px; background: #00e5ff; color: #000; font-size: 32px; }
  </style>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="4" data-width="1280" data-height="720" data-fps="30">
    <div id="target-clip" class="clip" data-start="1" data-duration="2">CLIP_ACTIVE</div>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });
    tl.to("#target-clip", { x: 200, duration: 4 });
    window.__timelines["main"] = tl;
  </script>
</body>
</html>`;
  fs.writeFileSync(path.join(fixturesDir, "clip_boundary.html"), clipHtml);

  // 2. suppressEvents callback matrix fixture: .call(), onUpdate, onComplete
  const cbHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <script src="./gsap.min.js"></script>
  <style>
    html, body { margin: 0; padding: 0; width: 1280px; height: 720px; background: #000; }
    #root { position: relative; width: 1280px; height: 720px; background: #101828; }
    #dom-indicator { color: #fff; font-size: 28px; }
  </style>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="4" data-width="1280" data-height="720" data-fps="30">
    <div id="dom-indicator">INIT</div>
  </div>
  <script>
    window.__cbLog = [];
    window.__resetCbLog = () => {
      window.__cbLog = [];
      document.getElementById("dom-indicator").textContent = "RESET";
    };
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({
      paused: true,
      onUpdate() {
        window.__cbLog.push({ type: "onUpdate", t: Number(this.time().toFixed(4)) });
        document.getElementById("dom-indicator").setAttribute("data-onupdate", String(window.__cbLog.length));
      },
      onComplete() {
        window.__cbLog.push({ type: "onComplete", t: Number(this.time().toFixed(4)) });
        document.getElementById("dom-indicator").textContent = "COMPLETED";
      }
    });
    tl.to("#dom-indicator", { opacity: 0.9, duration: 2 });
    tl.call(() => {
      window.__cbLog.push({ type: "call_mid", t: Number(tl.time().toFixed(4)) });
      document.getElementById("dom-indicator").setAttribute("data-called", "mid");
    }, [], 1.5);
    tl.to("#dom-indicator", { opacity: 1.0, duration: 2 });
    window.__timelines["main"] = tl;
  </script>
</body>
</html>`;
  fs.writeFileSync(path.join(fixturesDir, "suppress_events.html"), cbHtml);
}

async function runForEngine(engineVer) {
  const engineRoot = path.join(__dirname, "engines", `v${engineVer}`, "node_modules");
  const enginePkg = await import(pathToFileURL(path.join(engineRoot, "@hyperframes/engine/dist/index.js")).href);
  const producerPkg = await import(pathToFileURL(path.join(engineRoot, "@hyperframes/producer/dist/index.js")).href);

  const outDir = path.join(artifactsDir, `v${engineVer}`);
  fs.mkdirSync(outDir, { recursive: true });
  const stageClipDir = path.join(outDir, "stage_clip");
  const stageCbDir = path.join(outDir, "stage_cb");
  fs.mkdirSync(stageClipDir, { recursive: true });
  fs.mkdirSync(stageCbDir, { recursive: true });

  fs.copyFileSync(path.join(fixturesDir, "gsap.min.js"), path.join(stageClipDir, "gsap.min.js"));
  fs.copyFileSync(path.join(fixturesDir, "clip_boundary.html"), path.join(stageClipDir, "index.html"));
  fs.copyFileSync(path.join(fixturesDir, "gsap.min.js"), path.join(stageCbDir, "gsap.min.js"));
  fs.copyFileSync(path.join(fixturesDir, "suppress_events.html"), path.join(stageCbDir, "index.html"));

  const result = { engineVersion: engineVer, chromePath: C0_BIN, clipBoundary: [], suppressEventsMatrix: [] };

  // --- PART 1: .clip 5-point lifecycle ---
  const clipServer = await producerPkg.createFileServer({
    projectDir: stageClipDir,
    fps: { num: 30, den: 1 },
  });
  const cfg = enginePkg.resolveConfig({ chromePath: C0_BIN, format: "png", useDrawElement: false, enableBrowserPool: false });
  const clipSession = await enginePkg.createCaptureSession(
    clipServer.url,
    path.join(outDir, "cap_clip"),
    { width: 1280, height: 720, fps: { num: 30, den: 1 }, format: "png", duration: 4 },
    null,
    cfg
  );

  try {
    await enginePkg.initializeSession(clipSession);
    const clipPoints = [
      { label: "before_start", t: 0.9667, frameIndex: 29 },
      { label: "exact_start", t: 1.0, frameIndex: 30 },
      { label: "inside_window", t: 2.0, frameIndex: 60 },
      { label: "exact_end_boundary", t: 3.0, frameIndex: 90 },
      { label: "after_end", t: 3.0333, frameIndex: 91 },
    ];
    for (const pt of clipPoints) {
      const cap = await enginePkg.captureFrameToBuffer(clipSession, pt.frameIndex, pt.t);
      const pngPath = path.join(outDir, `clip_${pt.label}.png`);
      fs.writeFileSync(pngPath, cap.buffer);
      const domState = await clipSession.page.evaluate(() => {
        const el = document.getElementById("target-clip");
        if (!el) return { exists: false };
        const cs = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return {
          exists: true,
          isConnected: el.isConnected,
          display: cs.display,
          visibility: cs.visibility,
          opacity: cs.opacity,
          hiddenAttr: el.hasAttribute("data-hidden") ? el.getAttribute("data-hidden") : null,
          inlineStyle: el.getAttribute("style"),
          rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
        };
      });
      const decoded = decodePngFileToCanonicalRgba(pngPath);
      // Sample pixel inside clip region around (150, 150) where rect might be translated
      const sampleX = Math.round(150 + (pt.t / 4) * 200);
      const idx = (150 * decoded.width + sampleX) * 4;
      const sampleRgb = [decoded.rgba[idx], decoded.rgba[idx + 1], decoded.rgba[idx + 2]];
      result.clipBoundary.push({
        ...pt,
        domState,
        samplePixelAtBox: { x: sampleX, y: 150, rgb: sampleRgb },
        rgbaSha256: decoded.rgbaSha256,
      });
    }
  } finally {
    await enginePkg.closeCaptureSession(clipSession);
    await clipServer.close();
  }

  // --- PART 2: suppressEvents matrix (.call, onUpdate, onComplete across forward/backward/random) ---
  const cbServer = await producerPkg.createFileServer({
    projectDir: stageCbDir,
    fps: { num: 30, den: 1 },
  });
  const cbSession = await enginePkg.createCaptureSession(
    cbServer.url,
    path.join(outDir, "cap_cb"),
    { width: 1280, height: 720, fps: { num: 30, den: 1 }, format: "png", duration: 4 },
    null,
    cfg
  );

  try {
    await enginePkg.initializeSession(cbSession);

    const patterns = [
      { mode: "forward_to_end", times: [0.5, 1.5, 2.5, 4.0] },
      { mode: "backward_from_end", times: [4.0, 2.5, 1.5, 0.5] },
      { mode: "random", times: [3.2, 0.4, 4.0, 1.5, 0.1] },
    ];

    for (const suppressEvents of [true, false]) {
      for (const pat of patterns) {
        await cbSession.page.evaluate(() => window.__resetCbLog());
        const stepLogs = [];
        for (const t of pat.times) {
          await cbSession.page.evaluate(
            async (timeSec, sup) => {
              await window.__hf.seek(timeSec, { suppressEvents: sup });
            },
            t,
            suppressEvents
          );
          const snap = await cbSession.page.evaluate(() => {
            const el = document.getElementById("dom-indicator");
            return {
              log: [...window.__cbLog],
              textContent: el.textContent,
              dataCalled: el.getAttribute("data-called"),
              dataOnUpdate: el.getAttribute("data-onupdate"),
            };
          });
          stepLogs.push({ seekTime: t, ...snap });
        }
        result.suppressEventsMatrix.push({
          suppressEvents,
          seekPattern: pat.mode,
          steps: stepLogs,
          finalCallbacksFired: stepLogs[stepLogs.length - 1]?.log || [],
          callbacksCount: {
            onUpdate: (stepLogs[stepLogs.length - 1]?.log || []).filter((x) => x.type === "onUpdate").length,
            call_mid: (stepLogs[stepLogs.length - 1]?.log || []).filter((x) => x.type === "call_mid").length,
            onComplete: (stepLogs[stepLogs.length - 1]?.log || []).filter((x) => x.type === "onComplete").length,
          },
        });
      }
    }

    // Also probe engine default captureFrameToBuffer seek suppression behavior!
    await cbSession.page.evaluate(() => window.__resetCbLog());
    await enginePkg.captureFrameToBuffer(cbSession, 45, 1.5);
    await enginePkg.captureFrameToBuffer(cbSession, 120, 4.0);
    await enginePkg.captureFrameToBuffer(cbSession, 15, 0.5);
    result.engineDefaultCaptureFrameToBufferCallbacks = await cbSession.page.evaluate(() => ({
      log: [...window.__cbLog],
      textContent: document.getElementById("dom-indicator").textContent,
      dataCalled: document.getElementById("dom-indicator").getAttribute("data-called"),
      dataOnUpdate: document.getElementById("dom-indicator").getAttribute("data-onupdate"),
    }));
  } finally {
    await enginePkg.closeCaptureSession(cbSession);
    await cbServer.close();
  }

  return result;
}

async function main() {
  writeFixtures();
  const r84 = await runForEngine("0.9.84");
  const r93 = await runForEngine("0.9.93");
  const summary = { engines: [r84, r93] };
  fs.writeFileSync(path.join(artifactsDir, "t6_report.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("T6 FAILED:", err);
  process.exit(1);
});
