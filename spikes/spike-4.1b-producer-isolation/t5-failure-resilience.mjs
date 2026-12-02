import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const pocRoot = path.join(repoRoot, "poc", "hyperframes-spike");
const artifactsDir = path.join(__dirname, "artifacts", "t5");
const C0_BIN =
  "C:\\Users\\User\\.cache\\hyperframes\\chrome\\chrome-headless-shell\\win64-158.0.8127.36\\chrome-headless-shell-win64\\chrome-headless-shell.exe";

const FPS = 30;

function writeFailureStage(stageDir, htmlBody) {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(path.join(pocRoot, "assets", "gsap.min.js"), path.join(stageDir, "assets", "gsap.min.js"));
  fs.writeFileSync(path.join(stageDir, "index.html"), htmlBody);
}

/**
 * Host-Side Asset & Offline Font Preflight Watchdog (MF Motion Gen internal guard,
 * distinct from Producer executeRenderJob public options which omit failClosedFontFetch).
 */
function runHostSideAssetAndFontPreflight(stageDir, html) {
  const missingLocalAssets = [];
  const externalFontRefs = [];
  const srcMatches = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/gi)];
  for (const m of srcMatches) {
    const ref = m[1];
    if (/^https?:\/\/fonts\.(?:googleapis|gstatic)\.com/i.test(ref)) {
      externalFontRefs.push(ref);
    } else if (!/^https?:\/\//i.test(ref) && !ref.startsWith("data:")) {
      const resolved = path.resolve(stageDir, ref);
      if (!fs.existsSync(resolved)) {
        missingLocalAssets.push(ref);
      }
    }
  }
  const importFontMatches = [...html.matchAll(/@import\s+url\(["']?([^)"']+)["']?\)/gi)];
  for (const m of importFontMatches) {
    externalFontRefs.push(m[1]);
  }
  return {
    ok: missingLocalAssets.length === 0 && externalFontRefs.length === 0,
    missingLocalAssets,
    externalFontRefs,
  };
}

