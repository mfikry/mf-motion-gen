import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { dialog, nativeImage } from "electron";
import { getFfprobeBinary } from "@hyperframes/engine";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";
import { RenderWorkerHost } from "../../dist/main/render/renderWorkerHost.js";
import { RenderQueueManager } from "../../dist/main/render/renderQueueManager.js";
import { RenderLogStore } from "../../dist/main/logging/renderLogStore.js";
import { queryMediaAndWorkerProcesses } from "../../dist/main/render/windowsProcessTree.js";
import { purgeSessionDirectorySync } from "../../dist/main/import/sessionFsUtils.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ARTIFACT_DIR = "C:\\Users\\User\\.gemini\\antigravity\\brain\\d9596c59-8707-4d68-aa6a-81681f1dd4a2";

function ffprobeJson(filePath) {
  const ffprobe = getFfprobeBinary();
  const stdout = execFileSync(
    ffprobe,
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", filePath],
    { encoding: "utf8" }
  );
  return JSON.parse(stdout);
}

function sampleNativeImageRgba(img, xNorm, yNorm) {
  const { width, height } = img.getSize();
  const buf = img.toBitmap(); // BGRA on Windows/Chromium
  const px = Math.max(0, Math.min(width - 1, Math.floor(width * xNorm)));
  const py = Math.max(0, Math.min(height - 1, Math.floor(height * yNorm)));
  const idx = (py * width + px) * 4;
  return {
    b: buf[idx],
    g: buf[idx + 1],
    r: buf[idx + 2],
    a: buf[idx + 3],
    width,
    height,
  };
}

async function safeCaptureView(webContents) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await webContents.capturePage();
    } catch (err) {
      if (attempt === 3) throw err;
      await sleep(250);
    }
  }
}

async function compositeStudioAndPreviewScreenshot(studioWindow, previewManager, outFilePath) {
  const winImg = await studioWindow.webContents.capturePage();
  const activeSession = previewManager.getActiveSession();
  if (!activeSession) {
    fs.writeFileSync(outFilePath, winImg.toPNG());
    return;
  }
  const viewImg = await safeCaptureView(activeSession.view.webContents);
  const bounds = activeSession.view.getBounds();
  const winSize = winImg.getSize();
  const viewSize = viewImg.getSize();
  const dipSize = await studioWindow.webContents.executeJavaScript(
    `({ w: window.innerWidth, h: window.innerHeight })`
  );
  const scaleX = winSize.width / Math.max(1, dipSize.w);
  const scaleY = winSize.height / Math.max(1, dipSize.h);
  const destX = Math.round(bounds.x * scaleX);
  const destY = Math.round(bounds.y * scaleY);
  const destW = Math.max(1, Math.round(bounds.width * scaleX));
  const destH = Math.max(1, Math.round(bounds.height * scaleY));

  const outBuf = Buffer.from(winImg.toBitmap());
  const childBuf = viewImg.toBitmap();
  for (let y = 0; y < destH; y++) {
    const wy = destY + y;
    if (wy < 0 || wy >= winSize.height) continue;
    const sy = Math.min(viewSize.height - 1, Math.floor((y * viewSize.height) / destH));
    for (let x = 0; x < destW; x++) {
      const wx = destX + x;
      if (wx < 0 || wx >= winSize.width) continue;
      const sx = Math.min(viewSize.width - 1, Math.floor((x * viewSize.width) / destW));
      const srcIdx = (sy * viewSize.width + sx) * 4;
      const dstIdx = (wy * winSize.width + wx) * 4;
      outBuf[dstIdx] = childBuf[srcIdx];
      outBuf[dstIdx + 1] = childBuf[srcIdx + 1];
      outBuf[dstIdx + 2] = childBuf[srcIdx + 2];
      outBuf[dstIdx + 3] = 255;
    }
  }

  const merged = nativeImage.createFromBitmap(outBuf, {
    width: winSize.width,
    height: winSize.height,
  });
  fs.writeFileSync(outFilePath, merged.toPNG());
}

