import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { dialog } from "electron";
import { getFfprobeBinary } from "@hyperframes/engine";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";
import { purgeSessionDirectorySync } from "../../dist/main/import/sessionFsUtils.js";
import { queryMediaAndWorkerProcesses } from "../../dist/main/render/windowsProcessTree.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildFastCompositionHtml(index, options = {}) {
  const num = String(index).padStart(3, "0");
  const failRender = Boolean(options.failAtSeek);
  const durStr = failRender ? "999999" : "0.1";
  const bodyScript = `window.__timelines = {
        main: {
          duration: () => ${durStr},
          seek: (t) => {
            document.getElementById("box").style.transform = "translateX(" + Math.round(t * 900) + "px)";
          }
        }
      };`;

  return `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Comp ${num}</title></head>
<body style="margin:0;width:320px;height:180px;background:#0f172a;overflow:hidden;">
  <div data-composition-id="main" data-start="0" data-duration="${durStr}" data-width="320" data-height="180" data-fps="30">
    <div id="box" style="position:absolute;left:16px;top:60px;width:56px;height:56px;background:#38bdf8;"></div>
  </div>
  <script>
    window.__hf = window.__hf || {};
    ${bodyScript}
  </script>
</body>
</html>`;
}

function createFastDeterministicCoordinator() {
  const pendingTimers = new Map();
  return {
    async render(request, onProgressOrHooks) {
      const hooks =
        typeof onProgressOrHooks === "function"
          ? { onProgress: onProgressOrHooks }
          : (onProgressOrHooks ?? {});
      hooks.onPreflight?.({
        ok: true,
        stageDir: request.stageDir,
        entryPath: path.join(request.stageDir, request.entryFile || "index.html"),
        blockers: [],
        warnings: [],
        checkedLocalAssets: [],
        checkedStylesheets: [],
        externalReferences: [],
        elapsedMs: 1,
      });

      return await new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          pendingTimers.delete(request.jobId);
          fs.mkdirSync(path.dirname(request.outputPath), { recursive: true });
          fs.writeFileSync(request.outputPath, `MP4-STUB-${request.jobId}`, "utf8");
          hooks.onProgress?.({
            jobId: request.jobId,
            stageCode: "encode",
            currentStage: "Encoding",
            progress: 1,
            framesRendered: 3,
            totalFrames: 3,
            stageDone: 3,
            stageTotal: 3,
            timestampMs: Date.now(),
          });
          resolve({
            preflight: { ok: true, blockers: [], warnings: [], checkedLocalAssets: [], checkedStylesheets: [], externalReferences: [], stageDir: request.stageDir, entryPath: null, elapsedMs: 1 },
            execution: {
              workerPid: 9999,
              workerExitCode: 0,
              cleanupActions: [],
              survivingOrphans: 0,
              result: {
                jobId: request.jobId,
                status: "complete",
                outcome: "complete",
                outputPath: request.outputPath,
                wallMs: 6,
                framesRendered: 3,
                totalFrames: 3,
                warnings: [],
              },
            },
          });
        }, 10);
        pendingTimers.set(request.jobId, { t, reject });
      });
    },
    cancel(jobId, reason = "aborted") {
      const entry = pendingTimers.get(jobId);
      if (!entry) return false;
      clearTimeout(entry.t);
      pendingTimers.delete(jobId);
      const err = new Error(`Cancelled (${reason})`);
      err.name = "RenderCancelledError";
      entry.reject(err);
      return true;
    },
    async shutdown() {},
  };
}