async function runForEngine(engineVer) {
  const outDir = path.join(artifactsDir, `v${engineVer}`);
  fs.mkdirSync(outDir, { recursive: true });
  const engineRoot = path.join(__dirname, "engines", `v${engineVer}`, "node_modules");
  const enginePkg = await import(pathToFileURL(path.join(engineRoot, "@hyperframes/engine/dist/index.js")).href);
  const producerPkg = await import(pathToFileURL(path.join(engineRoot, "@hyperframes/producer/dist/index.js")).href);

  const report = {
    engineVersion: engineVer,
    verifiedPublicExports: {
      CaptureFailure: typeof enginePkg.CaptureFailure,
      classifyCaptureFailure: typeof enginePkg.classifyCaptureFailure,
      isFatalCaptureFailure: typeof enginePkg.isFatalCaptureFailure,
      RenderCancelledError: typeof producerPkg.RenderCancelledError,
      RenderQualityError: typeof producerPkg.RenderQualityError,
    },
    tests: {},
  };

  // 1. Missing Local Image (strictness: "strict" vs "best-effort")
  const imgStage = path.join(outDir, "stage_missing_img");
  const imgHtml = `<!DOCTYPE html><html><head><script src="./assets/gsap.min.js"></script></head>
    <body>
      <div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="640" data-height="360" data-fps="30">
        <img id="broken" src="./does_not_exist_12345.png" />
      </div>
      <script>window.__timelines = { main: gsap.timeline({ paused: true }).to("#broken", { opacity: 1, duration: 2 }) };</script>
    </body></html>`;
  writeFailureStage(imgStage, imgHtml);

  for (const strictness of ["strict", "best-effort"]) {
    const outFile = path.join(outDir, `missing_img_${strictness}.mp4`);
    const prodCfg = enginePkg.resolveConfig({ chromePath: C0_BIN, useDrawElement: false, enableBrowserPool: false });
    const job = producerPkg.createRenderJob({
      fps: { num: FPS, den: 1 },
      format: "mp4",
      quality: "draft",
      strictness,
      entryFile: "index.html",
      producerConfig: prodCfg,
    });
    try {
      await producerPkg.executeRenderJob(job, imgStage, outFile);
      report.tests[`missingImage_${strictness}`] = {
        threw: false,
        outcome: job.outcome,
        warnings: job.warnings,
        fileExists: fs.existsSync(outFile),
      };
    } catch (err) {
      const classified = enginePkg.classifyCaptureFailure(err);
      report.tests[`missingImage_${strictness}`] = {
        threw: true,
        errorName: err?.name,
        isRenderQualityError: err instanceof producerPkg.RenderQualityError,
        isCaptureFailure: err instanceof enginePkg.CaptureFailure,
        classifiedKind: classified.kind,
        isFatal: enginePkg.isFatalCaptureFailure(classified),
        message: err?.message?.slice(0, 300),
        jobOutcome: job.outcome,
        jobFailedStage: job.failedStage,
        warnings: job.warnings,
      };
    }
  }

  // 2. Offline Font Failure: In-process Producer behavior vs Host-Side Preflight Watchdog
  const fontStage = path.join(outDir, "stage_offline_font");
  const fontHtml = `<!DOCTYPE html><html><head>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=MissingOfflineFontTest123&display=swap" />
    <script src="./assets/gsap.min.js"></script>
    </head>
    <body style="font-family: 'MissingOfflineFontTest123', sans-serif;">
      <div id="root" data-composition-id="main" data-start="0" data-duration="1.5" data-width="640" data-height="360" data-fps="30">
        <div id="txt" style="color:#fff;font-size:32px;">FONT TEST</div>
      </div>
      <script>window.__timelines = { main: gsap.timeline({ paused: true }).to("#txt", { x: 50, duration: 1.5 }) };</script>
    </body></html>`;
  writeFailureStage(fontStage, fontHtml);

  const hostPreflightResult = runHostSideAssetAndFontPreflight(fontStage, fontHtml);
  const fontOutFile = path.join(outDir, "offline_font_default_producer.mp4");
  const fontJob = producerPkg.createRenderJob({
    fps: { num: FPS, den: 1 },
    format: "mp4",
    quality: "draft",
    strictness: "strict",
    entryFile: "index.html",
    producerConfig: enginePkg.resolveConfig({ chromePath: C0_BIN, useDrawElement: false, enableBrowserPool: false }),
  });
  try {
    await producerPkg.executeRenderJob(fontJob, fontStage, fontOutFile);
    report.tests.offlineFont_inProcessDefaultProducer = {
      threw: false,
      note: "In-process executeRenderJob omits failClosedFontFetch from RenderConfig; falls back to system font even under strictness=strict",
      outcome: fontJob.outcome,
      warnings: fontJob.warnings,
    };
  } catch (err) {
    report.tests.offlineFont_inProcessDefaultProducer = {
      threw: true,
      errorName: err?.name,
      message: err?.message?.slice(0, 300),
      warnings: fontJob.warnings,
    };
  }
  report.tests.offlineFont_hostSidePreflightWatchdog = {
    label: "HOST_SIDE_PREFLIGHT_WATCHDOG",
    blockedBeforeRender: !hostPreflightResult.ok,
    ...hostPreflightResult,
  };

  // 3. Timeout Budget: RenderConfig.maxRenderMs exceeded vs Host-Side Watchdog
  const slowStage = path.join(outDir, "stage_timeout");
  const slowHtml = `<!DOCTYPE html><html><head><script src="./assets/gsap.min.js"></script></head>
    <body>
      <div id="root" data-composition-id="main" data-start="0" data-duration="5" data-width="1280" data-height="720" data-fps="30">
        <div id="bx" style="width:100px;height:100px;background:#0f0;"></div>
      </div>
      <script>window.__timelines = { main: gsap.timeline({ paused: true }).to("#bx", { x: 400, duration: 5 }) };</script>
    </body></html>`;
  writeFailureStage(slowStage, slowHtml);

  const timeoutOut = path.join(outDir, "timeout_maxRenderMs.mp4");
  const timeoutJob = producerPkg.createRenderJob({
    fps: { num: FPS, den: 1 },
    format: "mp4",
    quality: "draft",
    maxRenderMs: 500, // 500ms budget deliberately smaller than 150-frame render
    entryFile: "index.html",
    producerConfig: enginePkg.resolveConfig({ chromePath: C0_BIN, useDrawElement: false, enableBrowserPool: false }),
  });
  const t0Timeout = Date.now();
  try {
    await producerPkg.executeRenderJob(timeoutJob, slowStage, timeoutOut);
    report.tests.maxRenderMsExceeded = { threw: false, elapsedMs: Date.now() - t0Timeout, outcome: timeoutJob.outcome };
  } catch (err) {
    const classified = enginePkg.classifyCaptureFailure(err);
    report.tests.maxRenderMsExceeded = {
      threw: true,
      elapsedMs: Date.now() - t0Timeout,
      errorName: err?.name,
      classifiedKind: classified.kind,
      isFatal: enginePkg.isFatalCaptureFailure(classified),
      failedStage: timeoutJob.failedStage,
      message: err?.message?.slice(0, 300),
    };
  }

  return report;
}

async function main() {
  const r84 = await runForEngine("0.9.84");
  const r93 = await runForEngine("0.9.93");
  fs.mkdirSync(artifactsDir, { recursive: true });
  const out = { v0_9_84: r84, v0_9_93: r93 };
  fs.writeFileSync(path.join(artifactsDir, "t5_failure_report.json"), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => {
  console.error("4.1B T5 FAILED:", err);
  process.exit(1);
});
