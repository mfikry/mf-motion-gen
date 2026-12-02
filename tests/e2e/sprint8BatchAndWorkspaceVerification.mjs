import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dialog } from "electron";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";
import { computeFileSha256Sync, purgeSessionDirectorySync } from "../../dist/main/import/sessionFsUtils.js";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import { saveProjectArchive } from "../../dist/main/project/projectArchiveService.js";
import { validateCompositionPreflight } from "../../dist/main/validation/hostPreflightValidator.js";
import { buildSyntheticZip } from "../helpers/zipTestHelper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const workRoot = path.join(repoRoot, "tmp", "sprint8-e2e");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function ffprobeJson(filePath) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", filePath],
    { encoding: "utf8" }
  );
  if (res.status !== 0) {
    throw new Error(`ffprobe failed (${res.status}): ${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

/**
 * Self-contained standalone HTML composition (inline GSAP, zero external asset folder required)
 * reflecting primary Gemini AI Studio workflow.
 */
function buildStandaloneGsapHtml(options = {}) {
  const gsapCode = fs.readFileSync(
    path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
    "utf8"
  );
  const fpsAttr = options.omitFps ? "" : `data-fps="${options.fpsAttr ?? "30"}"`;
  const durationAttr = `data-duration="${options.durationSec ?? 0.6}"`;
  const width = options.width ?? 640;
  const height = options.height ?? 360;
  const extraImg = options.withAssetImg
    ? `<img src="./assets/logo.svg" style="position:absolute;top:12px;left:12px;width:48px;height:48px;" />`
    : "";
  const scriptTag = options.useExternalLocalGsap
    ? `<script src="./assets/gsap.min.js"></script>`
    : `<script>${gsapCode}</script>`;

  const boxOrCard = options.withAutoFixBug
    ? `<div id="card" class="reveal-card" style="position:absolute;left:40px;top:40px;width:120px;height:80px;background:#38bdf8;opacity:0;">FIX</div>`
    : `<div id="box" style="position:absolute;left:40px;top:140px;width:80px;height:80px;background:${options.boxColor ?? "#22d3ee"};"></div>`;

  const animScript = options.withAutoFixBug
    ? `gsap.to("#card", { opacity: 1, duration: 0.3, paused: true });
       window.__timelines = window.__timelines || {};
       window.__timelines["main"] = gsap.timeline({ paused: true }).to("#card", { x: 180, duration: ${options.durationSec ?? 0.6}, ease: "none" }, 0);`
    : `window.__timelines = window.__timelines || {};
       const tl = gsap.timeline({ paused: true });
       tl.to("#box", { x: 260, duration: ${options.durationSec ?? 0.6}, ease: "none" }, 0);
       window.__timelines["main"] = tl;`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  ${scriptTag}
</head>
<body style="margin:0;width:${width}px;height:${height}px;background:#0a1428;overflow:hidden;">
  <div id="root" data-composition-id="${options.compId ?? "main"}" data-start="0" ${durationAttr} data-width="${width}" data-height="${height}" ${fpsAttr}>
    ${extraImg}
    ${boxOrCard}
  </div>
  <script>${animScript}</script>
</body>
</html>`;
}

export async function runElectronVerification({
  BrowserWindow,
  RenderCoordinator,
  PINNED_RUNTIME,
}) {
  purgeSessionDirectorySync(workRoot);
  fs.mkdirSync(workRoot, { recursive: true });

  const consoleErrors = [];
  const securityViolations = [];
  const unhandledRejections = [];
  process.on("unhandledRejection", (reason) => unhandledRejections.push(String(reason)));

  const studioHtmlPath = path.join(repoRoot, "src", "renderer", "index.html");
  const studioOrigin = pathToFileURL(studioHtmlPath).href;

  const studioWindow = new BrowserWindow({
    width: 1400,
    height: 920,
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

  studioWindow.webContents.on("console-message", (d) => {
    if (d && d.level >= 3) consoleErrors.push(d.message);
  });

  const previewManager = new PreviewContainerManager((violation) => {
    securityViolations.push(violation);
  });
  previewManager.attachHostWindow(studioWindow);
  const coordinator = new RenderCoordinator();
  const controller = registerStudioIpcHandlers(
    studioWindow,
    studioOrigin,
    previewManager,
    coordinator
  );

  try {
    await studioWindow.loadFile(studioHtmlPath);
    await sleep(400);

    // ------------------------------------------------------------------
    // 1. ISSUE 1: Filename with spaces (`4 fhd.html`, `my animation final.html`),
    //    nested space folder, & Unicode filename — preview + seek + render!
    // ------------------------------------------------------------------
    console.log("[Sprint8] Step 1: Space/Unicode filename URL encoding, Preview, Seek & Render (`4 fhd.html`)");
    const spaceDir = path.join(workRoot, "space_single");
    fs.mkdirSync(spaceDir, { recursive: true });
    const fourFhdPath = path.join(spaceDir, "4 fhd.html");
    const animFinalPath = path.join(spaceDir, "my animation final.html");
    fs.writeFileSync(fourFhdPath, buildStandaloneGsapHtml({ durationSec: 0.5, fpsAttr: "30", width: 640, height: 360 }));
    fs.writeFileSync(animFinalPath, buildStandaloneGsapHtml({ durationSec: 0.5, fpsAttr: "30", boxColor: "#a855f7" }));

    // Open `4 fhd.html` as single Original File
    const singleFourFhd = await controller.importBatchHtmlFiles([fourFhdPath], false);
    assert.equal(singleFourFhd.ok, true);
    assert.equal(singleFourFhd.session.sourceMode, "original_file");
    assert.equal(singleFourFhd.session.entryFile, "4 fhd.html");
    assert.ok(singleFourFhd.session.entryUrl.endsWith("/4%20fhd.html"), `Expected encoded %20 URL, got ${singleFourFhd.session.entryUrl}`);
    assert.equal(securityViolations.length, 0, "4 fhd.html must load without network/navigation blocks");

    // Seek `4 fhd.html` preview cleanly
    const seekFour = await previewManager.seekPreview(singleFourFhd.session.sessionId, 0.25);
    assert.equal(seekFour.seekSupported, true);
    const boxTransformFour = await previewManager.getActiveSession().view.webContents.executeJavaScript(
      `getComputedStyle(document.getElementById("box")).transform`
    );
    assert.ok(boxTransformFour && boxTransformFour !== "none", "4 fhd.html timeline seek must update DOM transform");

    // Render `4 fhd.html` cleanly through HyperFramesProducerAdapter + FFmpeg
    const fourOutPath = path.join(workRoot, "4_fhd_render.mp4");
    const fourRenderRes = await studioWindow.webContents.executeJavaScript(`
      window.mfStudio.startSessionRender({
        sessionId: ${JSON.stringify(singleFourFhd.session.sessionId)},
        format: "mp4",
        quality: "draft",
        fps: { num: 30, den: 1 }
      })
    `);
    assert.equal(fourRenderRes.status, "complete", `4 fhd.html render must succeed: ${fourRenderRes.errorMessage}`);
    const probeFour = ffprobeJson(fourRenderRes.outputPath);
    assert.equal(probeFour.streams.find((s) => s.codec_type === "video")?.codec_name, "h264");
    void fourOutPath;

    // Also verify nested space path & Unicode filename load cleanly in Preview without violations
    const folderSpaceRoot = path.join(workRoot, "folder_space_unicode");
    fs.mkdirSync(path.join(folderSpaceRoot, "folder with space"), { recursive: true });
    fs.writeFileSync(
      path.join(folderSpaceRoot, "folder with space", "nested scene final.html"),
      buildStandaloneGsapHtml({ durationSec: 0.4, fpsAttr: "30" })
    );
    fs.writeFileSync(
      path.join(folderSpaceRoot, "animasi ✨.html"),
      buildStandaloneGsapHtml({ durationSec: 0.4, fpsAttr: "30", boxColor: "#10b981" })
    );
    const pendSpace = await controller.importProjectFromFolder(folderSpaceRoot, false);
    assert.equal(pendSpace.needsEntrySelection, true);
    const commitSpace = await controller.confirmImportCandidates(pendSpace.pendingImportId, [
      "folder with space/nested scene final.html",
      "animasi ✨.html",
    ]);
    assert.equal(commitSpace.ok, true);
    assert.ok(commitSpace.session.entryUrl.includes("nested%20scene%20final.html"));
    const switchUnicode = await controller.switchActiveComposition(commitSpace.workspace.compositions[1].compositionId);
    assert.equal(switchUnicode.ok, true);
    assert.ok(switchUnicode.session.entryUrl.includes("%E2%9C%A8"));
    assert.equal(securityViolations.length, 0);

    // ------------------------------------------------------------------
    // 2. ISSUE 4: Standalone Batch HTML Import (zero extra asset files needed)
    //    including colliding names + spaces + 1 Unknown FPS + 1 blocked HTML
    // ------------------------------------------------------------------
    console.log("[Sprint8] Step 2: Standalone Batch HTML multi-select import");
    const batchDirA = path.join(workRoot, "standalone_a");
    const batchDirB = path.join(workRoot, "standalone_b");
    fs.mkdirSync(batchDirA, { recursive: true });
    fs.mkdirSync(batchDirB, { recursive: true });

    const stA = path.join(batchDirA, "Logo Animation.html");
    const stB = path.join(batchDirB, "Logo Animation.html");
    const stUnknown = path.join(batchDirB, "Draft Unknown FPS.html");
    const stBad = path.join(batchDirA, "bad_cdn.html");

    fs.writeFileSync(stA, buildStandaloneGsapHtml({ durationSec: 0.9, fpsAttr: "30", boxColor: "#38bdf8" }));
    fs.writeFileSync(stB, buildStandaloneGsapHtml({ durationSec: 0.5, fpsAttr: "24", boxColor: "#ef4444", withAutoFixBug: true }));
    fs.writeFileSync(stUnknown, buildStandaloneGsapHtml({ durationSec: 0.4, omitFps: true }));
    fs.writeFileSync(stBad, `<!doctype html><html><body><div data-composition-id="x" data-duration="1" data-width="640" data-height="360"></div><script src="https://cdn.example.com/gsap.js"></script></body></html>`);

    const batchRes = await controller.importBatchHtmlFiles([stA, stB, stUnknown, stBad], false);
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.workspace.compositions.length, 3);
    assert.equal(batchRes.batchReport[3].ok, false);
    assert.equal(batchRes.batchReport[3].status, "preflight_blocked");
    assert.notEqual(
      batchRes.workspace.compositions[0].title,
      batchRes.workspace.compositions[1].title,
      "Colliding standalone filenames must get distinct titles"
    );

    // ------------------------------------------------------------------
    // 3. ISSUE 3: Add to Project vs Replace Project (Folder A -> Add Folder B)
    //    via UI triggers & composition switcher A <-> B + working copy persistence
    // ------------------------------------------------------------------
    console.log("[Sprint8] Step 3: Import Folder A then + Add to Project -> Add Folder B via UI");
    const folderA = path.join(workRoot, "FolderA");
    const folderB = path.join(workRoot, "FolderB");
    fs.mkdirSync(folderA, { recursive: true });
    fs.mkdirSync(folderB, { recursive: true });
    fs.writeFileSync(
      path.join(folderA, "alpha.html"),
      buildStandaloneGsapHtml({ durationSec: 0.9, fpsAttr: "30", boxColor: "#38bdf8" })
    );
    fs.writeFileSync(
      path.join(folderB, "beta.html"),
      buildStandaloneGsapHtml({ durationSec: 0.5, fpsAttr: "24", boxColor: "#fbbf24", withAutoFixBug: true })
    );

    // Import Folder A as base project (Replace)
    const importedA = await controller.importProjectFromFolder(folderA, false);
    assert.equal(importedA.ok, true);
    assert.equal(importedA.workspace.compositions.length, 1);
    const compAId = importedA.workspace.compositions[0].compositionId;

    // Now simulate PO clicking `+ Add to Project` -> `Add Folder...` selecting Folder B
    const origShowOpenDialog = dialog.showOpenDialog;
    try {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folderB] });
      await studioWindow.webContents.executeJavaScript(`(() => {
        document.getElementById("btnAddToProject").click();
        document.getElementById("btnAddFolder").click();
      })()`);
      // Wait for pending entry checklist drawer & click Import Selected
      for (let i = 0; i < 30; i++) {
        await sleep(50);
        const visible = await studioWindow.webContents.executeJavaScript(
          `!document.getElementById("entryPickerDrawer").classList.contains("hidden")`
        );
        if (visible) break;
      }
      await studioWindow.webContents.executeJavaScript(`document.getElementById("btnConfirmEntryPick").click()`);
      for (let i = 0; i < 40; i++) {
        await sleep(50);
        const count = await studioWindow.webContents.executeJavaScript(
          `window.__mfWorkbenchUi.getState().workspace?.compositions.length || 0`
        );
        if (count >= 2) break;
      }
    } finally {
      dialog.showOpenDialog = origShowOpenDialog;
    }

    const wsAfterAdd = controller.getWorkspaceSnapshot();
    assert.equal(wsAfterAdd.compositions.length, 2, "Add Folder B must preserve Folder A composition");
    const compBId = wsAfterAdd.compositions[1].compositionId;

    // Also add 1 Unknown FPS standalone HTML via + Add HTML to test skipping in Batch Queue All Valid
    const addUnknownRes = await controller.importBatchHtmlFiles([stUnknown], true);
    assert.equal(addUnknownRes.ok, true);
    assert.equal(addUnknownRes.workspace.compositions.length, 3);
    const compUnknownId = addUnknownRes.workspace.compositions[2].compositionId;

    // Switch A <-> B cleanly via UI composition list & confirm both working copies persist
    await sleep(150);
    await studioWindow.webContents.executeJavaScript(`
      document.querySelector('#listCompositions .comp-item[data-composition-id="${compBId}"]')?.click()
    `);
    for (let i = 0; i < 30; i++) {
      await sleep(50);
      if (controller.getWorkspaceSnapshot().activeCompositionId === compBId) break;
    }
    assert.equal(controller.getWorkspaceSnapshot().activeCompositionId, compBId);
    const compBStageDir = previewManager.getActiveSession().stageDir;

    // Apply Code Diff on Comp B working copy while idle -> original FolderB untouched
    const diagFixB = previewManager.getActiveSession().analysis?.diagnostics.find((d) => d.canAutoFix);
    if (diagFixB) {
      const diffB = await previewManager.previewDiagnosticDiff(previewManager.getActiveSession().sessionId, diagFixB.id);
      const appB = await studioWindow.webContents.executeJavaScript(`
        window.mfStudio.confirmApplyDiagnosticFix(${JSON.stringify(previewManager.getActiveSession().sessionId)}, ${JSON.stringify(diffB.proposalId)})
      `);
      assert.equal(appB.ok, true);
    }

    // Configure per-comp export settings: Comp A = MP4 30fps, Comp B = MP4 24fps
    controller.updateCompositionExportSettings(compAId, {
      format: "mp4",
      quality: "draft",
      fpsMode: "source",
      fps: { num: 30, den: 1 },
      crf: null,
    });
    controller.updateCompositionExportSettings(compBId, {
      format: "mp4",
      quality: "draft",
      fpsMode: "explicit",
      fps: { num: 24, den: 1 },
      crf: null,
    });

    // Switch back to Comp A & confirm Comp B working copy STILL exists on disk
    await studioWindow.webContents.executeJavaScript(`
      document.querySelector('#listCompositions .comp-item[data-composition-id="${compAId}"]')?.click()
    `);
    for (let i = 0; i < 30; i++) {
      await sleep(50);
      if (controller.getWorkspaceSnapshot().activeCompositionId === compAId) break;
    }
    assert.equal(controller.getWorkspaceSnapshot().activeCompositionId, compAId);
    assert.equal(fs.existsSync(path.join(compBStageDir, "beta.html")), true, "Comp B working copy must stay intact after switching to Comp A");

    // Verify TopBar Replace vs Add discoverability tooltips exist
    const uxHelp = await studioWindow.webContents.executeJavaScript(`({
      addTitle: document.getElementById("btnAddToProject").title,
      folderTitle: document.getElementById("btnImportFolder").title,
      compHint: document.getElementById("lblCompWorkspaceHint").textContent,
    })`);
    assert.match(uxHelp.addTitle, /TANPA mengganti/i);
    assert.match(uxHelp.folderTitle, /mengganti project/i);
    assert.match(uxHelp.compHint, /mengganti project/i);

    // ------------------------------------------------------------------
    // 4. ISSUE 2 + ISSUE 4: Click `Queue All Valid` in UI, verify realtime status,
    //    Job 1 -> Job 2 transition reset, Render A while Preview shows B, and Batch Summary
    // ------------------------------------------------------------------
    console.log("[Sprint8] Step 4: Realtime Batch Progress, Job1->Job2 reset, Mid-Render Switch, Batch Summary");
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnQueueAllValid").click()`);

    // Poll UI rapidly to capture active render states across Job 1 and Job 2
    const seenOutcomesDuringRender = [];
    const seenStages = new Set();
    let switchedPreviewMidRender = false;
    let sawJob2Active = false;
    let finalUiState = null;

    for (let i = 0; i < 240; i++) {
      await sleep(150);
      const snap = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState()`);
      const q = snap.queueSnapshot;
      if (q && (q.activeCount > 0 || q.queuedCount > 0)) {
        seenOutcomesDuringRender.push(snap.renderOutcomeText);
        if (snap.renderStageText) seenStages.add(snap.renderStageText);
        // Must NEVER show stale "Siap" once queue is active
        assert.notEqual(snap.renderOutcomeText, "Siap", "Status label must not stay 'Siap' while rendering");

        const activeNow = q.items.find((x) => x.status === "rendering");
        if (activeNow && activeNow.compositionId === compAId && !switchedPreviewMidRender) {
          switchedPreviewMidRender = true;
          const midSw = await controller.switchActiveComposition(compBId);
          assert.equal(midSw.ok, true, "Switching Preview A -> B mid-render must succeed cleanly");
        }
        if (activeNow && activeNow.compositionId === compBId) {
          sawJob2Active = true;
          assert.ok(
            !snap.renderOutcomeText.startsWith("Completed ("),
            `Job 2 outcome must reset rather than holding Job 1 Completed state: "${snap.renderOutcomeText}"`
          );
        }
      } else if (snap.lastBatchSummary && snap.lastBatchSummary.totalJobs === 2) {
        finalUiState = snap;
        break;
      }
    }

    assert.equal(switchedPreviewMidRender, true, "Must have switched Preview to Comp B while Comp A rendered");
    assert.equal(sawJob2Active, true, "Job 2 must visibly transition to active rendering state");
    assert.ok(seenStages.size >= 1, "Must observe live mapped stage labels");
    assert.ok(finalUiState && finalUiState.lastBatchSummary, "Batch Render Summary must populate on completion");

    const summary = finalUiState.lastBatchSummary;
    assert.equal(summary.totalJobs, 2);
    assert.equal(summary.completed, 2);
    assert.equal(summary.failed, 0);
    assert.equal(summary.cancelled, 0);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.skippedItems[0].compositionId, compUnknownId);
    assert.ok(summary.totalElapsedMs > 0);
    assert.equal(summary.jobs.length, 2);
    for (const j of summary.jobs) {
      assert.equal(j.status, "complete");
      assert.ok(fs.existsSync(j.outputPath));
      const p = ffprobeJson(j.outputPath);
      assert.equal(p.streams.find((s) => s.codec_type === "video")?.codec_name, "h264");
    }

    const summaryDomVisible = await studioWindow.webContents.executeJavaScript(
      `!document.getElementById("batchSummaryBox").classList.contains("hidden") && document.getElementById("lblBatchSummaryStats").textContent`
    );
    assert.ok(summaryDomVisible && summaryDomVisible.includes("Completed: 2") && summaryDomVisible.includes("Dilewati: 1"));

    // ------------------------------------------------------------------
    // 5. Save Multi-Composition .mfproj -> Delete Originals -> Reopen
    // ------------------------------------------------------------------
    console.log("[Sprint8] Step 5: Save Multi-Composition .mfproj -> Reopen");
    const multiMfproj = path.join(workRoot, "sprint8_multi_uat.mfproj");
    const activeSess = previewManager.getActiveSession();
    const savedMulti = await controller.saveProjectToPath(
      activeSess.sessionId,
      multiMfproj,
      { format: "mp4", quality: "draft", fpsMode: "explicit", fps: { num: 24, den: 1 }, crf: null },
      "Sprint 8 Multi Studio"
    );
    assert.equal(savedMulti.ok, true);
    assert.equal(savedMulti.workspace.compositions.length, 3);

    purgeSessionDirectorySync(folderA);
    purgeSessionDirectorySync(folderB);

    const reopenedMulti = await controller.openProjectFromPath(multiMfproj);
    assert.equal(reopenedMulti.ok, true);
    assert.equal(reopenedMulti.workspace.compositions.length, 3);
    assert.equal(reopenedMulti.workspace.activeCompositionId, compBId);
    assert.deepEqual(reopenedMulti.restoredExportSettings.fps, { num: 24, den: 1 });

    // ------------------------------------------------------------------
    // 6. Optional Robustness: Cross-Composition Local Asset Isolation & Sprint 7 Archive Compat
    // ------------------------------------------------------------------
    console.log("[Sprint8] Step 6: Optional local asset isolation & Sprint 7 1-comp compat");
    const legacyDir = path.join(workRoot, "legacy_s7");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "index.html"), buildStandaloneGsapHtml({ durationSec: 0.4 }));
    const preLegacy = validateCompositionPreflight(legacyDir, { entryFile: "index.html" });
    const legacyMfproj = path.join(workRoot, "legacy_sprint7.mfproj");
    await saveProjectArchive({
      targetMfprojPath: legacyMfproj,
      appVersion: "2.0.0-alpha.1",
      projectTitle: "Legacy S7",
      compositionId: "comp-1",
      compositionTitle: "Legacy Comp",
      importKind: "paste",
      sourceMode: "working_copy",
      stageDir: legacyDir,
      entryFile: "index.html",
      workingCopyModified: false,
      sourceDigestSha256: null,
      preflight: preLegacy,
      exportSettings: { format: "mp4", quality: "high", fpsMode: "source", fps: { num: 30, den: 1 }, crf: 18 },
    });
    purgeSessionDirectorySync(legacyDir);

    const openedLegacy = await controller.openProjectFromPath(legacyMfproj);
    assert.equal(openedLegacy.ok, true);
    assert.equal(openedLegacy.workspace.compositions.length, 1);
    assert.equal(openedLegacy.workspace.activeCompositionId, "comp-1");

    // Check asset sha integrity untouched on optional asset folder import
    const optAssetDirA = path.join(workRoot, "opt_asset_a");
    const optAssetDirB = path.join(workRoot, "opt_asset_b");
    for (const [d, col] of [[optAssetDirA, "#38bdf8"], [optAssetDirB, "#ef4444"]]) {
      fs.mkdirSync(path.join(d, "assets"), { recursive: true });
      fs.copyFileSync(
        path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
        path.join(d, "assets", "gsap.min.js")
      );
      fs.writeFileSync(path.join(d, "assets", "logo.svg"), `<svg xmlns="http://www.w3.org/2000/svg"><circle r="10" fill="${col}"/></svg>`);
      fs.writeFileSync(path.join(d, "index.html"), buildStandaloneGsapHtml({ withAssetImg: true, useExternalLocalGsap: true, durationSec: 0.4 }));
    }
    const batchOpt = await controller.importBatchHtmlFiles([path.join(optAssetDirA, "index.html"), path.join(optAssetDirB, "index.html")], false);
    assert.equal(batchOpt.ok, true);
    assert.equal(batchOpt.workspace.compositions.length, 2);
    assert.equal(
      computeFileSha256Sync(path.join(previewManager.getActiveSession().stageDir, "assets", "logo.svg")),
      computeFileSha256Sync(path.join(optAssetDirA, "assets", "logo.svg"))
    );

    assert.equal(consoleErrors.length, 0, `Renderer errors: ${consoleErrors.join(" | ")}`);
    assert.equal(unhandledRejections.length, 0, `Unhandled rejections: ${unhandledRejections.join(" | ")}`);
    assert.ok(PINNED_RUNTIME.hyperframesEngineVersion);
    console.log("SPRINT_8_BATCH_WORKSPACE_PASS");
    return 0;
  } finally {
    await controller.dispose().catch(() => {});
    if (!studioWindow.isDestroyed()) studioWindow.destroy();
    purgeSessionDirectorySync(workRoot);
  }
}