function build4KCornerCompositionHtml(title = "4K Corner Parity Check") {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 3840px;
    height: 2160px;
    overflow: hidden;
    background: #0f172a;
    font-family: Segoe UI, sans-serif;
  }
  #stage {
    position: relative;
    width: 3840px;
    height: 2160px;
    border: 28px solid #f8fafc;
    background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%);
  }
  .corner {
    position: absolute;
    width: 360px;
    height: 360px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 96px;
    font-weight: 800;
    color: #020617;
  }
  #tl { top: 0; left: 0; background: #ef4444; }
  #tr { top: 0; right: 0; background: #22c55e; }
  #bl { bottom: 0; left: 0; background: #3b82f6; }
  #br { bottom: 0; right: 0; background: #eab308; }
  #center {
    position: absolute;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    padding: 48px 88px;
    background: #06b6d4;
    color: #020617;
    font-size: 96px;
    font-weight: 800;
    border-radius: 28px;
  }
</style>
</head>
<body>
<div data-composition-id="main" data-start="0" data-duration="0.2" data-width="3840" data-height="2160" data-fps="30">
  <div id="stage">
    <div id="tl" class="corner">TL</div>
    <div id="tr" class="corner">TR</div>
    <div id="bl" class="corner">BL</div>
    <div id="br" class="corner">BR</div>
    <div id="center">4K 3840x2160</div>
  </div>
</div>
<script>
window.__timelines = {
  main: {
    duration: () => 0.2,
    seek: (t) => {
      document.getElementById("center").style.transform =
        "translate(-50%, -50%) translateX(" + Math.round(t * 200) + "px)";
    }
  }
};
</script>
</body>
</html>`;
}

function buildSizedHtml({ title, width, height, fps = 30, duration = 0.25, color = "#38bdf8" }) {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>${title}</title>
<style>
  html, body { margin: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: #0b1120; }
  #box { position: absolute; left: 0; top: 0; width: 100%; height: 100%; border: 16px solid #f8fafc; box-sizing: border-box; background: radial-gradient(circle, ${color} 0%, #0b1120 75%); }
  #marker { position: absolute; right: 24px; bottom: 24px; width: 96px; height: 96px; background: #eab308; }
</style>
</head>
<body>
<div data-composition-id="main" data-start="0" data-duration="${duration}" data-width="${width}" data-height="${height}" data-fps="${fps}">
  <div id="box"><div id="marker"></div></div>
</div>
<script>
window.__timelines = {
  main: {
    duration: () => ${duration},
    seek: (t) => {
      document.getElementById("marker").style.opacity = String(0.5 + t);
    }
  }
};
</script>
</body>
</html>`;
}

function buildFailingRuntimeHtml(title) {
  // Valid offline preflight, fails deterministically in RenderWorker via PlanValidationError (duration > MAX_RENDER_DURATION_SECONDS).
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>${title}</title></head>
<body>
<div data-composition-id="main" data-start="0" data-duration="999999" data-width="640" data-height="360" data-fps="30">
  <div id="box" style="width:80px;height:80px;background:#f43f5e;">${title}</div>
</div>
<script>
window.__timelines = {
  main: {
    duration: () => 999999,
    seek: () => {}
  }
};
</script>
</body>
</html>`;
}

function buildPageInfiniteLoopHtml(title) {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>${title}</title></head>
<body>
<div data-composition-id="main" data-start="0" data-duration="0.2" data-width="640" data-height="360" data-fps="30">
  <div id="box" style="width:100px;height:100px;background:#ef4444;"></div>
</div>
<script>
window.__timelines = {
  main: {
    duration: () => 0.2,
    seek: () => {}
  }
};
setTimeout(() => {
  while (true) {}
}, 50);
</script>
</body>
</html>`;
}

