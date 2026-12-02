import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dialog } from "electron";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";
import { computeFileSha256Sync, purgeSessionDirectorySync } from "../../dist/main/import/sessionFsUtils.js";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import {
  APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR,
  computeFfmpegSsimAndPsnr,
  computeParitySamplePlan,
  computeRgbFrameDifference,
  decodeVideoFrameToPng,
  evaluateParityGateDetails,
  extractRawRgbBuffer,
  normalizePngToResolution,
  probeVideoDetailed,
} from "../../dist/main/verification/visualParity.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const workRoot = path.join(repoRoot, "tmp", "sprint9-e2e");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function buildMinimalGlbBoxBuffer() {
  // Valid glTF 2.0 binary (.glb) containing a single triangle mesh (positions vec3 + scalar indices)
  const positions = new Float32Array([
    -0.7, -0.7, 0.0,
     0.7, -0.7, 0.0,
     0.0,  0.7, 0.0,
  ]);
  const indices = new Uint16Array([0, 1, 2]);
  const rawBin = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(indices.buffer)]);
  const binPad = (4 - (rawBin.length % 4)) % 4;
  const binChunk = binPad > 0 ? Buffer.concat([rawBin, Buffer.alloc(binPad, 0)]) : rawBin;

  const gltfJson = {
    asset: { version: "2.0", generator: "mf-motion-gen-s9-test" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0 },
            indices: 1,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        doubleSided: true,
        pbrMetallicRoughness: {
          baseColorFactor: [0.15, 0.85, 0.95, 1.0],
          metallicFactor: 0.0,
          roughnessFactor: 1.0,
        },
        emissiveFactor: [0.15, 0.85, 0.95],
      },
    ],
    buffers: [{ byteLength: rawBin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength, target: 34962 },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength, target: 34963 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [-0.7, -0.7, 0.0],
        max: [0.7, 0.7, 0.0],
      },
      {
        bufferView: 1,
        componentType: 5123,
        count: 3,
        type: "SCALAR",
      },
    ],
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltfJson), "utf8");
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = jsonPad > 0 ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;

  const totalLen = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // "glTF"
  header.writeUInt32LE(2, 4);          // version 2
  header.writeUInt32LE(totalLen, 8);

  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonChunk.length, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4); // "JSON"

  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binChunk.length, 0);
  binHdr.writeUInt32LE(0x004e4942, 4); // "BIN\0"

  return Buffer.concat([header, jsonHdr, jsonChunk, binHdr, binChunk]);
}

function buildMinimalLottieJson() {
  return {
    v: "5.7.4",
    fr: 30,
    ip: 0,
    op: 18,
    w: 640,
    h: 360,
    nm: "LottieBoxS9",
    ddd: 0,
    assets: [],
    layers: [
      {
        ddd: 0,
        ind: 1,
        ty: 4,
        nm: "Rect",
        sr: 1,
        ks: {
          o: { a: 0, k: 100, ix: 11 },
          r: { a: 0, k: 0, ix: 10 },
          p: {
            a: 1,
            k: [
              {
                i: { x: 0.5, y: 0.5 },
                o: { x: 0.5, y: 0.5 },
                t: 0,
                s: [120, 180, 0],
                to: [66.667, 0, 0],
                ti: [-66.667, 0, 0],
              },
              { t: 17, s: [520, 180, 0] },
            ],
            ix: 2,
          },
          a: { a: 0, k: [0, 0, 0], ix: 1 },
          s: { a: 0, k: [100, 100, 100], ix: 6 },
        },
        ao: 0,
        shapes: [
          {
            ty: "gr",
            it: [
              {
                d: 1,
                ty: "rc",
                s: { a: 0, k: [110, 110], ix: 2 },
                p: { a: 0, k: [0, 0], ix: 3 },
                r: { a: 0, k: 12, ix: 4 },
                nm: "RectPath",
                mn: "ADBE Vector Shape - Rect",
                hd: false,
              },
              {
                ty: "fl",
                c: { a: 0, k: [0.133, 0.827, 0.933, 1], ix: 4 },
                o: { a: 0, k: 100, ix: 5 },
                r: 1,
                bm: 0,
                nm: "Fill",
                mn: "ADBE Vector Graphic - Fill",
                hd: false,
              },
              {
                ty: "tr",
                p: { a: 0, k: [0, 0], ix: 2 },
                a: { a: 0, k: [0, 0], ix: 1 },
                s: { a: 0, k: [100, 100], ix: 3 },
                r: { a: 0, k: 0, ix: 6 },
                o: { a: 0, k: 100, ix: 7 },
                sk: { a: 0, k: 0, ix: 4 },
                sa: { a: 0, k: 0, ix: 5 },
                nm: "Transform",
              },
            ],
            nm: "RectGroup",
            np: 2,
            cix: 2,
            bm: 0,
            ix: 1,
            mn: "ADBE Vector Group",
            hd: false,
          },
        ],
        ip: 0,
        op: 18,
        st: 0,
        bm: 0,
      },
    ],
  };
}

async function capturePreviewFrame(previewManager, session, timeSec, outPath, width = 640, height = 360) {
  if (typeof session.view.webContents.setBackgroundThrottling === "function") {
    session.view.webContents.setBackgroundThrottling(false);
  }
  previewManager.setViewport({ x: 0, y: 0, width, height }, "100");
  await previewManager.seekPreview(session.sessionId, timeSec);
  await session.view.webContents.executeJavaScript(
    `new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(true); } };
      setTimeout(finish, 90);
      requestAnimationFrame(() => requestAnimationFrame(finish));
    })`
  );
  await sleep(30);
  const img = await session.view.webContents.capturePage();
  const rawPath = `${outPath}.raw.png`;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(rawPath, img.toPNG());
  normalizePngToResolution(rawPath, outPath, width, height);
  fs.unlinkSync(rawPath);
  return outPath;
}

async function measurePreviewVsExportParity(label, previewManager, session, mp4Path, durationSec, width = 640, height = 360) {
  const probed = probeVideoDetailed(mp4Path);
  const plan = computeParitySamplePlan(probed.actualFrameCount, { num: 30, den: 1 });
  const sampleResults = [];
  const sampleDir = path.join(workRoot, "parity", label);
  fs.mkdirSync(sampleDir, { recursive: true });

  for (const point of [plan.samples.first, plan.samples.middle, plan.samples.last]) {
    const prevPng = await capturePreviewFrame(
      previewManager,
      session,
      point.timeSec,
      path.join(sampleDir, `prev_${point.label}.png`),
      width,
      height
    );
    const expPng = path.join(sampleDir, `exp_${point.label}.png`);
    decodeVideoFrameToPng(mp4Path, point.frameIndex, expPng, "rgb24");

    const rawPrev = extractRawRgbBuffer(prevPng);
    const rawExp = extractRawRgbBuffer(expPng);
    const rgb = computeRgbFrameDifference(rawPrev.data, rawExp.data, width, height);
    const ff = computeFfmpegSsimAndPsnr(prevPng, expPng);
    sampleResults.push({
      label: point.label,
      frameIndex: point.frameIndex,
      timeSec: point.timeSec,
      maePerChannel: rgb.maePerChannel,
      rmsePerChannel: rgb.rmsePerChannel,
      pctWithinTol2: rgb.pctWithinTol2,
      pctWithinTol5: rgb.pctWithinTol5,
      ssimAll: ff.ssimAll,
      psnrDb: ff.psnrDb,
      psnrInfinite: ff.psnrInfinite,
    });
  }

  // Backward seek repeatability check in Preview
  await capturePreviewFrame(
    previewManager,
    session,
    plan.samples.middle.timeSec,
    path.join(sampleDir, "prev_mid_repeat.png"),
    width,
    height
  );

  const gate = evaluateParityGateDetails(sampleResults, APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR.MP4_H264);
  return {
    actualFrameCount: probed.actualFrameCount,
    gateStatus: gate.status,
    reason: gate.reason,
    samples: sampleResults,
  };
}

