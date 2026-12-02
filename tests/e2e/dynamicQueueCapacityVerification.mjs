import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { dialog } from "electron";
import { IPC_CHANNELS } from "../../dist/shared/previewContracts.js";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";
import {
  GIB_BYTES,
  resolveQueueCapacityPolicy,
  resolveStartupQueueCapacityFromOs,
} from "../../dist/main/render/queueCapacityPolicy.js";
import { purgeSessionDirectorySync } from "../../dist/main/import/sessionFsUtils.js";
import { queryMediaAndWorkerProcesses } from "../../dist/main/render/windowsProcessTree.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildFastCompositionHtml(index) {
  const num = String(index).padStart(3, "0");
  return `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>DynCap Comp ${num}</title></head>
<body style="margin:0;width:320px;height:180px;background:#0f172a;overflow:hidden;">
  <div data-composition-id="main" data-start="0" data-duration="0.1" data-width="320" data-height="180" data-fps="30">
    <div id="box" style="position:absolute;left:16px;top:60px;width:56px;height:56px;background:#38bdf8;"></div>
  </div>
  <script>
    window.__hf = window.__hf || {};
    window.__timelines = {
      main: {
        duration: () => 0.1,
        seek: (t) => {
          document.getElementById("box").style.transform = "translateX(" + Math.round(t * 900) + "px)";
        }
      }
    };
  </script>
</body>
</html>`;
}

function createFastStubCoordinator(options = {}) {
  const pendingTimers = new Map();
  const failIndices = new Set(options.failIndices ?? []);
  let concurrent = 0;
  let peakConcurrent = 0;
  let renderCallCount = 0;

  return {
    getPeakConcurrent: () => peakConcurrent,
    async render(request, onProgressOrHooks) {
      concurrent += 1;
      peakConcurrent = Math.max(peakConcurrent, concurrent);
      renderCallCount += 1;
      const callIndex = renderCallCount;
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

      const compTitle = request.compositionTitle || "";
      const shouldFail = Array.from(failIndices).some((idx) =>
        compTitle.includes(String(idx).padStart(3, "0")) || callIndex === idx
      );

      return await new Promise((resolve, reject) => {
        const delay = callIndex === 1 ? (options.firstDelayMs ?? 120) : (options.delayMs ?? 6);
        const t = setTimeout(() => {
          pendingTimers.delete(request.jobId);
          concurrent = Math.max(0, concurrent - 1);
          if (shouldFail) {
            reject(new Error(`Simulated render failure on ${compTitle}`));
            return;
          }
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
              workerPid: 8888,
              workerExitCode: 0,
              cleanupActions: [],
              survivingOrphans: 0,
              result: {
                jobId: request.jobId,
                status: "complete",
                outcome: "complete",
                outputPath: request.outputPath,
                wallMs: delay,
                framesRendered: 3,
                totalFrames: 3,
                warnings: [],
              },
            },
          });
        }, delay);
        pendingTimers.set(request.jobId, { t, reject });
      });
    },
    cancel(jobId, reason = "aborted") {
      const entry = pendingTimers.get(jobId);
      if (!entry) return false;
      clearTimeout(entry.t);
      pendingTimers.delete(jobId);
      concurrent = Math.max(0, concurrent - 1);
      const err = new Error(`Cancelled (${reason})`);
      err.name = "RenderCancelledError";
      entry.reject(err);
      return true;
    },
    async shutdown() {},
  };
}