export async function runElectronVerification({ BrowserWindow, RenderCoordinator }) {
  const repoRoot = process.cwd();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-e2e-stab-"));
  const studioHtmlPath = path.join(repoRoot, "src", "renderer", "index.html");
  const studioOrigin = pathToFileURL(studioHtmlPath).href;

  const studioWindow = new BrowserWindow({
    width: 1440,
    height: 900,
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

  const previewManager = new PreviewContainerManager(() => {});
  previewManager.attachHostWindow(studioWindow);
  const coordinator = new RenderCoordinator();
  const controller = registerStudioIpcHandlers(
    studioWindow,
    studioOrigin,
    previewManager,
    coordinator
  );

  const origShowOpenDialog = dialog.showOpenDialog;
  const origShowSaveDialog = dialog.showSaveDialog;
  const report = {
    partC_4kPreviewScaling: {},
    partB_renderLogLifecycle: {},
    partAD_workerWatchdogAndStages: {},
  };

  try {
    await studioWindow.loadFile(studioHtmlPath);
    await sleep(350);

    const openHtmlViaUi = async (filePath) => {
      const origMsgBox = dialog.showMessageBox;
      const hadSession = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState().sessionId`);
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
      dialog.showMessageBox = async () => ({ response: 0 });
      try {
        await studioWindow.webContents.executeJavaScript(`document.getElementById("btnOpenHtml").click()`);
        for (let i = 0; i < 40; i++) {
          await sleep(100);
          const st = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState()`);
          if (st.sessionId && st.sessionId !== hadSession) return st.sessionId;
        }
        throw new Error("Timed out opening HTML via UI");
      } finally {
        dialog.showMessageBox = origMsgBox;
      }
    };

    // =========================================================================
    // PART C — 4K (3840x2160) Preview Fit Scaling across compact & standard windows
    // =========================================================================
    const html4kPath = path.join(workDir, "comp-4k.html");
    fs.writeFileSync(html4kPath, build4KCornerCompositionHtml("4K-Test-Comp"), "utf8");

    await openHtmlViaUi(html4kPath);

    const resizeAndVerify4KFit = async (winW, winH, screenshotName) => {
      console.log(`[E2E] resizeAndVerify4KFit(${winW}, ${winH}) start`);
      studioWindow.setContentSize(winW, winH);
      await sleep(350);
      await studioWindow.webContents.executeJavaScript(`window.dispatchEvent(new Event("resize"))`);
      await sleep(350);

      const uiState = await studioWindow.webContents.executeJavaScript(`(() => {
        const st = document.getElementById("viewportStage").getBoundingClientRect();
        return {
          stageRect: { width: Math.round(st.width), height: Math.round(st.height) },
          scaleLabel: document.getElementById("lblViewportScale").textContent
        };
      })()`);
      const sess = previewManager.getActiveSession();
      assert.ok(sess);
      if (typeof sess.view.webContents.setBackgroundThrottling === "function") {
        sess.view.webContents.setBackgroundThrottling(false);
      }
      await sess.view.webContents.executeJavaScript(
        `new Promise((r) => { setTimeout(r, 80); requestAnimationFrame(() => requestAnimationFrame(r)); })`
      );
      await sleep(100);
      const bounds = sess.view.getBounds();
      const expectedScale = Math.min(uiState.stageRect.width / 3840, uiState.stageRect.height / 2160);
      console.log(`[E2E] 4K state`, { winW, winH, stageRect: uiState.stageRect, bounds, scaleLabel: uiState.scaleLabel, expectedScale });
      assert.ok(
        Math.abs(bounds.width / 3840 - bounds.height / 2160) < 0.02,
        `Aspect ratio mismatch at ${winW}x${winH}: bounds=${JSON.stringify(bounds)}`
      );
      assert.ok(
        bounds.width <= uiState.stageRect.width + 1 && bounds.height <= uiState.stageRect.height + 1,
        `Bounds must fit inside stage at ${winW}x${winH}`
      );
      assert.match(uiState.scaleLabel, /^Fit \(\d+%\)$/);

      const cap = await safeCaptureView(sess.view.webContents);
      const tl = sampleNativeImageRgba(cap, 0.04, 0.04);
      const tr = sampleNativeImageRgba(cap, 0.96, 0.04);
      const bl = sampleNativeImageRgba(cap, 0.04, 0.96);
      const br = sampleNativeImageRgba(cap, 0.96, 0.96);

      assert.ok(tl.r > 180 && tl.g < 100 && tl.b < 100, `TL red missing at ${winW}x${winH}: ${JSON.stringify(tl)}`);
      assert.ok(tr.g > 150 && tr.r < 100 && tr.b < 100, `TR green missing at ${winW}x${winH}: ${JSON.stringify(tr)}`);
      assert.ok(bl.b > 180 && bl.r < 100 && bl.g < 160, `BL blue missing at ${winW}x${winH}: ${JSON.stringify(bl)}`);
      assert.ok(br.r > 180 && br.g > 140 && br.b < 80, `BR yellow missing at ${winW}x${winH}: ${JSON.stringify(br)}`);

      if (screenshotName && fs.existsSync(ARTIFACT_DIR)) {
        await compositeStudioAndPreviewScreenshot(
          studioWindow,
          previewManager,
          path.join(ARTIFACT_DIR, screenshotName)
        );
      }

      return { winW, winH, stageRect: uiState.stageRect, bounds, expectedScale: Number(expectedScale.toFixed(4)), scaleLabel: uiState.scaleLabel, corners: { tl, tr, bl, br } };
    };

    const fit1100 = await resizeAndVerify4KFit(1100, 760, "stabilization_4k_fit_1100x760.png");
    const fit1440 = await resizeAndVerify4KFit(1440, 900, "stabilization_4k_fit_1440x900.png");
    const fit1920 = await resizeAndVerify4KFit(1920, 1080, null);

    // Switch Fit -> 50% -> 100% -> 200% -> Fit without cropping on return to Fit (at 1100x760 sub-25% Fit)
    studioWindow.setContentSize(1100, 760);
    await sleep(300);
    await studioWindow.webContents.executeJavaScript(`window.dispatchEvent(new Event("resize"))`);
    await sleep(300);
    for (const mode of ["50", "100", "200", "fit"]) {
      await studioWindow.webContents.executeJavaScript(
        `document.querySelector('[data-scale="${mode}"]')?.click()`
      );
      await sleep(300);
    }
    await previewManager
      .getActiveSession()
      .view.webContents.executeJavaScript(
        `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 250))))`
      );
    const afterModeCycleCap = await safeCaptureView(previewManager.getActiveSession().view.webContents);
    const brAfterCycle = sampleNativeImageRgba(afterModeCycleCap, 0.96, 0.96);
    if (!(brAfterCycle.r > 180 && brAfterCycle.g > 140 && brAfterCycle.b < 80)) {
      const domDebug = await previewManager.getActiveSession().view.webContents.executeJavaScript(`({
        innerW: window.innerWidth, innerH: window.innerHeight, scrollX: window.scrollX, scrollY: window.scrollY,
        brRect: document.getElementById("br").getBoundingClientRect().toJSON()
      })`);
      throw new Error("BR yellow after mode cycle missing: " + JSON.stringify({ brAfterCycle, domDebug, bounds: previewManager.getActiveSession().view.getBounds(), zoom: previewManager.getActiveSession().view.webContents.getZoomFactor() }));
    }

    // Verify 1080x1920 portrait and 1080x1080 square Fit
    const portraitPath = path.join(workDir, "comp-portrait.html");
    fs.writeFileSync(portraitPath, buildSizedHtml({ title: "Portrait", width: 1080, height: 1920, color: "#a855f7" }), "utf8");
    await openHtmlViaUi(portraitPath);
    await sleep(350);
    const portCap = await safeCaptureView(previewManager.getActiveSession().view.webContents);
    const portBr = sampleNativeImageRgba(portCap, 0.95, 0.96);
    assert.ok(portBr.r > 180 && portBr.g > 140 && portBr.b < 80, "Portrait BR marker must be unclipped");

    const squarePath = path.join(workDir, "comp-square.html");
    fs.writeFileSync(squarePath, buildSizedHtml({ title: "Square", width: 1080, height: 1080, color: "#10b981" }), "utf8");
    await openHtmlViaUi(squarePath);
    await sleep(300);
    const sqBounds = previewManager.getActiveSession().view.getBounds();
    assert.ok(Math.abs(sqBounds.width - sqBounds.height) <= 2, `Square bounds expected 1:1, got ${JSON.stringify(sqBounds)}`);

    // Verify Preview scaling does NOT alter exported MP4 resolution of 4K composition
    const out4kMp4 = path.join(workDir, "export-4k-fullres.mp4");
    const stage4kDir = path.join(workDir, "stage-4k-export");
    fs.mkdirSync(stage4kDir, { recursive: true });
    fs.writeFileSync(path.join(stage4kDir, "index.html"), build4KCornerCompositionHtml("4K-Export"), "utf8");
    const export4kOutcome = await coordinator.render({
      jobId: "e2e-4k-export-res",
      stageDir: stage4kDir,
      outputPath: out4kMp4,
      format: "mp4",
      quality: "draft",
      fps: { num: 30, den: 1 },
    });
    assert.equal(export4kOutcome.execution.result.status, "complete");
    const probe4k = ffprobeJson(out4kMp4);
    const stream4k = (probe4k.streams || []).find((s) => s.codec_type === "video");
    assert.equal(Number(stream4k.width), 3840);
    assert.equal(Number(stream4k.height), 2160);

    report.partC_4kPreviewScaling = {
      fit1100: { stageRect: fit1100.stageRect, bounds: fit1100.bounds, scaleLabel: fit1100.scaleLabel },
      fit1440: { stageRect: fit1440.stageRect, bounds: fit1440.bounds, scaleLabel: fit1440.scaleLabel },
      fit1920: { stageRect: fit1920.stageRect, bounds: fit1920.bounds, scaleLabel: fit1920.scaleLabel },
      squareBounds: sqBounds,
      exportedVideoResolution: { width: Number(stream4k.width), height: Number(stream4k.height) },
      passed: true,
    };

    // =========================================================================
    // PART B — Render Log Lifecycle & Stale Export Log (Steps 1..12)
    // =========================================================================
    studioWindow.setContentSize(1440, 900);
    await sleep(200);

    const closeSessionViaUi = async () => {
      const origMsgBox = dialog.showMessageBox;
      dialog.showMessageBox = async () => ({ response: 0 });
      try {
        await studioWindow.webContents.executeJavaScript(`document.getElementById("btnCloseSession").click()`);
        for (let i = 0; i < 30; i++) {
          await sleep(100);
          const st = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState()`);
          if (!st.sessionId) return;
        }
      } finally {
        dialog.showMessageBox = origMsgBox;
      }
    };

    const waitLatestJobTerminal = async (minItems) => {
      let lastDiag = null;
      for (let i = 0; i < 160; i++) {
        await sleep(250);
        const st = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState()`);
        const items = st.queueSnapshot?.items || [];
        lastDiag = { count: items.length, newest: items[items.length - 1] ?? null, stage: st.renderStageText };
        if (items.length >= minItems) {
          const newest = items[items.length - 1];
          if (newest.status === "complete" || newest.status === "failed" || newest.status === "cancelled") {
            return { st, newest };
          }
        }
      }
      throw new Error("Timed out waiting for job terminal status: " + JSON.stringify(lastDiag));
    };

    const exportSelectedLogJson = async (destJsonPath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: destJsonPath });
      await studioWindow.webContents.executeJavaScript(`document.getElementById("btnExportJobLog").click()`);
      for (let i = 0; i < 40; i++) {
        await sleep(100);
        if (fs.existsSync(destJsonPath)) {
          return JSON.parse(fs.readFileSync(destJsonPath, "utf8"));
        }
      }
      throw new Error(`Exported log file not created: ${destJsonPath}`);
    };

    const pathA = path.join(workDir, "ai_sim_A_fail.html");
    const pathB = path.join(workDir, "ai_sim_B_fail.html");
    const pathC = path.join(workDir, "ai_sim_C_pass.html");
    fs.writeFileSync(pathA, buildFailingRuntimeHtml("Comp-A-Fail"), "utf8");
    fs.writeFileSync(pathB, buildFailingRuntimeHtml("Comp-B-Fail"), "utf8");
    fs.writeFileSync(
      pathC,
      buildSizedHtml({ title: "Comp-C-Pass", width: 640, height: 360, duration: 0.2, color: "#22c55e" }),
      "utf8"
    );

    // Step 1-2: Open A and trigger Render -> fails
    const sessA = await openHtmlViaUi(pathA);
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnRender").click()`);
    const { newest: jobA } = await waitLatestJobTerminal(1);
    assert.equal(jobA.status, "failed");

    // Step 3: Close Session A -> verify selection cleared & Export disabled (never silently exports stale Job A)
    await closeSessionViaUi();
    await sleep(150);
    const afterCloseA = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState()`);
    assert.equal(afterCloseA.sessionId, null);
    assert.equal(afterCloseA.selectedLogJobId, null, "Closing session must clear active auto-selection");
    assert.equal(afterCloseA.logExportDisabled, true, "Export Log must be disabled when no job selected");

    // Step 4-6: Open B and trigger Render -> fails -> must auto-select Job B & Export Log exports Job B!
    const sessB = await openHtmlViaUi(pathB);
    assert.notEqual(sessB, sessA);
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnRender").click()`);
    const { newest: jobB } = await waitLatestJobTerminal(2);
    assert.equal(jobB.status, "failed");
    await sleep(250);

    const stateAfterB = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState()`);
    assert.equal(stateAfterB.selectedLogJobId, jobB.jobId, "Inspector must auto-follow newest Job B");
    assert.ok(stateAfterB.logIdentityText.includes(jobB.jobId));
    assert.ok(stateAfterB.logIdentityText.includes(sessB));

    const exportedB = await exportSelectedLogJson(path.join(workDir, "exported-job-B.json"));
    assert.equal(exportedB.jobLog.jobId, jobB.jobId, "Export Log must contain Job B, NOT stale Job A!");
    assert.equal(exportedB.jobLog.sessionId, sessB);

    // Step 7-8: Explicitly select Job A in queue -> Export Log exports Job A!
    await studioWindow.webContents.executeJavaScript(
      `document.querySelector('#listRenderQueue .queue-item[data-job-id="${jobA.jobId}"]')?.click()`
    );
    await sleep(250);
    const stateManualA = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState()`);
    assert.equal(stateManualA.selectedLogJobId, jobA.jobId);
    const exportedA = await exportSelectedLogJson(path.join(workDir, "exported-job-A.json"));
    assert.equal(exportedA.jobLog.jobId, jobA.jobId);
    assert.equal(exportedA.jobLog.sessionId, sessA);

    // Step 9-12: Close Session B -> Open Session C -> Render C -> Inspector/Export follow C while A & B remain in history!
    await closeSessionViaUi();
    const sessC = await openHtmlViaUi(pathC);
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnRender").click()`);
    const { newest: jobC } = await waitLatestJobTerminal(3);
    assert.equal(jobC.status, "complete");
    await sleep(250);
    const stateAfterC = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState()`);
    assert.equal(stateAfterC.selectedLogJobId, jobC.jobId);
    assert.equal(stateAfterC.queueSnapshot.items.length, 3, "History of A, B, C must be retained");
    assert.ok(stateAfterC.logIdentityText.includes(jobC.jobId));
    assert.ok(stateAfterC.logIdentityText.includes(sessC));

    const exportedC = await exportSelectedLogJson(path.join(workDir, "exported-job-C.json"));
    assert.equal(exportedC.jobLog.jobId, jobC.jobId);

    if (fs.existsSync(ARTIFACT_DIR)) {
      await studioWindow.webContents.executeJavaScript(`new Promise((resolve) => {
        document.getElementById("btnTabRightLogs")?.click();
        const rp = document.getElementById("rightPanel");
        if (rp) rp.scrollTop = rp.scrollHeight;
        document.getElementById("renderLogCard")?.scrollIntoView({ block: "end" });
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 150)));
      })`);
      await compositeStudioAndPreviewScreenshot(
        studioWindow,
        previewManager,
        path.join(ARTIFACT_DIR, "stabilization_render_log_identity.png")
      );
    }

    report.partB_renderLogLifecycle = {
      jobA: { jobId: jobA.jobId, sessionId: sessA, status: jobA.status },
      jobB: { jobId: jobB.jobId, sessionId: sessB, status: jobB.status },
      jobC: { jobId: jobC.jobId, sessionId: sessC, status: jobC.status },
      exportedBMatched: exportedB.jobLog.jobId === jobB.jobId,
      exportedAMatched: exportedA.jobLog.jobId === jobA.jobId,
      exportedCMatched: exportedC.jobLog.jobId === jobC.jobId,
      historyRetainedCount: stateAfterC.queueSnapshot.items.length,
      passed: true,
    };

    // =========================================================================
    // PART A & D — Worker Heartbeat, Cold/Warm 30/60 FPS, Stage Observability, Infinite Loop & Hang Watchdog
    // =========================================================================
    const logStore = new RenderLogStore();
    const host = new RenderWorkerHost({
      heartbeatIntervalMs: 1000,
      hangTimeoutMs: 15_000,
      startupTimeoutMs: 60_000,
      captureStallTimeoutMs: 45_000,
    });
    const queue = new RenderQueueManager({
      runner: new RenderCoordinator(host),
      logStore,
    });

    const stageOld = path.join(workDir, "stage-seq-old");
    const stageNew30 = path.join(workDir, "stage-seq-new30");
    const stageNew60 = path.join(workDir, "stage-seq-new60");
    const stageFail = path.join(workDir, "stage-seq-fail");
    const stageLoop = path.join(workDir, "stage-seq-loop");
    for (const d of [stageOld, stageNew30, stageNew60, stageFail, stageLoop]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(stageOld, "index.html"), buildSizedHtml({ title: "OldComp", width: 640, height: 360, fps: 30, duration: 0.3 }), "utf8");
    fs.writeFileSync(path.join(stageNew30, "index.html"), buildSizedHtml({ title: "NewComp30", width: 640, height: 360, fps: 30, duration: 0.3 }), "utf8");
    fs.writeFileSync(path.join(stageNew60, "index.html"), buildSizedHtml({ title: "NewComp60", width: 640, height: 360, fps: 60, duration: 0.2 }), "utf8");
    fs.writeFileSync(path.join(stageFail, "index.html"), buildFailingRuntimeHtml("MidFail"), "utf8");
    fs.writeFileSync(path.join(stageLoop, "index.html"), buildPageInfiniteLoopHtml("PageInfLoop"), "utf8");

    const runQueued = async (id, dir, fps, extraReq = {}) => {
      const { completion } = queue.enqueue({
        sessionId: `sess-${id}`,
        title: id,
        request: {
          jobId: id,
          stageDir: dir,
          outputPath: path.join(workDir, `${id}.mp4`),
          format: "mp4",
          quality: "draft",
          fps,
          ...extraReq,
        },
      });
      const res = await completion;
      return { res, log: logStore.getJobLog(id) };
    };

    // Sequence: Cold Old (30fps) -> Warm New (30fps) -> Failed -> Old Recovery (60fps) -> Page Infinite Loop Watchdog
    const s1 = await runQueued("seq-cold-old-30", stageOld, { num: 30, den: 1 });
    assert.equal(s1.res.status, "complete");
    assert.ok(s1.log.stageHistory.some((h) => h.stage === "worker_starting"));
    assert.ok(s1.log.stageHistory.some((h) => h.stage === "worker_ready"));
    assert.ok(s1.log.stageHistory.some((h) => h.stage === "producer_init"));
    assert.ok(s1.log.stageHistory.some((h) => h.stage === "capture"));
    assert.equal(s1.log.workerStderrStatus, "captured");

    const s2 = await runQueued("seq-warm-new-30", stageNew30, { num: 30, den: 1 });
    assert.equal(s2.res.status, "complete");

    const s3 = await runQueued("seq-mid-fail", stageFail, { num: 30, den: 1 });
    assert.equal(s3.res.status, "failed");

    const s4 = await runQueued("seq-after-fail-60", stageNew60, { num: 60, den: 1 });
    assert.equal(s4.res.status, "complete");

    // Page infinite loop with worker alive answering pings -> startupTimeoutMs catches hung Chromium cleanly
    const sLoop = await runQueued("seq-page-loop", stageLoop, { num: 30, den: 1 }, { startupTimeoutMs: 4500 });
    assert.equal(sLoop.res.status, "failed");
    assert.equal(sLoop.res.errorName, "WorkerWatchdogTimeoutError");
    assert.match(sLoop.res.errorMessage, /startup\/first-frame exceeded/i);
    assert.equal(sLoop.log.survivingOrphans, 0);

    // Confirm recovery render immediately after watchdog termination
    const s5 = await runQueued("seq-recovery-after-watchdog", stageOld, { num: 30, den: 1 });
    assert.equal(
      s5.res.status,
      "complete",
      `Recovery after watchdog failed: ${JSON.stringify(s5.res)}`
    );

    await host.disposeWorkerTree();

    const leftover = queryMediaAndWorkerProcesses().filter(
      (p) =>
        (p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe") &&
        (p.CommandLine || "").toLowerCase().includes("mf-e2e-stab-")
    );
    assert.equal(leftover.length, 0, "Zero orphan render processes must survive");

    report.partAD_workerWatchdogAndStages = {
      coldStages: s1.log.stageHistory.map((h) => h.stage),
      coldStderrStatus: s1.log.workerStderrStatus,
      warm30Status: s2.res.status,
      midFailStatus: s3.res.status,
      postFail60Status: s4.res.status,
      pageInfiniteLoopError: sLoop.res.errorMessage,
      pageLoopOrphans: sLoop.log.survivingOrphans,
      recoveryAfterWatchdog: s5.res.status,
      residualProcesses: leftover.length,
      passed: true,
    };

    console.log("=== STABILIZATION E2E VERIFICATION PASSED ===");
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } catch (err) {
    console.error("STABILIZATION_E2E_ERROR:", err);
    throw err;
  } finally {
    dialog.showOpenDialog = origShowOpenDialog;
    dialog.showSaveDialog = origShowSaveDialog;
    await controller.dispose();
    await previewManager.disposeActiveSession().catch(() => {});
    await coordinator.shutdown().catch(() => {});
    if (!studioWindow.isDestroyed()) {
      studioWindow.destroy();
    }
    purgeSessionDirectorySync(workDir);
  }
}