export async function runElectronVerification({ BrowserWindow, RenderCoordinator }) {
  purgeSessionDirectorySync(workRoot);
  fs.mkdirSync(workRoot, { recursive: true });

  const securityViolations = [];
  const consoleErrors = [];
  const studioHtmlPath = path.join(repoRoot, "src", "renderer", "index.html");
  const studioOrigin = pathToFileURL(studioHtmlPath).href;

  const studioWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    useContentSize: true,
    show: false,
    paintWhenInitiallyHidden: true,
    backgroundColor: "#0b0f19",
    webPreferences: {
      preload: path.join(repoRoot, "dist", "preload", "studioPreload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      backgroundThrottling: false,
    },
  });

  studioWindow.webContents.on("console-message", (d) => {
    if (d && d.level >= 3) consoleErrors.push(d.message);
  });

  const previewManager = new PreviewContainerManager((ev) => securityViolations.push(ev));
  previewManager.attachHostWindow(studioWindow);
  const coordinator = new RenderCoordinator();
  const controller = registerStudioIpcHandlers(
    studioWindow,
    studioOrigin,
    previewManager,
    coordinator,
    { dependencyCacheDir: path.join(workRoot, "isolated-deps-cache") }
  );

  const origShowOpen = dialog.showOpenDialog;
  const report = {
    tests: {},
    parityEvidence: {},
    consoleErrorCount: 0,
  };

  try {
    await studioWindow.loadFile(studioHtmlPath);
    await sleep(400);

    // ------------------------------------------------------------------
    // E2E-1: Anime.js v4.5.0 Single original_file -> Auto-Promote ->
    //        Preview -> Export MP4 -> Save & Reopen .mfproj Offline
    // ------------------------------------------------------------------
    console.log("[Sprint9] E2E-1: Anime.js v4.5.0 Bundled Resolve + Promotion + Save/Reopen .mfproj");
    const animeSrcDir = path.join(workRoot, "e2e1-anime-orig");
    fs.mkdirSync(animeSrcDir, { recursive: true });
    const animeOrigHtml = path.join(animeSrcDir, "anime-v4.html");
    fs.writeFileSync(
      animeOrigHtml,
      `<!doctype html><html><head><meta charset="utf-8">
        <script src="https://cdn.jsdelivr.net/npm/animejs@4.5.0/dist/bundles/anime.umd.min.js"></script>
      </head><body style="margin:0;width:640px;height:360px;background:#09111f;overflow:hidden;">
        <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30">
          <div id="box" style="position:absolute;left:40px;top:140px;width:80px;height:80px;background:#38bdf8;"></div>
        </div>
        <script>
          const el = document.getElementById("box");
          window.renderFrame = (tSec) => {
            if (!window.anime || typeof window.anime.animate !== "function") {
              throw new Error("Anime.js v4 UMD API missing");
            }
            const x = Math.min(1, Math.max(0, tSec / 0.5)) * 320;
            el.style.transform = "translateX(" + x + "px)";
          };
          window.__timelines = {
            main: {
              duration: () => 0.5,
              seek: (t) => window.renderFrame(t)
            }
          };
        </script>
      </body></html>`
    );
    const animeOrigSha = computeFileSha256Sync(animeOrigHtml);

    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [animeOrigHtml] });
    const openAnimeRes = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.openCompositionDialog()`
    );
    assert.equal(openAnimeRes.ok, false);
    assert.equal(previewManager.getActiveSession(), null, "Blocked CDN composition must not mount");
    assert.ok(openAnimeRes.dependencyStatus.uxStates.includes("original_file_resolve_requires_promotion"));
    assert.ok(openAnimeRes.dependencyStatus.uxStates.includes("bundled_catalog_available"));

    const animeFinding = openAnimeRes.dependencyStatus.scan.findings.find((f) => f.packageName === "animejs");
    const animePrevRes = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.previewDependencyResolution("comp-1", ${JSON.stringify(animeFinding.id)}, false)`
    );
    assert.equal(animePrevRes.ok, true);
    assert.ok(animePrevRes.preview.diffText.includes("./.mf-deps/animejs/4.5.0/"));

    const animeApplyRes = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.applyDependencyResolution(${JSON.stringify(animePrevRes.preview.proposalId)})`
    );
    assert.equal(animeApplyRes.ok, true);
    assert.equal(animeApplyRes.promotedToWorkingCopy, true);
    assert.equal(animeApplyRes.preflightOk, true);
    assert.ok(previewManager.getActiveSession());
    assert.equal(computeFileSha256Sync(animeOrigHtml), animeOrigSha, "Original HTML must never change");

    const animeOutMp4 = path.join(workRoot, "e2e1-anime.mp4");
    const animeComp = previewManager.getActiveSession();
    const animeExport = await coordinator.render({
      jobId: "s9-anime-render",
      stageDir: animeComp.stageDir,
      entryFile: animeComp.entryFile,
      outputPath: animeOutMp4,
      format: "mp4",
      quality: "standard",
      fps: { num: 30, den: 1 },
    });
    assert.equal(animeExport.execution.result.status, "complete");
    assert.ok(fs.existsSync(animeOutMp4));

    const animeMfproj = path.join(workRoot, "e2e1-anime.mfproj");
    const saved = await controller.saveProjectToPath(
      animeComp.sessionId,
      animeMfproj,
      { format: "mp4", quality: "standard", fpsMode: "source", fps: { num: 30, den: 1 }, crf: null },
      "S9 Anime Portable"
    );
    assert.equal(saved.ok, true);
    const reopened = await controller.openProjectFromPath(animeMfproj);
    assert.equal(reopened.ok, true);
    const reopenedDeps = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.getDependencyStatus()`
    );
    assert.equal(reopenedDeps.hasPortableLock, true);
    assert.equal(reopenedDeps.renderReadiness, "render_ready");
    report.tests.e2e1AnimeBundlePromoteAndMfproj = { passed: true, origShaUnchanged: true };

    // ------------------------------------------------------------------
    // E2E-2: Lottie-light (5.13.0) + Local fetch("./anim.json")
    //        Preview/Export Parity + Remote Fetch Block Probe
    // ------------------------------------------------------------------
    console.log("[Sprint9] E2E-2: Lottie-light 5.13.0 + Local ./anim.json Fetch Parity");
    const lottieDir = path.join(workRoot, "e2e2-lottie-orig");
    fs.mkdirSync(lottieDir, { recursive: true });
    fs.writeFileSync(path.join(lottieDir, "anim.json"), JSON.stringify(buildMinimalLottieJson()));
    const lottieHtmlPath = path.join(lottieDir, "lottie.html");
    fs.writeFileSync(
      lottieHtmlPath,
      `<!doctype html><html><head><meta charset="utf-8">
        <script src="https://cdn.jsdelivr.net/npm/lottie-web@5.13.0/build/player/lottie_light.min.js"></script>
      </head><body style="margin:0;width:640px;height:360px;background:#0b1120;overflow:hidden;">
        <div id="stage" data-composition-id="main" data-start="0" data-duration="0.6" data-width="640" data-height="360" data-fps="30" style="width:640px;height:360px;"></div>
        <script>
          const dataPromise = fetch("./anim.json").then((r) => r.json());
          let anim = null;
          const ready = dataPromise.then((animData) => {
            anim = window.lottie.loadAnimation({
              container: document.getElementById("stage"),
              renderer: "svg",
              loop: false,
              autoplay: false,
              animationData: animData,
            });
            anim.goToAndStop(0, true);
            return anim;
          });
          window.__hf = window.__hf || {};
          window.__hf.buildReady = window.__hf.buildReady || {};
          window.__hf.buildReady.lottie = ready;
          window.renderFrame = async (tSec) => {
            const a = await ready;
            const frame = Math.max(0, Math.min(a.totalFrames - 1, tSec * 30));
            a.goToAndStop(frame, true);
          };
          window.__timelines = {
            main: {
              duration: () => 0.6,
              seek: (t) => window.renderFrame(t)
            }
          };
        </script>
      </body></html>`
    );

    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [lottieHtmlPath] });
    const openLottie = await studioWindow.webContents.executeJavaScript(`window.mfStudio.openCompositionDialog()`);
    const lottieFinding = openLottie.dependencyStatus.scan.findings.find((f) => f.packageName === "lottie-web");
    assert.ok(lottieFinding);
    assert.ok(openLottie.dependencyStatus.scan.localFetchTargets.includes("anim.json"));

    const lottiePrev = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.previewDependencyResolution("comp-1", ${JSON.stringify(lottieFinding.id)}, false)`
    );
    const lottieApply = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.applyDependencyResolution(${JSON.stringify(lottiePrev.preview.proposalId)})`
    );
    assert.equal(lottieApply.ok, true);
    assert.equal(lottieApply.preflightOk, true);
    console.log("[Sprint9] E2E-2a: Lottie applied & mounted");

    const lottieSession = previewManager.getActiveSession();
    // Runtime probe in live Preview WebContentsView: remote fetch MUST reject cleanly
    await sleep(200);
    const remoteWasBlocked = await lottieSession.view.webContents.executeJavaScript(
      `fetch("https://external.example.invalid/bad.json").then(() => false).catch(() => true)`
    );
    assert.equal(remoteWasBlocked, true, "Live remote fetch must be blocked in Preview");
    console.log("[Sprint9] E2E-2b: Remote fetch probe confirmed blocked; starting export");

    const lottieMp4 = path.join(workRoot, "e2e2-lottie.mp4");
    const lottieExport = await coordinator.render({
      jobId: "s9-lottie-render",
      stageDir: lottieSession.stageDir,
      entryFile: lottieSession.entryFile,
      outputPath: lottieMp4,
      format: "mp4",
      quality: "standard",
      fps: { num: 30, den: 1 },
    });
    assert.equal(lottieExport.execution.result.status, "complete");
    console.log("[Sprint9] E2E-2c: Lottie export finished; measuring Preview vs Export parity");

    const lottieParity = await measurePreviewVsExportParity(
      "lottie-light",
      previewManager,
      lottieSession,
      lottieMp4,
      0.6
    );
    report.parityEvidence.lottieLight = lottieParity;
    assert.equal(lottieParity.gateStatus, "PASS", `Lottie parity failed: ${lottieParity.reason}`);

    // Verify Lottie actually renders moving SVG paths (Preview & Export must NOT be blank or static!)
    const prevSvgBoxes = {};
    for (const [k, tSec] of [["f0", 0], ["fEnd", 17 / 30], ["backF0", 0]]) {
      await previewManager.seekPreview(lottieSession.sessionId, tSec);
      await sleep(60);
      prevSvgBoxes[k] = await lottieSession.view.webContents.executeJavaScript(`(() => {
        const p = document.querySelector("#stage svg path");
        const r = p ? p.getBoundingClientRect() : null;
        return {
          hasD: Boolean(p && p.getAttribute("d")),
          cx: r ? Math.round(r.x + r.width / 2) : null,
          w: r ? Math.round(r.width) : null,
          h: r ? Math.round(r.height) : null,
        };
      })()`);
      assert.equal(prevSvgBoxes[k].hasD, true, `Lottie SVG path empty at ${k}`);
      assert.ok(prevSvgBoxes[k].w >= 80 && prevSvgBoxes[k].h >= 80, `Lottie box too small at ${k}: ${JSON.stringify(prevSvgBoxes[k])}`);
    }
    assert.ok(prevSvgBoxes.fEnd.cx - prevSvgBoxes.f0.cx >= 300, `Expected Lottie X motion in Preview, got ${JSON.stringify(prevSvgBoxes)}`);
    assert.ok(Math.abs(prevSvgBoxes.backF0.cx - prevSvgBoxes.f0.cx) <= 5, "Lottie backward seek drift detected");

    const lottieExp0 = path.join(workRoot, "e2e2-lottie-exp0.png");
    const lottieExp17 = path.join(workRoot, "e2e2-lottie-exp17.png");
    decodeVideoFrameToPng(lottieMp4, 0, lottieExp0, "rgb24");
    decodeVideoFrameToPng(lottieMp4, 17, lottieExp17, "rgb24");
    const rawLottie0 = extractRawRgbBuffer(lottieExp0);
    const rawLottie17 = extractRawRgbBuffer(lottieExp17);
    const motionDiff = computeRgbFrameDifference(rawLottie0.data, rawLottie17.data, 640, 360);
    assert.ok(motionDiff.maePerChannel > 1.5, `Exported Lottie video appears static/blank (MAE=${motionDiff.maePerChannel})`);
    report.tests.e2e2LottieFetchParity = { passed: true, gateStatus: lottieParity.gateStatus, motionMae: motionDiff.maePerChannel };

    // ------------------------------------------------------------------
    // E2E-3: PixiJS v8.23.0 — Preview Available -> Parity Gate -> Render Ready
    // ------------------------------------------------------------------
    console.log("[Sprint9] E2E-3: PixiJS v8.23.0 Preview/Export Parity Gate");
    const pixiDir = path.join(workRoot, "e2e3-pixi-orig");
    fs.mkdirSync(pixiDir, { recursive: true });
    const pixiHtmlPath = path.join(pixiDir, "pixi.html");
    fs.writeFileSync(
      pixiHtmlPath,
      `<!doctype html><html><head><meta charset="utf-8">
        <script src="https://cdn.jsdelivr.net/npm/pixi.js@8.23.0/dist/pixi.min.js"></script>
      </head><body style="margin:0;width:640px;height:360px;background:#0f172a;overflow:hidden;">
        <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30" style="width:640px;height:360px;"></div>
        <script>
          const app = new PIXI.Application();
          let box = null;
          const initPromise = app.init({
            width: 640,
            height: 360,
            backgroundColor: 0x0f172a,
            preference: "webgl",
            preserveDrawingBuffer: true,
            autoStart: false,
            antialias: false
          }).then(() => {
            document.getElementById("root").appendChild(app.canvas);
            box = new PIXI.Graphics();
            box.rect(0, 0, 120, 120).fill(0x22d3ee);
            box.y = 120;
            box.x = 60;
            app.stage.addChild(box);
            app.renderer.render(app.stage);
          });
          window.__hf = window.__hf || {};
          window.__hf.buildReady = window.__hf.buildReady || {};
          window.__hf.buildReady.pixi = initPromise;
          window.renderFrame = async (tSec) => {
            await initPromise;
            box.x = 60 + Math.min(1, Math.max(0, tSec / 0.5)) * 320;
            app.renderer.render(app.stage);
          };
          window.__timelines = {
            main: {
              duration: () => 0.5,
              seek: (t) => window.renderFrame(t)
            }
          };
        </script>
      </body></html>`
    );

    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [pixiHtmlPath] });
    const openPixi = await studioWindow.webContents.executeJavaScript(`window.mfStudio.openCompositionDialog()`);
    const pixiFinding = openPixi.dependencyStatus.scan.findings.find((f) => f.packageName === "pixi.js");
    const pixiPrev = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.previewDependencyResolution("comp-1", ${JSON.stringify(pixiFinding.id)}, false)`
    );
    const pixiApply = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.applyDependencyResolution(${JSON.stringify(pixiPrev.preview.proposalId)})`
    );
    assert.equal(pixiApply.ok, true);
    assert.equal(
      pixiApply.dependencyStatus.renderReadiness,
      "preview_available_export_not_verified",
      "PixiJS must NOT be marked Render Ready until parity gate passes"
    );

    const pixiSession = previewManager.getActiveSession();
    // Verify PixiJS v8.23.0 loading sequence (pixi.min.js -> unsafe-eval.min.js -> app init) without 'unsafe-eval' in CSP
    const pixiHtmlAfterRewrite = fs.readFileSync(path.join(pixiSession.stageDir, pixiSession.entryFile), "utf8");
    const idxPixiCore = pixiHtmlAfterRewrite.indexOf("./.mf-deps/pixi.js/8.23.0/dist/pixi.min.js");
    const idxUnsafeEval = pixiHtmlAfterRewrite.indexOf("./.mf-deps/pixi.js/8.23.0/dist/packages/unsafe-eval.min.js");
    const idxAppInit = pixiHtmlAfterRewrite.indexOf("new PIXI.Application()");
    assert.ok(idxPixiCore > 0 && idxUnsafeEval > idxPixiCore && idxAppInit > idxUnsafeEval, "PixiJS unsafe-eval companion must load after pixi.min.js and before renderer init");

    // Prove manual boolean override is FORBIDDEN
    await assert.rejects(
      () =>
        studioWindow.webContents.executeJavaScript(
          `window.mfStudio.markParityVerified("comp-1", true)`
        ),
      /MANUAL_PARITY_OVERRIDE_FORBIDDEN/
    );

    const pixiMp4 = path.join(workRoot, "e2e3-pixi.mp4");
    const pixiExport = await coordinator.render({
      jobId: "s9-pixi-render",
      stageDir: pixiSession.stageDir,
      entryFile: pixiSession.entryFile,
      outputPath: pixiMp4,
      format: "mp4",
      quality: "standard",
      fps: { num: 30, den: 1 },
    });
    if (pixiExport.execution.result.status !== "complete") {
      console.error("[Sprint9] PixiJS Export Diagnostic:", JSON.stringify(pixiExport.execution.result, null, 2));
    }
    assert.equal(pixiExport.execution.result.status, "complete", pixiExport.execution.result.errorMessage || "PixiJS export failed");

    const pixiParity = await measurePreviewVsExportParity(
      "pixijs-v8",
      previewManager,
      pixiSession,
      pixiMp4,
      0.5
    );
    report.parityEvidence.pixiJs = pixiParity;
    assert.equal(pixiParity.gateStatus, "PASS", `PixiJS parity failed: ${pixiParity.reason}`);

    // Now trigger Main-owned automated parity verification via UI button click -> Render Ready
    // AND assert live Preview layout bounds NEVER move or cover LeftPanel/TopBar!
    await studioWindow.webContents.executeJavaScript(`window.mfStudio.getDependencyStatus("comp-1").then(() => document.getElementById("btnRefreshDeps").click())`);
    await sleep(300);
    const pixiBoundsBefore = previewManager.getActiveSession().view.getBounds();
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnVerifyExportParity").click()`);
    const pixiBoundsMoved = [];
    const seenWorkflowTitles = new Set();
    let sawDisabledInFlight = false;
    for (let i = 0; i < 80; i++) {
      await sleep(200);
      const b = previewManager.getActiveSession()?.view.getBounds();
      if (b && JSON.stringify(b) !== JSON.stringify(pixiBoundsBefore)) {
        pixiBoundsMoved.push(b);
      }
      const uiProg = await studioWindow.webContents.executeJavaScript(`({
        badge: document.getElementById("depRenderReadinessBadge").textContent,
        title: document.getElementById("lblDepWorkflowTitle").textContent,
        disabled: document.getElementById("btnVerifyExportParity").disabled,
      })`);
      seenWorkflowTitles.add(uiProg.title);
      if (uiProg.disabled) sawDisabledInFlight = true;
      if (uiProg.badge === "Render Ready") break;
    }
    assert.equal(pixiBoundsMoved.length, 0, `Preview view MUST NOT shift/overlap Studio during Verify Export Parity: ${JSON.stringify(pixiBoundsMoved)}`);
    assert.deepEqual(previewManager.getActiveSession().view.getBounds(), pixiBoundsBefore);
    assert.equal(sawDisabledInFlight, true, "Verify Export Parity button must disable against duplicate clicks while running");

    const pixiVerifiedBadge = await studioWindow.webContents.executeJavaScript(
      `document.getElementById("depRenderReadinessBadge").textContent`
    );
    assert.equal(pixiVerifiedBadge, "Render Ready", "UI badge must immediately show Render Ready after PASS");

    // Mutating export configuration MUST invalidate Render Ready back to Preview Tersedia — Export Belum Diverifikasi
    await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.updateCompositionExportSettings("comp-1", { format: "mov", quality: "high", fpsMode: "source", fps: { num: 30, den: 1 }, crf: null })`
    );
    await sleep(300);
    const pixiAfterConfigChange = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.getDependencyStatus("comp-1")`
    );
    assert.equal(
      pixiAfterConfigChange.renderReadiness,
      "preview_available_export_not_verified",
      "Changing export config MUST invalidate WebGL parity evidence"
    );
    const badgeAfterConfigChange = await studioWindow.webContents.executeJavaScript(
      `document.getElementById("depRenderReadinessBadge").textContent`
    );
    assert.equal(badgeAfterConfigChange, "Preview Tersedia — Export Belum Diverifikasi");

    report.tests.e2e3PixiParityGate = {
      passed: pixiParity.gateStatus === "PASS" && pixiBoundsMoved.length === 0,
      gateStatus: pixiParity.gateStatus,
      invalidatedOnConfigChange: true,
      layoutPreserved: true,
      observedWorkflowStages: Array.from(seenWorkflowTitles),
    };

    // ------------------------------------------------------------------
    // E2E-4: Three.js v0.187.0 ESM Importmap + WebGL Parity + .glb Binary Fetch
    // ------------------------------------------------------------------
    console.log("[Sprint9] E2E-4: Three.js 0.187.0 ESM + .glb MIME + WebGL Parity Gate");
    const threeDir = path.join(workRoot, "e2e4-three-orig");
    fs.mkdirSync(path.join(threeDir, "models"), { recursive: true });
    fs.writeFileSync(path.join(threeDir, "models", "tri.glb"), buildMinimalGlbBoxBuffer());
    const threeHtmlPath = path.join(threeDir, "three.html");
    fs.writeFileSync(
      threeHtmlPath,
      `<!doctype html><html><head><meta charset="utf-8">
        <script type="importmap">
          {
            "imports": {
              "three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.min.js"
            }
          }
        </script>
      </head><body style="margin:0;width:640px;height:360px;background:#09111f;overflow:hidden;">
        <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30" style="width:640px;height:360px;"></div>
        <script type="module">
          import * as THREE from "three";
          const glbMagicPromise = fetch("./models/tri.glb")
            .then((r) => r.arrayBuffer())
            .then((ab) => new DataView(ab).getUint32(0, true) === 0x46546c67);
          const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
          renderer.setSize(640, 360, false);
          document.getElementById("root").appendChild(renderer.domElement);

          const scene = new THREE.Scene();
          scene.background = new THREE.Color(0x09111f);
          const camera = new THREE.OrthographicCamera(-2, 2, 1.125, -1.125, 0.1, 10);
          camera.position.z = 5;

          const mesh = new THREE.Mesh(
            new THREE.PlaneGeometry(1.0, 1.0),
            new THREE.MeshBasicMaterial({ color: 0xf43f5e })
          );
          scene.add(mesh);
          renderer.render(scene, camera);

          window.__hf = window.__hf || {};
          window.__hf.buildReady = window.__hf.buildReady || {};
          window.__hf.buildReady.glb = glbMagicPromise;
          window.renderFrame = async (tSec) => {
            const okGlb = await glbMagicPromise;
            if (!okGlb) throw new Error("GLB local fetch magic header mismatch");
            mesh.position.x = -1.0 + Math.min(1, Math.max(0, tSec / 0.5)) * 2.0;
            renderer.render(scene, camera);
          };
          window.__timelines = {
            main: {
              duration: () => 0.5,
              seek: (t) => window.renderFrame(t)
            }
          };
        </script>
      </body></html>`
    );

    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [threeHtmlPath] });
    const openThree = await studioWindow.webContents.executeJavaScript(`window.mfStudio.openCompositionDialog()`);
    const threeFinding = openThree.dependencyStatus.scan.findings.find((f) => f.packageName === "three");
    const threePrev = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.previewDependencyResolution("comp-1", ${JSON.stringify(threeFinding.id)}, false)`
    );
    const threeApply = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.applyDependencyResolution(${JSON.stringify(threePrev.preview.proposalId)})`
    );
    assert.equal(threeApply.ok, true);
    assert.equal(threeApply.dependencyStatus.renderReadiness, "preview_available_export_not_verified");

    const threeSession = previewManager.getActiveSession();
    const threeMp4 = path.join(workRoot, "e2e4-three.mp4");
    const threeExport = await coordinator.render({
      jobId: "s9-three-render",
      stageDir: threeSession.stageDir,
      entryFile: threeSession.entryFile,
      outputPath: threeMp4,
      format: "mp4",
      quality: "standard",
      fps: { num: 30, den: 1 },
    });
    if (threeExport.execution.result.status !== "complete") {
      console.error("[Sprint9] Three.js Export Diagnostic:", JSON.stringify(threeExport.execution.result, null, 2));
    }
    assert.equal(threeExport.execution.result.status, "complete", threeExport.execution.result.errorMessage || "Three.js export failed");

    const threeParity = await measurePreviewVsExportParity(
      "threejs-webgl",
      previewManager,
      threeSession,
      threeMp4,
      0.5
    );
    report.parityEvidence.threeJsWebGl = threeParity;
    assert.equal(threeParity.gateStatus, "PASS", `Three.js parity failed: ${threeParity.reason}`);
    const verifiedThree = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.runWebGlParityVerification("comp-1")`
    );
    assert.equal(verifiedThree.ok, true, verifiedThree.error || "Three automated parity verification failed");
    assert.equal(verifiedThree.dependencyStatus.renderReadiness, "render_ready");
    report.tests.e2e4ThreeGlbWebGlParity = {
      passed: threeParity.gateStatus === "PASS",
      gateStatus: threeParity.gateStatus,
    };

    // ------------------------------------------------------------------
    // E2E-5: GSAP CDN Deferred -> User-Provided Local gsap.min.js Attach
    // ------------------------------------------------------------------
    console.log("[Sprint9] E2E-5: GSAP Deferred + Local Attach & Render");
    const gsapDir = path.join(workRoot, "e2e5-gsap-orig");
    fs.mkdirSync(gsapDir, { recursive: true });
    const gsapHtmlPath = path.join(gsapDir, "gsap-cdn.html");
    fs.writeFileSync(
      gsapHtmlPath,
      `<!doctype html><html><head><meta charset="utf-8">
        <script src="https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js"></script>
      </head><body style="margin:0;width:640px;height:360px;background:#0a1428;overflow:hidden;">
        <div id="root" data-composition-id="main" data-start="0" data-duration="0.4" data-width="640" data-height="360" data-fps="30">
          <div id="bx" style="position:absolute;left:40px;top:140px;width:80px;height:80px;background:#10b981;"></div>
        </div>
        <script>
          const tl = gsap.timeline({ paused: true }).to("#bx", { x: 240, duration: 0.4, ease: "none" }, 0);
          window.__timelines = { main: tl };
        </script>
      </body></html>`
    );

    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [gsapHtmlPath] });
    const openGsap = await studioWindow.webContents.executeJavaScript(`window.mfStudio.openCompositionDialog()`);
    assert.ok(openGsap.dependencyStatus.uxStates.includes("gsap_deferred_by_policy"));

    const localGsapFixture = path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js");
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [localGsapFixture] });
    const attachPrev = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.attachUserPackageDialog("comp-1", "gsap")`
    );
    assert.equal(attachPrev.ok, true);
    const attachApply = await studioWindow.webContents.executeJavaScript(
      `window.mfStudio.applyUserPackageAttachment(${JSON.stringify(attachPrev.preview.proposalId)})`
    );
    assert.equal(attachApply.ok, true);
    assert.equal(attachApply.preflightOk, true);
    report.tests.e2e5GsapDeferredAndLocalAttach = { passed: true };

    // ------------------------------------------------------------------
    // E2E-6: Custom Author <meta Content-Security-Policy> Override Warning & Strict Enforcement
    // ------------------------------------------------------------------
    console.log("[Sprint9] E2E-6: Custom Author CSP Meta Warning & Strict Enforcement");
    const cspDir = path.join(workRoot, "e2e6-custom-csp");
    fs.mkdirSync(cspDir, { recursive: true });
    const cspHtmlPath = path.join(cspDir, "custom-csp.html");
    fs.writeFileSync(
      cspHtmlPath,
      `<!doctype html><html><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'; connect-src https://evil.invalid">
      </head><body style="margin:0;width:640px;height:360px;background:#0a1428;">
        <div id="root" data-composition-id="main" data-start="0" data-duration="0.4" data-width="640" data-height="360" data-fps="30"></div>
        <script>window.__timelines = { main: { duration: () => 0.4, seek: () => {} } };</script>
      </body></html>`
    );
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [cspHtmlPath] });
    const openCspRes = await studioWindow.webContents.executeJavaScript(`window.mfStudio.openCompositionDialog()`);
    assert.equal(openCspRes.ok, true);
    const hasCspWarning = openCspRes.session.preflight.warnings.some((w) => w.code === "AUTHOR_CSP_META_OVERRIDDEN");
    assert.equal(hasCspWarning, true, "AUTHOR_CSP_META_OVERRIDDEN warning must be emitted in preflight");
    await sleep(150);
    const depUiText = await studioWindow.webContents.executeJavaScript(
      `document.getElementById("listDependencies").textContent`
    );
    assert.ok(depUiText.includes("AUTHOR_CSP_META_OVERRIDDEN"), "Dependencies UI must display visible author CSP override warning");

    const cspSession = previewManager.getActiveSession();
    const evalBlockedInPreview = await cspSession.view.webContents.executeJavaScript(
      `(() => { try { eval("1+1"); return false; } catch (e) { return true; } })()`
    );
    assert.equal(evalBlockedInPreview, true, "'unsafe-eval' MUST remain blocked despite author meta CSP");
    const extFetchBlockedInPreview = await cspSession.view.webContents.executeJavaScript(
      `fetch("https://evil.invalid/test.json").then(() => false).catch(() => true)`
    );
    assert.equal(extFetchBlockedInPreview, true, "External fetch MUST remain blocked despite author meta CSP");
    report.tests.e2e6CustomCspWarningAndOverride = {
      passed: true,
      warningVisibleInUi: true,
      evalBlocked: evalBlockedInPreview,
      externalFetchBlocked: extFetchBlockedInPreview,
    };

    // ------------------------------------------------------------------
    // E2E-7: Three.js 0.187.0 + GLTFLoader.parse() Real Binary GLB +
    //        Preview/Export Visual Parity + Render Ready Evidence Gate
    // ------------------------------------------------------------------
    console.log("[Sprint9] E2E-7: GLTFLoader 0.187.0 Real GLB Parse + Preview/Export Parity");
    const gltfFixtureRoot = path.join(repoRoot, "tests", "fixtures", "three-0.187.0-gltf");
    let cdnHits = 0;
    const mockGltfCdn = http.createServer((req, res) => {
      cdnHits += 1;
      const cleanRel = decodeURIComponent((req.url ?? "/").split("?")[0]).replace(/^\/+/, "");
      const candidate = path.resolve(gltfFixtureRoot, ...cleanRel.split("/"));
      if (!candidate.startsWith(gltfFixtureRoot) || !fs.existsSync(candidate)) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.end(fs.readFileSync(candidate));
    });
    await new Promise((resolve) => mockGltfCdn.listen(0, "127.0.0.1", resolve));
    const cdnPort = mockGltfCdn.address().port;
    const cdnBase = `http://127.0.0.1:${cdnPort}`;

    controller.setOnDemandResolverTestOverride({
      allowLocalHttpForTest: true,
      overrideSourceUrlsForTest: {
        "examples/jsm/loaders/GLTFLoader.js": [`${cdnBase}/examples/jsm/loaders/GLTFLoader.js`],
        "examples/jsm/utils/BufferGeometryUtils.js": [`${cdnBase}/examples/jsm/utils/BufferGeometryUtils.js`],
        "examples/jsm/utils/SkeletonUtils.js": [`${cdnBase}/examples/jsm/utils/SkeletonUtils.js`],
      },
    });

    try {
      const gltfCompDir = path.join(workRoot, "e2e7-three-gltf-orig");
      fs.mkdirSync(path.join(gltfCompDir, "models"), { recursive: true });
      fs.writeFileSync(path.join(gltfCompDir, "models", "triangle.glb"), buildMinimalGlbBoxBuffer());
      const gltfHtmlPath = path.join(gltfCompDir, "gltf-scene.html");
      fs.writeFileSync(
        gltfHtmlPath,
        `<!doctype html><html><head><meta charset="utf-8">
          <script type="importmap">
            {
              "imports": {
                "three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.min.js",
                "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/"
              }
            }
          </script>
        </head><body style="margin:0;width:640px;height:360px;background:#09111f;overflow:hidden;">
          <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30" style="width:640px;height:360px;"></div>
          <script type="module">
            import * as THREE from "three";
            import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

            const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
            renderer.setSize(640, 360, false);
            document.getElementById("root").appendChild(renderer.domElement);

            const scene = new THREE.Scene();
            scene.background = new THREE.Color(0x09111f);
            scene.add(new THREE.AmbientLight(0xffffff, 1.0));
            const camera = new THREE.OrthographicCamera(-2, 2, 1.125, -1.125, 0.1, 10);
            camera.position.z = 5;

            const loader = new GLTFLoader();
            const gltfReady = fetch("./models/triangle.glb")
              .then((r) => r.arrayBuffer())
              .then((ab) => new Promise((resolve, reject) => loader.parse(ab, "", resolve, reject)))
              .then((gltf) => {
                let meshCount = 0;
                let vertexCount = 0;
                let hasMaterial = false;
                gltf.scene.traverse((obj) => {
                  if (obj.isMesh) {
                    meshCount += 1;
                    if (obj.geometry?.attributes?.position) {
                      vertexCount += obj.geometry.attributes.position.count;
                    }
                    if (obj.material) hasMaterial = true;
                  }
                });
                if (meshCount < 1 || vertexCount < 3 || !hasMaterial) {
                  throw new Error("GLTFLoader.parse did not produce valid scene/mesh/material");
                }
                scene.add(gltf.scene);
                renderer.render(scene, camera);
                window.__gltfTelemetry = { meshCount, vertexCount, hasMaterial };
                return gltf.scene;
              });

            window.__hf = window.__hf || {};
            window.__hf.buildReady = window.__hf.buildReady || {};
            window.__hf.buildReady.gltf = gltfReady;
            window.renderFrame = async (tSec) => {
              const model = await gltfReady;
              model.position.x = -0.8 + Math.min(1, Math.max(0, tSec / 0.5)) * 1.6;
              renderer.render(scene, camera);
            };
            window.__timelines = {
              main: {
                duration: () => 0.5,
                seek: (t) => window.renderFrame(t)
              }
            };
          </script>
        </body></html>`
      );

      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [gltfHtmlPath] });
      const openGltf = await studioWindow.webContents.executeJavaScript(`window.mfStudio.openCompositionDialog()`);
      const gltfFinding = openGltf.dependencyStatus.scan.findings.find((f) => f.rawSpecifier.includes("GLTFLoader"));
      assert.ok(gltfFinding);

      // Step 1: Must enforce consent before any download (0 requests)
      const beforeConsent = await studioWindow.webContents.executeJavaScript(
        `window.mfStudio.previewDependencyResolution("comp-1", ${JSON.stringify(gltfFinding.id)}, false)`
      );
      assert.equal(beforeConsent.ok, false);
      assert.equal(beforeConsent.consentRequired, true);
      assert.equal(cdnHits, 0, "Zero network hits permitted before user consent");

      // Step 2: Approve curated on-demand GLTFLoader@0.187.0 & apply
      const approvedGltf = await studioWindow.webContents.executeJavaScript(
        `window.mfStudio.previewDependencyResolution("comp-1", ${JSON.stringify(gltfFinding.id)}, true)`
      );
      assert.equal(approvedGltf.ok, true);
      const applyGltf = await studioWindow.webContents.executeJavaScript(
        `window.mfStudio.applyDependencyResolution(${JSON.stringify(approvedGltf.preview.proposalId)})`
      );
      assert.equal(applyGltf.ok, true);
      assert.equal(cdnHits, 3, "Exactly 3 curated Three.js GLTFLoader files fetched");

      // Step 3: Resolve bundled three@0.187.0 core & mount offline Preview
      const statusAfterAddon = await studioWindow.webContents.executeJavaScript(
        `window.mfStudio.getDependencyStatus("comp-1")`
      );
      const coreGltfFinding = statusAfterAddon.scan.findings.find((f) => f.rawSpecifier.includes("three.module"));
      const prevCore = await studioWindow.webContents.executeJavaScript(
        `window.mfStudio.previewDependencyResolution("comp-1", ${JSON.stringify(coreGltfFinding.id)}, false)`
      );
      const applyCore = await studioWindow.webContents.executeJavaScript(
        `window.mfStudio.applyDependencyResolution(${JSON.stringify(prevCore.preview.proposalId)})`
      );
      assert.equal(applyCore.ok, true);
      assert.equal(applyCore.preflightOk, true);
      assert.equal(applyCore.dependencyStatus.renderReadiness, "preview_available_export_not_verified");

      // Confirm real browser GLTFLoader.parse() telemetry in active WebContentsView
      const gltfSession = previewManager.getActiveSession();
      await sleep(250);
      const parsedModelInfo = await gltfSession.view.webContents.executeJavaScript(`window.__gltfTelemetry`);
      assert.ok(parsedModelInfo && parsedModelInfo.meshCount >= 1 && parsedModelInfo.vertexCount >= 3 && parsedModelInfo.hasMaterial);

      // Step 4: Run automated Preview vs Export parity gate -> Render Ready
      const gltfMp4 = path.join(workRoot, "e2e7-gltf.mp4");
      const gltfExport = await coordinator.render({
        jobId: "s9-gltf-render",
        stageDir: gltfSession.stageDir,
        entryFile: gltfSession.entryFile,
        outputPath: gltfMp4,
        format: "mp4",
        quality: "standard",
        fps: { num: 30, den: 1 },
      });
      assert.equal(gltfExport.execution.result.status, "complete", gltfExport.execution.result.errorMessage || "GLTFLoader export failed");

      const gltfParity = await measurePreviewVsExportParity(
        "threejs-gltfloader",
        previewManager,
        gltfSession,
        gltfMp4,
        0.5
      );
      report.parityEvidence.threeJsGltfLoader = gltfParity;
      assert.equal(gltfParity.gateStatus, "PASS", `GLTFLoader parity failed: ${gltfParity.reason}`);

      const verifiedGltf = await studioWindow.webContents.executeJavaScript(
        `window.mfStudio.runWebGlParityVerification("comp-1")`
      );
      assert.equal(verifiedGltf.ok, true, verifiedGltf.error || "GLTFLoader automated parity verification failed");
      assert.equal(verifiedGltf.dependencyStatus.renderReadiness, "render_ready");

      // Step 5: PixiJS ESM Compatibility Guard E2E -> unsupported_for_export & NEVER render_ready
      const pixiEsmDir = path.join(workRoot, "e2e7-pixi-esm");
      fs.mkdirSync(pixiEsmDir, { recursive: true });
      fs.writeFileSync(path.join(pixiEsmDir, "pixi.min.mjs"), `export const Application = class {};`);
      const pixiEsmHtml = path.join(pixiEsmDir, "pixi-esm.html");
      fs.writeFileSync(
        pixiEsmHtml,
        `<!doctype html><html><head><script type="importmap">{"imports":{"pixi.js":"./pixi.min.mjs"}}</script></head><body><script type="module">import * as PIXI from "pixi.js"; window.__timelines={main:{duration:()=>0.4,seek:()=>{}}}</script></body></html>`
      );
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [pixiEsmHtml] });
      const openPixiEsm = await studioWindow.webContents.executeJavaScript(`window.mfStudio.openCompositionDialog()`);
      assert.equal(openPixiEsm.ok, true);
      const pixiEsmStatus = await studioWindow.webContents.executeJavaScript(
        `window.mfStudio.getDependencyStatus("comp-1")`
      );
      assert.equal(pixiEsmStatus.renderReadiness, "unsupported_for_export");
      const verifyPixiEsm = await studioWindow.webContents.executeJavaScript(
        `window.mfStudio.runWebGlParityVerification("comp-1")`
      );
      assert.equal(verifyPixiEsm.ok, false);
      assert.notEqual(verifyPixiEsm.dependencyStatus.renderReadiness, "render_ready");

      report.tests.e2e7GltfLoaderAndPixiEsmGuard = {
        passed: true,
        parsedModelInfo,
        gateStatus: gltfParity.gateStatus,
        pixiEsmReadiness: pixiEsmStatus.renderReadiness,
      };
    } finally {
      controller.setOnDemandResolverTestOverride(null);
      mockGltfCdn.close();
    }

    // ------------------------------------------------------------------
    // E2E-8: Staged Resolve UX, Failed Parity Reason, & TopBar Saved/Unsaved
    // ------------------------------------------------------------------
    console.log("[Sprint9] E2E-8: Staged Resolve UX, Failed Parity UI, & TopBar Saved/Unsaved");
    const uxDir = path.join(workRoot, "e2e8-ux-orig");
    fs.mkdirSync(uxDir, { recursive: true });
    const uxHtmlPath = path.join(uxDir, "anime-ux.html");
    fs.writeFileSync(
      uxHtmlPath,
      `<!doctype html><html><head><meta charset="utf-8"><script src="https://cdn.jsdelivr.net/npm/animejs@3.2.2/lib/anime.min.js"></script></head><body style="margin:0;width:640px;height:360px;"><div data-composition-id="main" data-start="0" data-duration="1" data-width="640" data-height="360" data-fps="30"><div id="b" style="width:60px;height:60px;background:#38bdf8;"></div></div><script>const tl=window.anime.timeline({autoplay:false});tl.add({targets:"#b",translateX:[0,300],duration:1000});window.__timelines={main:{duration:()=>1,seek:(t)=>tl.seek(t*1000)}};</script></body></html>`
    );
    const uxOrigBefore = fs.readFileSync(uxHtmlPath, "utf8");
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [uxHtmlPath] });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnOpenHtml").click()`);
    await sleep(500);

    const step1Ui = await studioWindow.webContents.executeJavaScript(`({
      chipProject: document.getElementById("chipProjectStatus").textContent,
      chipSource: document.getElementById("chipSourceMode").textContent,
      guideTitle: document.getElementById("lblDepWorkflowTitle").textContent,
    })`);
    assert.match(step1Ui.chipProject, /Unsaved Project/);
    assert.match(step1Ui.guideTitle, /Langkah 1/);

    // Click Resolve Offline -> Langkah 3 review shown, original HTML still unmodified!
    await studioWindow.webContents.executeJavaScript(`document.querySelector("#listDependencies button.primary").click()`);
    await sleep(500);
    assert.equal(fs.readFileSync(uxHtmlPath, "utf8"), uxOrigBefore, "Resolve preview MUST NOT modify original HTML");
    const step3Ui = await studioWindow.webContents.executeJavaScript(`({
      guideTitle: document.getElementById("lblDepWorkflowTitle").textContent,
      diffOpen: !document.getElementById("codeDiffDrawer").classList.contains("hidden"),
      reviewBtnVisible: !document.getElementById("depWorkflowActions").classList.contains("hidden"),
    })`);
    assert.match(step3Ui.guideTitle, /Langkah 3/);
    assert.equal(step3Ui.diffOpen, true);
    assert.equal(step3Ui.reviewBtnVisible, true);

    // Explicit Confirm Apply -> Langkah 4 + Unsaved Changes + Working Copy (Modified)
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnConfirmApplyDiff").click()`);
    await sleep(700);
    assert.equal(fs.readFileSync(uxHtmlPath, "utf8"), uxOrigBefore, "Apply MUST NOT modify original HTML");
    const step4Ui = await studioWindow.webContents.executeJavaScript(`({
      guideTitle: document.getElementById("lblDepWorkflowTitle").textContent,
      chipProject: document.getElementById("chipProjectStatus").textContent,
      chipClass: document.getElementById("chipProjectStatus").className,
      chipSource: document.getElementById("chipSourceMode").textContent,
      fpsVal: document.getElementById("selExportFps").value,
      renderBtnDisabled: document.getElementById("btnRender").disabled,
    })`);
    assert.match(step4Ui.guideTitle, /Langkah 4/);
    assert.match(step4Ui.chipProject, /Unsaved Changes/);
    assert.match(step4Ui.chipClass, /\bwarn\b/);
    assert.match(step4Ui.chipSource, /Working Copy \(Modified\)/);
    assert.equal(step4Ui.fpsVal, "source");
    assert.equal(step4Ui.renderBtnDisabled, false);

    // Save As .mfproj -> Saved chip -> mutate preset -> Unsaved Changes -> Reopen -> Saved & Source consistent
    const uxMfproj = path.join(workRoot, "e2e8-ux.mfproj");
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: uxMfproj });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnSaveProjectAs").click()`);
    await sleep(500);
    const savedChip = await studioWindow.webContents.executeJavaScript(`({
      text: document.getElementById("chipProjectStatus").textContent,
      cls: document.getElementById("chipProjectStatus").className,
    })`);
    assert.match(savedChip.text, /✓ Saved/);
    assert.match(savedChip.cls, /\bok\b/);

    await studioWindow.webContents.executeJavaScript(`(() => {
      const q = document.getElementById("selQuality");
      q.value = "high";
      q.dispatchEvent(new Event("change"));
    })()`);
    await sleep(400);
    const mutatedChip = await studioWindow.webContents.executeJavaScript(`document.getElementById("chipProjectStatus").textContent`);
    assert.match(mutatedChip, /Unsaved Changes/);

    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnSaveProject").click()`);
    await sleep(500);
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [uxMfproj] });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnOpenProject").click()`);
    await sleep(600);
    const reopenedChip = await studioWindow.webContents.executeJavaScript(`({
      project: document.getElementById("chipProjectStatus").textContent,
      source: document.getElementById("chipSourceMode").textContent,
    })`);
    assert.match(reopenedChip.project, /✓ Saved/);
    assert.match(reopenedChip.source, /Working Copy \(Modified\)/);

    // Test failed verification persistence in Dependencies card (PixiJS random/mismatched preview vs export frame)
    const badPixiDir = path.join(workRoot, "e2e8-bad-pixi");
    fs.mkdirSync(badPixiDir, { recursive: true });
    const badPixiHtml = path.join(badPixiDir, "bad-pixi.html");
    fs.writeFileSync(
      badPixiHtml,
      `<!doctype html><html><head><meta charset="utf-8"><script src="https://cdn.jsdelivr.net/npm/pixi.js@8.23.0/dist/pixi.min.js"></script></head><body style="margin:0;width:640px;height:360px;background:#0f172a;"><div id="r" data-composition-id="main" data-start="0" data-duration="0.4" data-width="640" data-height="360" data-fps="30"></div><script>const app=new PIXI.Application();const p=app.init({width:640,height:360,backgroundColor:0x0f172a,preference:"webgl",preserveDrawingBuffer:true,autoStart:false}).then(()=>{document.getElementById("r").appendChild(app.canvas);const g=new PIXI.Graphics();app.stage.addChild(g);return g;});window.__timelines={main:{duration:()=>0.4,seek:async(t)=>{const g=await p;g.clear();g.rect(0,0,640,360).fill(navigator.webdriver?0xef4444:0x22d3ee);app.renderer.render(app.stage);}}};</script></body></html>`
    );
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [badPixiHtml] });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnOpenHtml").click()`);
    await sleep(500);
    await studioWindow.webContents.executeJavaScript(`document.querySelector("#listDependencies button.primary").click()`);
    await sleep(500);
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnConfirmApplyDiff").click()`);
    await sleep(700);
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnVerifyExportParity").click()`);
    for (let i = 0; i < 60; i++) {
      await sleep(300);
      const doneFail = await studioWindow.webContents.executeJavaScript(`!document.getElementById("btnVerifyExportParity").disabled && document.getElementById("depParityNote").textContent.includes("Parity Check gagal")`);
      if (doneFail) break;
    }
    const failedUi = await studioWindow.webContents.executeJavaScript(`({
      badge: document.getElementById("depRenderReadinessBadge").textContent,
      title: document.getElementById("lblDepWorkflowTitle").textContent,
      body: document.getElementById("lblDepWorkflowBody").textContent,
      note: document.getElementById("depParityNote").textContent,
    })`);
    assert.equal(failedUi.badge, "Preview Tersedia — Export Belum Diverifikasi");
    assert.match(failedUi.note, /Parity Check gagal:.*PARITY_GATE_FAILED/);
    assert.match(failedUi.title, /Gagal/);

    report.tests.e2e8UxStagedFlowAndTopBar = {
      passed: true,
      failedParityReasonShown: failedUi.note,
      topBarReopened: reopenedChip,
    };

    report.consoleErrorCount = consoleErrors.length;
    console.log("SPRINT9_E2E_REPORT_START");
    console.log(JSON.stringify(report, null, 2));
    console.log("SPRINT9_E2E_REPORT_END");
  } catch (err) {
    console.error("[Sprint9] Caught E2E Error:", err && err.stack ? err.stack : err);
    throw err;
  } finally {
    dialog.showOpenDialog = origShowOpen;
    await controller.dispose();
    await previewManager.disposeActiveSession();
    if (!studioWindow.isDestroyed()) studioWindow.destroy();
  }
}