export async function runElectronVerification({ BrowserWindow, startupQueueCapacity }) {
  const repoRoot = process.cwd();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-e2e-dyncap-"));
  const compDir = path.join(workDir, "comps-100");
  const outDir = path.join(workDir, "exports");
  fs.mkdirSync(compDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const studioHtmlPath = path.join(repoRoot, "src", "renderer", "index.html");
  const studioOrigin = pathToFileURL(studioHtmlPath).href;

  // Verify startup OS probe decision
  const osDecision = startupQueueCapacity ?? resolveStartupQueueCapacityFromOs();
  assert.ok([16, 24, 32, 48].includes(osDecision.capacity), `Invalid startup OS capacity: ${osDecision.capacity}`);

  const htmlPaths100 = [];
  for (let i = 1; i <= 100; i += 1) {
    const p = path.join(compDir, `comp_${String(i).padStart(3, "0")}.html`);
    fs.writeFileSync(p, buildFastCompositionHtml(i), "utf8");
    htmlPaths100.push(p);
  }

  const origShowOpenDialog = dialog.showOpenDialog;
  const summaryByTier = [];

  try {
    const tierProfiles = [
      { totalGiB: 6, freeGiB: 3, expectedCap: 16, tier: "low_total_ram_under_8gb" },
      { totalGiB: 12, freeGiB: 4, expectedCap: 24, tier: "tier_8gb_to_16gb" },
      { totalGiB: 24, freeGiB: 10, expectedCap: 32, tier: "tier_16gb_to_32gb" },
      { totalGiB: 64, freeGiB: 20, expectedCap: 48, tier: "tier_32gb_plus" },
    ];

    for (const profile of tierProfiles) {
      const decision = resolveQueueCapacityPolicy({
        totalMemoryBytes: profile.totalGiB * GIB_BYTES,
        freeMemoryBytes: profile.freeGiB * GIB_BYTES,
      });
      assert.equal(decision.capacity, profile.expectedCap);
      assert.equal(decision.policyTier, profile.tier);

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

      const ipcCounts = {
        queueUpdated: 0,
        batchUpdated: 0,
        workspaceUpdated: 0,
      };
      const origSend = studioWindow.webContents.send.bind(studioWindow.webContents);
      studioWindow.webContents.send = (channel, ...args) => {
        if (channel === IPC_CHANNELS.eventQueueUpdated) ipcCounts.queueUpdated += 1;
        else if (channel === IPC_CHANNELS.eventBatchRenderUpdated) ipcCounts.batchUpdated += 1;
        else if (channel === IPC_CHANNELS.eventWorkspaceUpdated) ipcCounts.workspaceUpdated += 1;
        return origSend(channel, ...args);
      };

      const previewManager = new PreviewContainerManager(() => {});
      previewManager.attachHostWindow(studioWindow);
      const stubCoordinator = createFastStubCoordinator({ firstDelayMs: 250, delayMs: 5 });
      const controller = registerStudioIpcHandlers(
        studioWindow,
        studioOrigin,
        previewManager,
        stubCoordinator,
        { queueCapacityDecision: decision }
      );

      try {
        await studioWindow.loadFile(studioHtmlPath);
        await sleep(300);

        // Verify initial neutral placeholders (no 0/16 static leak) & startup RuntimeInfo telemetry
        const initUi = await studioWindow.webContents.executeJavaScript(`(() => ({
          st: window.__mfWorkbenchUi.getState(),
          capText: document.getElementById("lblBatchCapacityLine")?.textContent || "",
          queueText: document.getElementById("lblQueueCountsLine")?.textContent || "",
        }))()`);
        assert.ok(!initUi.capText.includes("/16"), `Initial UI leaked '/16': ${initUi.capText}`);
        assert.ok(!initUi.queueText.includes("0/16"), `Initial Queue UI leaked '0/16': ${initUi.queueText}`);
        assert.deepEqual(initUi.st.startupQueueCapacity, decision);
        assert.deepEqual(controller.getStartupQueueCapacityDecision(), decision);

        // Import 100 compositions and set custom output folder
        const imp = await controller.importBatchHtmlFiles(htmlPaths100, false);
        assert.equal(imp.ok, true);
        assert.equal(imp.workspace.compositions.length, 100);
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [outDir] });
        await studioWindow.webContents.executeJavaScript(`document.getElementById("btnChooseOutput").click()`);
        await sleep(150);

        // Reset IPC counters right before Queue All Valid click to measure initial burst coalescing
        ipcCounts.queueUpdated = 0;
        ipcCounts.batchUpdated = 0;
        ipcCounts.workspaceUpdated = 0;

        await studioWindow.webContents.executeJavaScript(`document.getElementById("btnQueueAllValid").click()`);
        await sleep(25);
        const burstCountsAfterStart = { ...ipcCounts };
        assert.equal(
          burstCountsAfterStart.batchUpdated,
          1,
          `Tier ${profile.expectedCap}: expected 1 coalesced initial batchUpdated, got ${burstCountsAfterStart.batchUpdated}`
        );
        assert.equal(
          burstCountsAfterStart.queueUpdated,
          1,
          `Tier ${profile.expectedCap}: expected 1 coalesced initial queueUpdated, got ${burstCountsAfterStart.queueUpdated}`
        );
        assert.equal(
          burstCountsAfterStart.workspaceUpdated,
          1,
          `Tier ${profile.expectedCap}: expected 1 coalesced initial workspaceUpdated, got ${burstCountsAfterStart.workspaceUpdated}`
        );

        let maxObservedPending = 0;
        let maxObservedActivePlusPending = 0;
        let checkedLiveLogProtection = false;
        let sawDynamicCapacityInUi = false;
        let finalState = null;

        for (let i = 0; i < 400; i += 1) {
          await sleep(60);
          const snap = await studioWindow.webContents.executeJavaScript(`(() => {
            const st = window.__mfWorkbenchUi.getState();
            return {
              queueSnapshot: st.queueSnapshot,
              batchRenderState: st.batchRenderState,
              startupQueueCapacity: st.startupQueueCapacity,
              capText: document.getElementById("lblBatchCapacityLine")?.textContent || "",
              queueText: document.getElementById("lblQueueCountsLine")?.textContent || "",
            };
          })()`);

          // Policy must remain invariant for the entire process lifetime
          assert.equal(snap.startupQueueCapacity.capacity, profile.expectedCap);
          assert.equal(snap.capText.includes("GiB"), false, "Main capacity text must NOT expose raw RAM details");

          if (snap.queueSnapshot) {
            assert.equal(snap.queueSnapshot.maxCapacity, profile.expectedCap);
            assert.ok(snap.queueSnapshot.activeCount <= 1, "Render concurrency must stay <= 1");
            assert.ok(
              snap.queueSnapshot.queuedCount <= profile.expectedCap,
              `Pending ${snap.queueSnapshot.queuedCount} exceeded capacity ${profile.expectedCap}`
            );
            maxObservedPending = Math.max(maxObservedPending, snap.queueSnapshot.queuedCount);
            maxObservedActivePlusPending = Math.max(
              maxObservedActivePlusPending,
              snap.queueSnapshot.activeCount + snap.queueSnapshot.queuedCount
            );
            assert.ok(snap.queueText.includes(` / ${profile.expectedCap} · Sedang render:`));

            // On tier 48 when queuedCount is high, verify EVERY queued + active job has readable logs in RenderLogStore
            if (
              profile.expectedCap === 48 &&
              !checkedLiveLogProtection &&
              snap.queueSnapshot.queuedCount >= 40
            ) {
              const liveIds = snap.queueSnapshot.items
                .filter((it) => it.status === "queued" || it.status === "rendering")
                .map((it) => it.jobId);
              const logsRes = await studioWindow.webContents.executeJavaScript(
                `Promise.all(${JSON.stringify(liveIds)}.map(id => window.mfStudio.getRenderJobLog(id).then(l => Boolean(l && l.jobId === id))))`
              );
              assert.ok(logsRes.every(Boolean), "All active + queued job logs on tier 48 must remain intact");
              checkedLiveLogProtection = true;
            }
          }

          if (snap.batchRenderState) {
            const bs = snap.batchRenderState;
            assert.equal(
              bs.completedCount +
                bs.renderingCount +
                bs.queuedCount +
                bs.waitingForCapacityCount +
                bs.failedCount +
                bs.cancelledCount,
              bs.totalRequested
            );
            if (bs.status === "running") {
              assert.ok(
                snap.capText.includes(` / ${profile.expectedCap} · Sedang render: ${bs.renderingCount} · Menunggu giliran:`),
                `Unexpected batch capacity label for tier ${profile.expectedCap}: ${snap.capText}`
              );
              sawDynamicCapacityInUi = true;
            }
            if (bs.status === "completed" && snap.queueSnapshot?.activeCount === 0 && snap.queueSnapshot?.queuedCount === 0) {
              finalState = snap;
              break;
            }
          }
        }

        assert.ok(finalState, `Tier ${profile.expectedCap} batch 100 did not complete cleanly`);
        assert.equal(finalState.batchRenderState.completedCount, 100);
        assert.equal(finalState.batchRenderState.failedCount, 0);
        assert.equal(finalState.batchRenderState.cancelledCount, 0);
        assert.equal(maxObservedPending, profile.expectedCap);
        assert.equal(maxObservedActivePlusPending, profile.expectedCap + 1);
        assert.equal(stubCoordinator.getPeakConcurrent(), 1);
        assert.equal(sawDynamicCapacityInUi, true);
        if (profile.expectedCap === 48) {
          assert.equal(checkedLiveLogProtection, true, "Must verify RenderLogStore live protection at tier 48");
        }

        summaryByTier.push({
          capacity: profile.expectedCap,
          tier: profile.tier,
          maxObservedPending,
          maxObservedActivePlusPending,
          burstIpcOnStart: burstCountsAfterStart,
        });
      } finally {
        if (!studioWindow.isDestroyed()) studioWindow.destroy();
        await controller.dispose().catch(() => {});
        await previewManager.disposeActiveSession().catch(() => {});
      }
    }

    // Also verify mid-batch failure resilience & UI cancel cleanly under tier 48
    {
      const decision48 = resolveQueueCapacityPolicy({
        totalMemoryBytes: 64 * GIB_BYTES,
        freeMemoryBytes: 24 * GIB_BYTES,
      });
      const win = new BrowserWindow({
        width: 1280,
        height: 800,
        show: false,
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
      const pm = new PreviewContainerManager(() => {});
      pm.attachHostWindow(win);
      const failCoord = createFastStubCoordinator({ delayMs: 8, failIndices: [5] });
      const ctrl = registerStudioIpcHandlers(win, studioOrigin, pm, failCoord, {
        queueCapacityDecision: decision48,
      });

      try {
        await win.loadFile(studioHtmlPath);
        await sleep(200);
        await ctrl.importBatchHtmlFiles(htmlPaths100, false);
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [outDir] });
        await win.webContents.executeJavaScript(`document.getElementById("btnChooseOutput").click()`);
        await sleep(100);

        // 1. Run batch 100 with comp #5 failing -> remaining 99 still complete!
        await win.webContents.executeJavaScript(`document.getElementById("btnQueueAllValid").click()`);
        let settledFail = null;
        for (let i = 0; i < 300; i += 1) {
          await sleep(60);
          const bs = await win.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState().batchRenderState`);
          if (bs?.status === "completed") {
            settledFail = bs;
            break;
          }
        }
        assert.ok(settledFail);
        assert.equal(settledFail.completedCount, 99);
        assert.equal(settledFail.failedCount, 1);

        // 2. Start batch 100 again and cancel via #btnCancelBatch while 48 pending + 1 active + 51 waiting!
        await win.webContents.executeJavaScript(`document.getElementById("btnQueueAllValid").click()`);
        await sleep(40);
        await win.webContents.executeJavaScript(`document.getElementById("btnCancelBatch").click()`);

        let settledCancel = null;
        for (let i = 0; i < 100; i += 1) {
          await sleep(40);
          const st = await win.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState()`);
          if (
            st.batchRenderState?.status === "cancelled" &&
            st.queueSnapshot?.activeCount === 0 &&
            st.queueSnapshot?.queuedCount === 0
          ) {
            settledCancel = st.batchRenderState;
            break;
          }
        }
        assert.ok(settledCancel, "Tier 48 cancelBatch must settle cleanly");
        assert.equal(settledCancel.waitingForCapacityCount, 0);
        assert.equal(
          settledCancel.completedCount + settledCancel.failedCount + settledCancel.cancelledCount,
          100
        );
      } finally {
        if (!win.isDestroyed()) win.destroy();
        await ctrl.dispose().catch(() => {});
        await pm.disposeActiveSession().catch(() => {});
      }
    }

    console.log("DYNAMIC_QUEUE_CAPACITY_E2E_VERIFIED:", JSON.stringify({
      hostStartupDecision: osDecision,
      tiersVerified: summaryByTier,
    }));
    return 0;
  } finally {
    dialog.showOpenDialog = origShowOpenDialog;
    const leftovers = queryMediaAndWorkerProcesses().filter(
      (p) =>
        (p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe") &&
        ((p.CommandLine || "").toLowerCase().includes("mf-e2e-dyncap-") ||
          (p.CommandLine || "").toLowerCase().includes("mf-motion-gen"))
    );
    assert.equal(leftovers.length, 0, `Orphan media/worker processes remained: ${JSON.stringify(leftovers)}`);
    purgeSessionDirectorySync(workDir);
  }
}
