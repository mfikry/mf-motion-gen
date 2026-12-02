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

function buildFastCompositionHtml(index, colorHex) {
  const num = String(index).padStart(2, "0");
  return `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Batch Comp ${num}</title></head>
<body style="margin:0;width:320px;height:180px;background:#0f172a;overflow:hidden;">
  <div data-composition-id="main" data-start="0" data-duration="0.1" data-width="320" data-height="180" data-fps="30">
    <div id="box" style="position:absolute;left:20px;top:60px;width:60px;height:60px;background:${colorHex};"></div>
  </div>
  <script>
    window.__hf = window.__hf || {};
    window.__timelines = {
      main: {
        duration: () => 0.1,
        seek: (t) => {
          document.getElementById("box").style.transform = "translateX(" + Math.round(t * 1000) + "px)";
        }
      }
    };
  </script>
</body>
</html>`;
}

export async function runElectronVerification({ BrowserWindow, RenderCoordinator }) {
  const repoRoot = process.cwd();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-e2e-batch23-"));
  const compDir = path.join(workDir, "comps-23");
  const outDir = path.join(workDir, "exports");
  fs.mkdirSync(compDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const studioHtmlPath = path.join(repoRoot, "src", "renderer", "index.html");
  const studioOrigin = pathToFileURL(studioHtmlPath).href;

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
  const coordinator = new RenderCoordinator();
  const controller = registerStudioIpcHandlers(
    studioWindow,
    studioOrigin,
    previewManager,
    coordinator
  );

  const origShowOpenDialog = dialog.showOpenDialog;
  const origShowSaveDialog = dialog.showSaveDialog;

  try {
    await studioWindow.loadFile(studioHtmlPath);
    await sleep(350);

    // 1. Build 23 fast valid HTML compositions (< capacity 16 limit check)
    const htmlPaths = [];
    const palette = ["#38bdf8", "#22c55e", "#a855f7", "#f59e0b", "#ef4444"];
    for (let i = 1; i <= 23; i += 1) {
      const p = path.join(compDir, `comp_${String(i).padStart(2, "0")}.html`);
      fs.writeFileSync(p, buildFastCompositionHtml(i, palette[i % palette.length]), "utf8");
      htmlPaths.push(p);
    }

    const importRes = await controller.importBatchHtmlFiles(htmlPaths, false);
    assert.equal(importRes.ok, true, "All 23 HTML files must import cleanly");
    await sleep(350);

    // Route output to isolated temp directory
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [outDir] });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnChooseOutput").click()`);
    await sleep(250);

    const startupCap = controller.getStartupQueueCapacityDecision().capacity;
    assert.ok([16, 24, 32, 48].includes(startupCap), `Unexpected startup capacity: ${startupCap}`);
    const expectedInitialAdmitted = Math.min(23, startupCap + 1);
    const expectedInitialPending = Math.max(0, expectedInitialAdmitted - 1);
    const expectedInitialWaiting = Math.max(0, 23 - expectedInitialAdmitted);

    // 2. Click `Queue All Valid` (`Masukkan Semua ke Queue`) in real UI -> NO RENDER_QUEUE_FULL error!
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnQueueAllValid").click()`);

    let maxObservedPending = 0;
    let maxObservedActivePlusQueued = 0;
    let sawInitialFullAndWaiting = expectedInitialWaiting === 0;
    let sawDynamicRefillNote = expectedInitialWaiting === 0;
    let sawZeroQueueFullErrors = true;
    let finalUiState = null;

    for (let i = 0; i < 600; i += 1) {
      await sleep(250);
      const snap = await studioWindow.webContents.executeJavaScript(`(() => {
        const st = window.__mfWorkbenchUi.getState();
        return {
          queueSnapshot: st.queueSnapshot,
          batchRenderState: st.batchRenderState,
          lastBatchSummary: st.lastBatchSummary,
          exportVal: document.getElementById("lblExportValidation")?.textContent || "",
          batchOverview: document.getElementById("lblBatchOverview")?.textContent || "",
          batchCapLine: document.getElementById("lblBatchCapacityLine")?.textContent || "",
          batchNote: document.getElementById("lblBatchActivityNote")?.textContent || "",
          batchLiveHidden: document.getElementById("batchLiveBox")?.classList.contains("hidden") ?? true,
          summaryHidden: document.getElementById("batchSummaryBox")?.classList.contains("hidden") ?? true,
          headerText: st.renderBatchHeaderText || "",
        };
      })()`);

      if (/queue.*full/i.test(snap.exportVal)) {
        sawZeroQueueFullErrors = false;
      }

      if (snap.queueSnapshot) {
        assert.equal(snap.queueSnapshot.maxCapacity, startupCap);
        assert.ok(snap.queueSnapshot.activeCount <= 1, "Active worker concurrency must stay <= 1");
        assert.ok(
          snap.queueSnapshot.queuedCount <= startupCap,
          `Pending count ${snap.queueSnapshot.queuedCount} exceeded capacity ${startupCap}`
        );
        maxObservedPending = Math.max(maxObservedPending, snap.queueSnapshot.queuedCount);
        const occupied = snap.queueSnapshot.activeCount + snap.queueSnapshot.queuedCount;
        maxObservedActivePlusQueued = Math.max(maxObservedActivePlusQueued, occupied);
        assert.ok(occupied <= startupCap + 1, `Queue active+pending ${occupied} exceeded ${startupCap + 1}`);
      }

      const bs = snap.batchRenderState;
      if (bs && bs.status === "running") {
        assert.equal(snap.summaryHidden, true, "Must NEVER show Batch Summary prematurely while batch is running");
        assert.ok(!snap.headerText.includes("BATCH COMPLETED"), "Must NEVER mark BATCH COMPLETED while jobs wait/render");
        assert.ok(
          snap.batchCapLine.includes(` / ${startupCap} · Sedang render:`),
          `Expected dynamic capacity line '/ ${startupCap}', got: ${snap.batchCapLine}`
        );
        if (
          expectedInitialWaiting > 0 &&
          bs.queuedCount === expectedInitialPending &&
          bs.waitingForCapacityCount === expectedInitialWaiting
        ) {
          sawInitialFullAndWaiting = true;
        }
        if ((bs.lastTransitionNote || "").includes("Memasukkan") && (bs.lastTransitionNote || "").includes("komposisi berikutnya")) {
          sawDynamicRefillNote = true;
        }
      }

      if (bs && bs.status === "completed" && snap.queueSnapshot?.activeCount === 0 && snap.queueSnapshot?.queuedCount === 0) {
        finalUiState = snap;
        break;
      }
    }

    assert.equal(sawZeroQueueFullErrors, true, "Batch UI must never show RENDER_QUEUE_FULL error");
    assert.ok(
      maxObservedPending <= expectedInitialPending && maxObservedPending >= Math.min(expectedInitialPending, 15),
      `Expected peak pending near ${expectedInitialPending}, got ${maxObservedPending}`
    );
    assert.equal(sawInitialFullAndWaiting, true, `Must observe initial ${expectedInitialPending}/${startupCap} pending with ${expectedInitialWaiting} waiting`);
    assert.equal(sawDynamicRefillNote, true, "Must observe dynamic refill activity note when slots open");
    assert.ok(finalUiState && finalUiState.lastBatchSummary, "Final batch summary must be populated");

    const sum23 = finalUiState.lastBatchSummary;
    assert.equal(sum23.totalJobs, 23);
    assert.equal(sum23.completed, 23);
    assert.equal(sum23.failed, 0);
    assert.equal(sum23.cancelled, 0);
    assert.equal(sum23.jobs.length, 23);
    assert.equal(new Set(sum23.jobs.map((j) => j.jobId)).size, 23, "All 23 jobIds must be unique");
    assert.equal(finalUiState.summaryHidden, false, "Batch summary box must be visible when finished");
    for (const j of sum23.jobs) {
      assert.equal(j.status, "complete");
      assert.ok(fs.existsSync(j.outputPath), `Expected rendered MP4 ${j.outputPath}`);
    }
    const sampleProbe = JSON.parse(
      execFileSync(getFfprobeBinary(), ["-v", "error", "-show_streams", "-of", "json", sum23.jobs[22].outputPath], {
        encoding: "utf8",
      })
    );
    assert.ok(sampleProbe.streams.some((s) => s.codec_type === "video"), "23rd exported MP4 must contain valid video stream");

    // 3. Test whole-batch cancellation in UI via #btnCancelBatch on 18-item queued run + sequential follow-up
    // Trigger Queue All Valid again? Remember batch 1 finished, so pressing Queue All Valid starts a fresh sequential batch!
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnQueueAllValid").click()`);
    await sleep(350);
    const beforeCancelUi = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState().batchRenderState`);
    assert.equal(beforeCancelUi.totalRequested, 23);
    assert.equal(beforeCancelUi.waitingForCapacityCount, expectedInitialWaiting);
    assert.equal(beforeCancelUi.activeOrQueuedInQueueCount, expectedInitialAdmitted);

    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnCancelBatch").click()`);
    let cancelSettled = null;
    for (let i = 0; i < 80; i += 1) {
      await sleep(150);
      const st = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState()`);
      if (
        st.batchRenderState?.status === "cancelled" &&
        st.queueSnapshot?.activeCount === 0 &&
        st.queueSnapshot?.queuedCount === 0
      ) {
        cancelSettled = st.batchRenderState;
        break;
      }
    }
    assert.ok(cancelSettled, "Cancelled batch must settle cleanly");
    assert.equal(cancelSettled.waitingForCapacityCount, 0);
    assert.equal(
      cancelSettled.completedCount + cancelSettled.failedCount + cancelSettled.cancelledCount,
      23
    );
    assert.ok(cancelSettled.cancelledCount >= 22, "Remaining waiting + queued items must be cancelled");

    console.log("BATCH_23_E2E_VERIFIED:", JSON.stringify({
      startupCapacity: startupCap,
      peakPendingDepth: maxObservedPending,
      peakActivePlusQueued: maxObservedActivePlusQueued,
      sawInitialFullAndWaiting,
      sawDynamicRefillNote,
      completed23: sum23.completed,
      batchCancelCancelledCount: cancelSettled.cancelledCount,
    }));
    return 0;
  } finally {
    dialog.showOpenDialog = origShowOpenDialog;
    dialog.showSaveDialog = origShowSaveDialog;
    await controller.dispose().catch(() => {});
    await coordinator.shutdown().catch(() => {});
    await previewManager.disposeActiveSession().catch(() => {});
    if (!studioWindow.isDestroyed()) studioWindow.destroy();
    const leftovers = queryMediaAndWorkerProcesses().filter(
      (p) =>
        (p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe") &&
        ((p.CommandLine || "").toLowerCase().includes("mf-e2e-batch23-") ||
          (p.CommandLine || "").toLowerCase().includes("mf-motion-gen"))
    );
    assert.equal(leftovers.length, 0, `Orphan media/worker processes remained: ${JSON.stringify(leftovers)}`);
    purgeSessionDirectorySync(workDir);
  }
}