export async function runElectronVerification({ BrowserWindow, RenderCoordinator }) {
  const repoRoot = process.cwd();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-e2e-batch100-"));
  const compDir = path.join(workDir, "comps-101");
  const outDir = path.join(workDir, "exports");
  const realCompDir = path.join(workDir, "real-comps");
  fs.mkdirSync(compDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(realCompDir, { recursive: true });

  const studioHtmlPath = path.join(repoRoot, "src", "renderer", "index.html");
  const studioOrigin = pathToFileURL(studioHtmlPath).href;

  // Build 101 HTML fixtures on disk
  const htmlPaths101 = [];
  for (let i = 1; i <= 101; i += 1) {
    const p = path.join(compDir, `comp_${String(i).padStart(3, "0")}.html`);
    fs.writeFileSync(p, buildFastCompositionHtml(i), "utf8");
    htmlPaths101.push(p);
  }

  const origShowOpenDialog = dialog.showOpenDialog;
  const origShowSaveDialog = dialog.showSaveDialog;

  // =========================================================================
  // PART A & B — Project Limit 100, 101 Rejection, Save/Reopen 100, Batch 100 UI + Indicators
  // =========================================================================
  const studioWindow = new BrowserWindow({
    width: 1400,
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
  const fastCoordinator = createFastDeterministicCoordinator();
  const controller = registerStudioIpcHandlers(
    studioWindow,
    studioOrigin,
    previewManager,
    fastCoordinator
  );

  let realStudioWindow = null;
  let realController = null;
  const realPreviewManager = new PreviewContainerManager(() => {});
  const realCoordinator = new RenderCoordinator();

  try {
    await studioWindow.loadFile(studioHtmlPath);
    await sleep(300);

    // 1. Import 98 compositions -> UI shows "98 / 100"
    const import98 = await controller.importBatchHtmlFiles(htmlPaths101.slice(0, 98), false);
    assert.equal(import98.ok, true);
    assert.equal(import98.workspace.compositions.length, 98);
    await sleep(200);
    const uiCount98 = await studioWindow.webContents.executeJavaScript(
      `document.getElementById("lblCompCount").textContent`
    );
    assert.equal(uiCount98, "98 / 100");

    // 2. Add to Project 3 compositions (98 + 2 = 100 accepted, 101st explicitly rejected)
    const add3 = await controller.importBatchHtmlFiles(htmlPaths101.slice(98, 101), true);
    assert.equal(add3.ok, true);
    assert.equal(add3.workspace.compositions.length, 100);
    assert.equal(add3.batchReport[0].ok, true);
    assert.equal(add3.batchReport[1].ok, true);
    assert.equal(add3.batchReport[2].status, "quota_exceeded");
    assert.equal(add3.batchReport[2].errorCode, "PROJECT_TOO_MANY_COMPOSITIONS");
    await sleep(200);
    assert.equal(
      await studioWindow.webContents.executeJavaScript(`document.getElementById("lblCompCount").textContent`),
      "100 / 100"
    );

    // 3. Attempt direct import of 101 files via UI multi-select handler -> 100 imported, 101st reported
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: htmlPaths101 });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnImportFolder").disabled`); // noop warmup
    const import101 = await controller.importBatchHtmlFiles(htmlPaths101, false);
    assert.equal(import101.ok, true);
    assert.equal(import101.workspace.compositions.length, 100);
    assert.equal(import101.batchReport.length, 101);
    assert.equal(import101.batchReport[100].status, "quota_exceeded");
    assert.equal(import101.batchReport[100].errorCode, "PROJECT_TOO_MANY_COMPOSITIONS");
    await sleep(250);

    const statusInfo = await studioWindow.webContents.executeJavaScript(`({
      compCount: document.getElementById("lblCompCount").textContent,
      queueHeader: document.querySelector("#renderQueueCard h3")?.textContent?.trim(),
      pills: Array.from(document.querySelectorAll("#listCompositions [data-comp-status-pill]")).map(e => e.textContent),
    })`);
    assert.equal(statusInfo.compCount, "100 / 100");
    assert.ok(statusInfo.queueHeader.includes("Antrean Aktif"), `Expected Antrean Aktif heading, got: ${statusInfo.queueHeader}`);
    assert.equal(statusInfo.pills.length, 100);
    assert.ok(statusInfo.pills.every((p) => p === "Siap"), "All 100 fresh compositions must start with 'Siap'");

    // 4. Save & Reopen 100-composition .mfproj (schemaVersion 2, active composition preserved)
    const saved100Path = path.join(workDir, "project_100_e2e.mfproj");
    const firstExportSettings = import101.workspace.compositions[0].exportSettings;
    const savedRes = await controller.saveProjectToPath(
      import101.session.sessionId,
      saved100Path,
      firstExportSettings,
      "E2E Project 100"
    );
    assert.equal(savedRes.ok, true);

    const reopenedRes = await controller.openProjectFromPath(saved100Path);
    assert.equal(reopenedRes.ok, true);
    assert.equal(reopenedRes.workspace.schemaVersion, 2);
    assert.equal(reopenedRes.workspace.compositions.length, 100);
    assert.ok(reopenedRes.workspace.compositions.every((c) => c.renderStatus === "ready"));
    await sleep(200);

    // 5. Route export output folder & trigger Batch 100 via UI button #btnQueueAllValid
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [outDir] });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnChooseOutput").click()`);
    await sleep(150);

    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnQueueAllValid").click()`);

    const startupCap = controller.getStartupQueueCapacityDecision().capacity;
    assert.ok([16, 24, 32, 48].includes(startupCap), `Unexpected startup capacity: ${startupCap}`);

    let maxObservedPending = 0;
    let maxObservedQueueDepth = 0;
    let sawWaitingBuffer = false;
    let sawDalamAntreanPill = false;
    let sawSedangRenderPill = false;
    let final100State = null;

    for (let i = 0; i < 400; i += 1) {
      await sleep(80);
      const snap = await studioWindow.webContents.executeJavaScript(`(() => {
        const st = window.__mfWorkbenchUi.getState();
        return {
          queueSnapshot: st.queueSnapshot,
          batchRenderState: st.batchRenderState,
          lastBatchSummary: st.lastBatchSummary,
          headerText: st.renderBatchHeaderText || "",
          summaryHidden: document.getElementById("batchSummaryBox")?.classList.contains("hidden") ?? true,
          pillSet: Array.from(new Set(Array.from(document.querySelectorAll("#listCompositions [data-comp-status-pill]")).map(e => e.textContent))),
        };
      })()`);

      if (snap.pillSet.includes("Dalam Antrean")) sawDalamAntreanPill = true;
      if (snap.pillSet.includes("Sedang Render")) sawSedangRenderPill = true;

      if (snap.queueSnapshot) {
        assert.equal(snap.queueSnapshot.maxCapacity, startupCap);
        assert.ok(snap.queueSnapshot.activeCount <= 1, "Render concurrency must stay <= 1");
        assert.ok(
          snap.queueSnapshot.queuedCount <= startupCap,
          `Pending queue depth ${snap.queueSnapshot.queuedCount} exceeded startup capacity ${startupCap}`
        );
        maxObservedPending = Math.max(maxObservedPending, snap.queueSnapshot.queuedCount);
        const depth = snap.queueSnapshot.activeCount + snap.queueSnapshot.queuedCount;
        maxObservedQueueDepth = Math.max(maxObservedQueueDepth, depth);
        assert.ok(depth <= startupCap + 1, `Queue active+pending depth ${depth} exceeded ${startupCap + 1}`);
      }

      const bs = snap.batchRenderState;
      if (bs) {
        // Strict conservation equation on EVERY observed UI snapshot
        assert.equal(
          bs.completedCount + bs.renderingCount + bs.queuedCount + bs.waitingForCapacityCount + bs.failedCount + bs.cancelledCount,
          bs.totalRequested,
          "UI snapshot failed Total = Completed + Rendering + Queued + Waiting + Failed + Cancelled"
        );
        if (bs.waitingForCapacityCount > 0) sawWaitingBuffer = true;
        if (bs.status === "running" || bs.waitingForCapacityCount > 0) {
          assert.equal(snap.summaryHidden, true, "Summary must NOT display before all 100 complete");
          assert.ok(!snap.headerText.includes("BATCH COMPLETED"));
        }
        if (bs.status === "completed" && snap.queueSnapshot?.activeCount === 0 && snap.queueSnapshot?.queuedCount === 0) {
          final100State = snap;
          break;
        }
      }
    }

    assert.ok(final100State, "100-composition batch must complete cleanly");
    assert.equal(maxObservedPending, startupCap, `Pending depth must peak cleanly at ${startupCap}`);
    assert.equal(maxObservedQueueDepth, startupCap + 1, `Active+Pending depth must peak cleanly at ${startupCap + 1}`);
    assert.equal(sawWaitingBuffer, true);
    assert.equal(sawDalamAntreanPill, true);
    assert.equal(sawSedangRenderPill, true);
    assert.equal(final100State.batchRenderState.totalRequested, 100);
    assert.equal(final100State.batchRenderState.completedCount, 100);
    assert.equal(final100State.lastBatchSummary.jobs.length, 100, "All 100 jobs retained in summary beyond 50-item queue history");
    assert.equal(final100State.summaryHidden, false);

    const renderedPillsAfter100 = await studioWindow.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll("#listCompositions [data-comp-status-pill]")).every(e => e.textContent === "Sudah Dirender")`
    );
    assert.equal(renderedPillsAfter100, true, "Every composition in 100-comp batch must display 'Sudah Dirender'");

    await controller.dispose();
    if (!studioWindow.isDestroyed()) studioWindow.destroy();

    // =========================================================================
    // PART C — Real Chromium+FFmpeg Composition Render Status Transitions (Success, Failure, Cancel, Re-render)
    // =========================================================================
    realStudioWindow = new BrowserWindow({
      width: 1400,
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
    realPreviewManager.attachHostWindow(realStudioWindow);
    realController = registerStudioIpcHandlers(
      realStudioWindow,
      studioOrigin,
      realPreviewManager,
      realCoordinator
    );

    await realStudioWindow.loadFile(studioHtmlPath);
    await sleep(300);

    const rPathA = path.join(realCompDir, "real_a_ok.html");
    const rPathB = path.join(realCompDir, "real_b_fail.html");
    const rPathC = path.join(realCompDir, "real_c_cancel.html");
    fs.writeFileSync(rPathA, buildFastCompositionHtml(1), "utf8");
    fs.writeFileSync(rPathB, buildFastCompositionHtml(2, { failAtSeek: true }), "utf8");
    fs.writeFileSync(rPathC, buildFastCompositionHtml(3), "utf8");

    const realImp = await realController.importBatchHtmlFiles([rPathA, rPathB, rPathC], false);
    assert.equal(realImp.ok, true);
    const idA = realImp.workspace.compositions[0].compositionId;
    const idB = realImp.workspace.compositions[1].compositionId;
    const idC = realImp.workspace.compositions[2].compositionId;
    await sleep(250);

    // Queue all 3 cleanly via UI
    await realStudioWindow.webContents.executeJavaScript(`document.getElementById("btnQueueAllValid").click()`);
    await sleep(120);

    // Cancel queued Comp C while Comp A is active -> Comp C immediately becomes "Dibatalkan"
    const qInitial = await realStudioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState().queueSnapshot`);
    const jobC = qInitial.items.find((it) => it.compositionId === idC);
    assert.ok(jobC);
    await realStudioWindow.webContents.executeJavaScript(`document.querySelector('[data-cancel-job-id="${jobC.jobId}"]')?.click()`);

    let realSettled = null;
    for (let i = 0; i < 160; i += 1) {
      await sleep(250);
      const st = await realStudioWindow.webContents.executeJavaScript(`(() => {
        const s = window.__mfWorkbenchUi.getState();
        const map = {};
        for (const el of document.querySelectorAll("#listCompositions [data-comp-status-pill]")) {
          map[el.dataset.compStatusPill] = el.textContent;
        }
        return { bs: s.batchRenderState, q: s.queueSnapshot, pills: map };
      })()`);
      if (
        st.bs?.status === "completed" &&
        st.q?.activeCount === 0 &&
        st.q?.queuedCount === 0
      ) {
        realSettled = st;
        break;
      }
    }
    assert.ok(realSettled);
    assert.equal(realSettled.pills[idA], "Sudah Dirender");
    assert.equal(realSettled.pills[idB], "Render Gagal");
    assert.equal(realSettled.pills[idC], "Dibatalkan");

    const jobAOut = realSettled.bs.jobs.find((j) => j.compositionId === idA)?.outputPath;
    assert.ok(jobAOut && fs.existsSync(jobAOut));
    const probeA = JSON.parse(execFileSync(getFfprobeBinary(), ["-v", "error", "-show_streams", "-of", "json", jobAOut], { encoding: "utf8" }));
    assert.ok(probeA.streams.some((s) => s.codec_type === "video"));

    // Re-render already-succeeded Comp A cleanly -> stays verified "Sudah Dirender" and does not alter Comp B/C!
    await realStudioWindow.webContents.executeJavaScript(
      `document.querySelector('#listCompositions .comp-item[data-composition-id="${idA}"]')?.click()`
    );
    for (let w = 0; w < 30; w += 1) {
      await sleep(100);
      const ready = await realStudioWindow.webContents.executeJavaScript(
        `Boolean(window.__mfWorkbenchUi.getState().sessionId && !document.getElementById("btnRender").disabled)`
      );
      if (ready) break;
    }
    await realStudioWindow.webContents.executeJavaScript(`document.getElementById("btnRender").click()`);
    let rerenderDone = false;
    for (let i = 0; i < 100; i += 1) {
      await sleep(200);
      const st = await realStudioWindow.webContents.executeJavaScript(`(() => {
        const s = window.__mfWorkbenchUi.getState();
        const map = {};
        for (const el of document.querySelectorAll("#listCompositions [data-comp-status-pill]")) {
          map[el.dataset.compStatusPill] = el.textContent;
        }
        return { q: s.queueSnapshot, pills: map };
      })()`);
      if (st.q?.activeCount === 0 && st.q?.queuedCount === 0 && st.q.counts.complete >= 2) {
        assert.equal(st.pills[idA], "Sudah Dirender");
        assert.equal(st.pills[idB], "Render Gagal");
        assert.equal(st.pills[idC], "Dibatalkan");
        rerenderDone = true;
        break;
      }
    }
    assert.equal(rerenderDone, true, "Re-render of Comp A must succeed without mutating unrelated Comp B/C statuses");

    console.log("PROJECT_AND_BATCH_100_E2E_VERIFIED:", JSON.stringify({
      projectLimitVerified: 100,
      rejected101: import101.batchReport[100].errorCode,
      reopened100: reopenedRes.workspace.compositions.length,
      peakQueueDepth: maxObservedQueueDepth,
      batch100Completed: final100State.batchRenderState.completedCount,
      realIndicators: realSettled.pills,
    }));
    return 0;
  } finally {
    dialog.showOpenDialog = origShowOpenDialog;
    dialog.showSaveDialog = origShowSaveDialog;
    if (realController) await realController.dispose().catch(() => {});
    else await controller.dispose().catch(() => {});
    await realCoordinator.shutdown().catch(() => {});
    await fastCoordinator.shutdown().catch(() => {});
    await realPreviewManager.disposeActiveSession().catch(() => {});
    await previewManager.disposeActiveSession().catch(() => {});
    if (realStudioWindow && !realStudioWindow.isDestroyed()) realStudioWindow.destroy();
    if (!studioWindow.isDestroyed()) studioWindow.destroy();
    const leftovers = queryMediaAndWorkerProcesses().filter(
      (p) =>
        (p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe") &&
        ((p.CommandLine || "").toLowerCase().includes("mf-e2e-batch100-") ||
          (p.CommandLine || "").toLowerCase().includes("mf-motion-gen"))
    );
    assert.equal(leftovers.length, 0, `Orphan media/worker processes remained: ${JSON.stringify(leftovers)}`);
    purgeSessionDirectorySync(workDir);
  }
}
