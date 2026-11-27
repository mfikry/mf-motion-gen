import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";
import { extractZipSecurely } from "../../dist/main/import/secureZipExtractor.js";
import { computeFileSha256Sync, purgeSessionDirectorySync } from "../../dist/main/import/sessionFsUtils.js";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import { openProjectArchive } from "../../dist/main/project/projectArchiveService.js";
import { buildSyntheticZip } from "../helpers/zipTestHelper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const workRoot = path.join(repoRoot, "tmp", "sprint7-e2e");

const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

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

function buildGsapCompositionHtml(options = {}) {
  const gsapCode = fs.readFileSync(
    path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
    "utf8"
  );
  const fpsAttr = options.omitFps ? "" : `data-fps="${options.fpsAttr ?? "30"}"`;
  const durationAttr = `data-duration="${options.durationSec ?? 1}"`;
  const extraCss = options.withAssetLink ? `<link rel="stylesheet" href="./styles/main.css" />` : "";
  const extraImg = options.withAssetImg ? `<img src="./assets/logo.svg" style="position:absolute;top:10px;left:10px;width:48px;height:48px;" />` : "";
  const animDiagnosticBug = options.withAutoFixBug
    ? `<div id="card" class="reveal-card" style="position:absolute;left:40px;top:40px;width:120px;height:80px;background:#38bdf8;opacity:0;">FIX</div>`
    : `<div id="box" style="position:absolute;left:40px;top:140px;width:80px;height:80px;background:#22d3ee;"></div>`;

  const scriptTag = options.inlineGsap
    ? `<script>${gsapCode}</script>`
    : `<script src="./assets/gsap.min.js"></script>`;

  const animScript = options.withAutoFixBug
    ? `gsap.to("#card", { opacity: 1, duration: 0.4, paused: true });
       window.__timelines = window.__timelines || {};
       window.__timelines["main"] = gsap.timeline({ paused: true }).to("#card", { x: 200, duration: ${options.durationSec ?? 1}, ease: "none" }, 0);`
    : `window.__timelines = window.__timelines || {};
       const tl = gsap.timeline({ paused: true });
       tl.to("#box", { x: 320, duration: ${options.durationSec ?? 1}, ease: "none" }, 0);
       window.__timelines["main"] = tl;`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  ${extraCss}
  ${scriptTag}
</head>
<body style="margin:0;width:640px;height:360px;background:#0a1428;overflow:hidden;">
  <div id="root" data-composition-id="main" data-start="0" ${durationAttr} data-width="640" data-height="360" ${fpsAttr}>
    ${extraImg}
    ${animDiagnosticBug}
  </div>
  <script>${animScript}</script>
</body>
</html>`;
}

async function smokeTestNpmStartWithRunAsNode() {
  const launcherPath = path.join(repoRoot, "scripts", "start-electron.mjs");
  const childEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    MF_HEADLESS_WINDOW: "1",
  };
  const proc = spawn(process.execPath, [launcherPath], {
    cwd: repoRoot,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d) => {
    stdout += d.toString();
  });
  proc.stderr.on("data", (d) => {
    stderr += d.toString();
  });

  // Give Electron main process up to 3.5s to initialize; failure would exit early with "Cannot find module 'electron'" or similar
  await sleep(3500);
  const earlyExitCode = proc.exitCode;
  if (earlyExitCode !== null) {
    throw new Error(
      `npm start exited prematurely (${earlyExitCode}) under ELECTRON_RUN_AS_NODE=1.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`
    );
  }
  assert.doesNotMatch(stderr, /Cannot find module/i);
  assert.doesNotMatch(stderr, /ELECTRON_RUN_AS_NODE/i);

  // Cleanly stop Electron smoke process tree on Windows so residual process check remains 0
  if (process.platform === "win32" && proc.pid) {
    spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    proc.kill("SIGTERM");
  }
  await sleep(400);
}

export async function runElectronVerification({
  BrowserWindow,
  RenderCoordinator,
  attachApplicationCloseGuard,
  PINNED_RUNTIME,
}) {
  purgeSessionDirectorySync(workRoot);
  fs.mkdirSync(workRoot, { recursive: true });

  const consoleErrors = [];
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
    if (d.level >= 3) consoleErrors.push(d.message);
  });

  const previewManager = new PreviewContainerManager();
  previewManager.attachHostWindow(studioWindow);
  const coordinator = new RenderCoordinator();
  const controller = registerStudioIpcHandlers(studioWindow, studioOrigin, previewManager, coordinator);

  try {
    await studioWindow.loadFile(studioHtmlPath);
    await sleep(400);

    // ------------------------------------------------------------------
    // 1. Pasted HTML + Export Settings (30000/1001 + MOV high) -> Save -> Reopen -> Render
    // ------------------------------------------------------------------
    console.log("[Sprint7] Step 1: Paste + Save + Reopen + MOV render");
    const pasteRes = await controller.createPastedHtmlSession(
      buildGsapCompositionHtml({ inlineGsap: true, durationSec: 0.6 }),
      "Paste Roundtrip"
    );
    assert.equal(pasteRes.ok, true);

    const mfprojPaste = path.join(workRoot, "paste_roundtrip.mfproj");
    const savedPaste = await controller.saveProjectToPath(
      pasteRes.session.sessionId,
      mfprojPaste,
      {
        format: "mov",
        quality: "high",
        fpsMode: "explicit",
        fps: { num: 30000, den: 1001 },
        crf: null,
      },
      "Paste Roundtrip Project"
    );
    assert.equal(savedPaste.ok, true);
    assert.equal(fs.existsSync(mfprojPaste), true);

    const reopenedPaste = await controller.openProjectFromPath(mfprojPaste);
    assert.equal(reopenedPaste.ok, true);
    assert.equal(reopenedPaste.session.sourceMode, "working_copy");
    assert.equal(reopenedPaste.session.importKind, "paste");
    assert.deepEqual(reopenedPaste.restoredExportSettings, {
      format: "mov",
      quality: "high",
      fpsMode: "explicit",
      fps: { num: 30000, den: 1001 },
      crf: null,
    });

    // Apply opened project state into renderer UI and confirm UI selectors/chips restore accurately
    const uiAfterOpen = await studioWindow.webContents.executeJavaScript(`
      (() => {
        window.__mfWorkbenchUi.applySessionStateForTest({
          session: ${JSON.stringify(reopenedPaste.session)},
          project: ${JSON.stringify(reopenedPaste.project)},
          isDirty: false,
          restoredExportSettings: ${JSON.stringify(reopenedPaste.restoredExportSettings)}
        });
        return {
          fmt: document.getElementById("selFormat").value,
          qual: document.getElementById("selQuality").value,
          fpsVal: document.getElementById("selExportFps").value,
          chipText: document.getElementById("chipProjectStatus").textContent,
          saveDisabled: document.getElementById("btnSaveProject").disabled,
          uiState: window.__mfWorkbenchUi.getState()
        };
      })()
    `);
    assert.equal(uiAfterOpen.fmt, "mov");
    assert.equal(uiAfterOpen.qual, "high");
    assert.equal(uiAfterOpen.fpsVal, "30000/1001");
    assert.match(uiAfterOpen.chipText, /paste_roundtrip\.mfproj/);
    assert.match(uiAfterOpen.chipText, /Saved/);
    assert.equal(uiAfterOpen.saveDisabled, false);
    assert.equal(uiAfterOpen.uiState.isDirty, false);

    // Trigger export change -> dirty flag -> Ctrl+S save overwrites existing mfproj cleanly!
    const afterDirtyAndCtrlS = await studioWindow.webContents.executeJavaScript(`
      (async () => {
        const selQuality = document.getElementById("selQuality");
        selQuality.value = "standard";
        selQuality.dispatchEvent(new Event("change"));
        const dirtyBeforeSave = window.__mfWorkbenchUi.getState().isDirty;

        // Dispatch Ctrl+S shortcut
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 50));
          if (!window.__mfWorkbenchUi.getState().isDirty) break;
        }
        return {
          dirtyBeforeSave,
          dirtyAfterCtrlS: window.__mfWorkbenchUi.getState().isDirty,
          chipAfterCtrlS: document.getElementById("chipProjectStatus").textContent
        };
      })()
    `);
    assert.equal(afterDirtyAndCtrlS.dirtyBeforeSave, true);
    assert.equal(afterDirtyAndCtrlS.dirtyAfterCtrlS, false);
    assert.match(afterDirtyAndCtrlS.chipAfterCtrlS, /Saved/);

    // Verify reopened project seeks and renders valid MOV output matching restored 30000/1001
    const seekReopened = await previewManager.seekPreview(reopenedPaste.session.sessionId, 0.3);
    assert.equal(seekReopened.seekSupported, true);
    const outMov = path.join(workRoot, "reopened_paste.mov");
    const renderReopened = await coordinator.render({
      jobId: "sprint7_reopened_mov",
      stageDir: previewManager.getSession(reopenedPaste.session.sessionId).stageDir,
      entryFile: reopenedPaste.session.entryFile,
      outputPath: outMov,
      format: "mov",
      quality: "standard",
      proresProfile: "4444",
      fps: { num: 30000, den: 1001 },
      strictness: "strict",
    });
    assert.equal(renderReopened.execution.result.status, "complete");
    const probeMov = ffprobeJson(outMov);
    assert.equal(probeMov.streams.some((s) => s.codec_type === "video" && s.r_frame_rate === "30000/1001"), true);

    console.log("[Sprint7] Step 1b: Diff + ZIP roundtrip");
    // ------------------------------------------------------------------
    // 1b. Code Diff Fix + ZIP Import -> Save .mfproj -> Reopen
    // ------------------------------------------------------------------
    const zipSrcPath = path.join(workRoot, "sample_import.zip");
    buildSyntheticZip(zipSrcPath, [
      {
        name: "index.html",
        data: buildGsapCompositionHtml({ inlineGsap: true, durationSec: 0.5, withAutoFixBug: true }),
      },
    ]);
    const zipImported = await controller.importProjectFromZip(zipSrcPath);
    assert.equal(zipImported.ok, true);
    const fixableDiag = zipImported.session.analysis?.diagnostics.find((d) => d.canAutoFix);
    if (fixableDiag) {
      const diffPreview = await previewManager.previewDiagnosticDiff(
        zipImported.session.sessionId,
        fixableDiag.id
      );
      const appliedFix = await previewManager.confirmApplyDiagnosticFix(
        zipImported.session.sessionId,
        diffPreview.proposalId
      );
      assert.equal(appliedFix.ok, true);
      assert.equal(appliedFix.session.workingCopyModified, true);
    }
    const mfprojZip = path.join(workRoot, "zip_diff_roundtrip.mfproj");
    await controller.saveProjectToPath(
      zipImported.session.sessionId,
      mfprojZip,
      { format: "mp4", quality: "standard", fpsMode: "source", fps: { num: 30, den: 1 }, crf: 18 },
      "ZIP Diff Project"
    );
    fs.rmSync(zipSrcPath, { force: true });
    const reopenedZip = await controller.openProjectFromPath(mfprojZip);
    assert.equal(reopenedZip.ok, true);
    assert.equal(reopenedZip.session.importKind, "zip");
    if (fixableDiag) {
      assert.equal(reopenedZip.session.workingCopyModified, true);
    }

    // ------------------------------------------------------------------
    // 2. Folder + local assets + Unknown FPS preservation
    // ------------------------------------------------------------------
    const folderProj = path.join(workRoot, "sample_folder");
    fs.mkdirSync(path.join(folderProj, "assets"), { recursive: true });
    fs.mkdirSync(path.join(folderProj, "styles"), { recursive: true });
    fs.copyFileSync(
      path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
      path.join(folderProj, "assets", "gsap.min.js")
    );
    fs.writeFileSync(
      path.join(folderProj, "assets", "logo.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle cx="24" cy="24" r="20" fill="#38bdf8"/></svg>`
    );
    fs.writeFileSync(path.join(folderProj, "assets", "px.png"), Buffer.from(ONE_BY_ONE_PNG_BASE64, "base64"));
    fs.writeFileSync(path.join(folderProj, "styles", "main.css"), `html, body { background: #0f172a; }`);
    fs.writeFileSync(
      path.join(folderProj, "index.html"),
      buildGsapCompositionHtml({ withAssetLink: true, withAssetImg: true, omitFps: true })
    );

    const importedFolder = await controller.importProjectFromFolder(folderProj);
    assert.equal(importedFolder.ok, true);
    assert.equal(importedFolder.session.fps, null);

    const mfprojFolder = path.join(workRoot, "folder_unknown_fps.mfproj");
    await controller.saveProjectToPath(
      importedFolder.session.sessionId,
      mfprojFolder,
      { format: "mp4", quality: "standard", fpsMode: "unset", fps: null, crf: 18 },
      "Folder Unknown FPS"
    );

    // Remove original folder cleanly to prove .mfproj portability
    purgeSessionDirectorySync(folderProj);

    const reopenedFolder = await controller.openProjectFromPath(mfprojFolder);
    assert.equal(reopenedFolder.ok, true);
    assert.equal(reopenedFolder.session.importKind, "folder");
    assert.equal(reopenedFolder.session.fps, null);
    assert.deepEqual(reopenedFolder.restoredExportSettings, {
      format: "mp4",
      quality: "standard",
      fpsMode: "unset",
      fps: null,
      crf: 18,
    });
    assert.equal(reopenedFolder.session.preflight.ok, true);

    console.log("[Sprint7] Step 3: Single HTML original_file check");
    // ------------------------------------------------------------------
    // 3. Single HTML original_file: ONLY verified assets packed, siblings ignored, reopen is working_copy
    // ------------------------------------------------------------------
    const mockDownloads = path.join(workRoot, "MockDownloads");
    fs.mkdirSync(path.join(mockDownloads, "assets"), { recursive: true });
    fs.copyFileSync(
      path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
      path.join(mockDownloads, "assets", "gsap.min.js")
    );
    fs.writeFileSync(
      path.join(mockDownloads, "assets", "logo.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"></svg>`
    );
    const singleHtmlPath = path.join(mockDownloads, "single.html");
    fs.writeFileSync(singleHtmlPath, buildGsapCompositionHtml({ withAssetImg: true, fpsAttr: "30" }));
    fs.writeFileSync(path.join(mockDownloads, "UNRELATED_SECRET.pdf"), "DO NOT COPY");
    fs.writeFileSync(path.join(mockDownloads, "other.html"), "<html></html>");

    const origSingleHash = computeFileSha256Sync(singleHtmlPath);
    const origOpen = await previewManager.openVerifiedDirectory(mockDownloads, {
      entryFile: "single.html",
      title: "single.html",
      sourceMode: "original_file",
      importKind: "html",
    });
    assert.equal(origOpen.ok, true);

    const mfprojSingle = path.join(workRoot, "single_html.mfproj");
    await controller.saveProjectToPath(origOpen.session.sessionId, mfprojSingle, {
      format: "mp4",
      quality: "standard",
      fpsMode: "source",
      fps: { num: 30, den: 1 },
      crf: null,
    });

    const inspectSingle = await extractZipSecurely(mfprojSingle, path.join(workRoot, "inspect_single"));
    const archivedEntries = Object.keys(inspectSingle.fileSha256ByRelPath).sort();
    assert.deepEqual(archivedEntries, [
      "content/comp-1/assets/gsap.min.js",
      "content/comp-1/assets/logo.svg",
      "content/comp-1/single.html",
      "mfproj.manifest.json",
    ]);

    const reopenedSingle = await controller.openProjectFromPath(mfprojSingle);
    assert.equal(reopenedSingle.ok, true);
    assert.equal(reopenedSingle.session.sourceMode, "working_copy");
    assert.equal(computeFileSha256Sync(singleHtmlPath), origSingleHash);

    console.log("[Sprint7] Step 4: Save during active queue & tamper reject");
    // ------------------------------------------------------------------
    // 4. Save does NOT cancel active queue; Corrupted .mfproj rejected safely keeping session intact
    // ------------------------------------------------------------------
    const preOpenStage = previewManager.getSession(reopenedSingle.session.sessionId).stageDir;
    const activeJobResult = await studioWindow.webContents.executeJavaScript(`
      (async () => {
        const sid = ${JSON.stringify(reopenedSingle.session.sessionId)};
        const enq = await window.mfStudio.enqueueRenderJob({
          sessionId: sid,
          format: "mp4",
          quality: "draft",
          fps: { num: 30, den: 1 }
        });
        const saveDuringRender = await window.mfStudio.saveProject({
          sessionId: sid,
          saveAs: false,
          exportSettings: {
            format: "mp4",
            quality: "draft",
            fpsMode: "source",
            fps: { num: 30, den: 1 },
            crf: null
          }
        });
        // Wait for queued render job to complete cleanly without having been cancelled by Save
        for (let i = 0; i < 200; i++) {
          await new Promise((r) => setTimeout(r, 150));
          const snap = await window.mfStudio.getRenderQueueSnapshot();
          const item = snap.items.find((x) => x.jobId === enq.jobId);
          if (item && (item.status === "complete" || item.status === "failed" || item.status === "cancelled")) {
            return { enqJobId: enq.jobId, saveOk: saveDuringRender.ok, finalStatus: item.status };
          }
        }
        return { enqJobId: enq.jobId, saveOk: saveDuringRender.ok, finalStatus: "timeout" };
      })()
    `);
    assert.equal(activeJobResult.saveOk, true);
    assert.equal(activeJobResult.finalStatus, "complete");

    // Corrupted/tampered .mfproj rejection keeps active session alive
    const tamperedBundle = await openProjectArchive(mfprojSingle, path.join(workRoot, "tamper_src"));
    const badPath = path.join(workRoot, "tampered.mfproj");
    buildSyntheticZip(badPath, [
      { name: "mfproj.manifest.json", data: JSON.stringify(tamperedBundle.manifest) },
      { name: "content/comp-1/single.html", data: "<html>TAMPERED</html>" },
      {
        name: "content/comp-1/assets/gsap.min.js",
        data: fs.readFileSync(path.join(tamperedBundle.contentDir, "assets", "gsap.min.js")),
      },
      {
        name: "content/comp-1/assets/logo.svg",
        data: fs.readFileSync(path.join(tamperedBundle.contentDir, "assets", "logo.svg")),
      },
    ]);
    const badOpen = await controller.openProjectFromPath(badPath);
    assert.equal(badOpen.ok, false);
    assert.equal(badOpen.errorCode, "PROJECT_INTEGRITY_MISMATCH");
    assert.ok(previewManager.getSession(reopenedSingle.session.sessionId), "Active session must remain open");
    assert.equal(fs.existsSync(preOpenStage), true);

    console.log("[Sprint7] Step 5: Open/Replace cancels queue & npm start smoke check");
    // ------------------------------------------------------------------
    // 5. Opening another project while queue active cancels queue cleanly & purges old dir
    // ------------------------------------------------------------------
    const activeSid = reopenedSingle.session.sessionId;
    const oldExtractDir = path.dirname(preOpenStage);
    const enqueueToCancel = await studioWindow.webContents.executeJavaScript(`
      window.mfStudio.enqueueRenderJob({
        sessionId: ${JSON.stringify(activeSid)},
        format: "mp4",
        quality: "high",
        fps: { num: 30, den: 1 }
      })
    `);
    await sleep(350);
    const switched = await controller.openProjectFromPath(mfprojPaste);
    assert.equal(switched.ok, true);
    await sleep(400);
    const queueAfterSwitch = await studioWindow.webContents.executeJavaScript(`
      window.mfStudio.getRenderQueueSnapshot()
    `);
    const prevJob = queueAfterSwitch.items.find((x) => x.jobId === enqueueToCancel.jobId);
    assert.ok(prevJob && prevJob.status === "cancelled", `Expected old job cancelled, got ${prevJob?.status}`);
    assert.equal(fs.existsSync(oldExtractDir), false, "Old extracted .mfproj temp directory must be purged on replace");

    await previewManager.disposeActiveSession();
    assert.equal(previewManager.getActiveSession(), null);

    // Verify `npm start` launcher cleanly strips ELECTRON_RUN_AS_NODE=1 and spawns Electron
    await smokeTestNpmStartWithRunAsNode();

    // Release main test window & IPC handlers cleanly before isolated Application Close Guard checks
    await controller.dispose();
    if (!studioWindow.isDestroyed()) studioWindow.destroy();

    // ------------------------------------------------------------------
    // 6. Application Close Guard Verification (Clean, Dirty, Active Queue)
    // ------------------------------------------------------------------
    console.log("[Sprint7] Step 6: Application Close Guard checks (Clean, Dirty, Active Queue)");
    const createGuardedWindow = async (promptDecisionFn) => {
      const w = new BrowserWindow({
        width: 1100,
        height: 760,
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
      const pm = new PreviewContainerManager();
      pm.attachHostWindow(w);
      const rc = new RenderCoordinator();
      const ctrl = registerStudioIpcHandlers(w, studioOrigin, pm, rc);
      attachApplicationCloseGuard(w, ctrl, promptDecisionFn);
      await w.loadFile(studioHtmlPath);
      await sleep(250);
      return { w, pm, rc, ctrl };
    };

    // 6a. Clean Project -> closes immediately with ZERO prompt
    {
      const promptsSeen = [];
      const { w, ctrl } = await createGuardedWindow(async (ctx) => {
        promptsSeen.push(ctx);
        return "cancel";
      });
      const cleanSession = await ctrl.createPastedHtmlSession(
        buildGsapCompositionHtml({ inlineGsap: true, durationSec: 0.5 }),
        "CloseGuardClean"
      );
      assert.equal(cleanSession.ok, true);
      assert.equal(ctrl.getCloseGuardState().needsPrompt, false);
      const closedPromise = new Promise((resolve) => w.once("closed", resolve));
      w.close();
      await closedPromise;
      assert.equal(promptsSeen.length, 0, "Clean project must close without prompt");
      assert.equal(w.isDestroyed(), true);
      await ctrl.dispose();
    }

    // 6b. Dirty Project -> Cancel preserves state; Save & Close persists edits before closing
    {
      const promptsSeen = [];
      let nextDecision = "cancel";
      const { w, ctrl } = await createGuardedWindow(async (ctx) => {
        promptsSeen.push(ctx);
        return nextDecision;
      });
      const dirtyLoaded = await ctrl.createPastedHtmlSession(
        buildGsapCompositionHtml({ inlineGsap: true, durationSec: 0.5 }),
        "CloseGuardDirty"
      );
      assert.equal(dirtyLoaded.ok, true);

      const guardMfproj = path.join(workRoot, "close_guard_dirty.mfproj");
      await ctrl.saveProjectToPath(
        dirtyLoaded.session.sessionId,
        guardMfproj,
        { format: "mp4", quality: "standard", fpsMode: "source", fps: { num: 30, den: 1 }, crf: 18 },
        "Close Guard Project"
      );

      // Make project dirty via UI controls so syncProjectUiState pushes dirty=true + quality=high
      await w.webContents.executeJavaScript(`
        (() => {
          window.__mfWorkbenchUi.applySessionStateForTest({
            session: ${JSON.stringify(dirtyLoaded.session)},
            project: ${JSON.stringify(ctrl.getActiveProjectSummary(false))},
            isDirty: false,
            restoredExportSettings: { format: "mp4", quality: "standard", fpsMode: "source", fps: { num: 30, den: 1 }, crf: 18 }
          });
          const q = document.getElementById("selQuality");
          q.value = "high";
          q.dispatchEvent(new Event("change"));
        })()
      `);
      await sleep(200);
      assert.equal(ctrl.getCloseGuardState().isDirty, true);

      // Click X with Cancel -> window must remain open and dirty
      nextDecision = "cancel";
      w.close();
      await sleep(300);
      assert.equal(promptsSeen.length, 1);
      assert.equal(promptsSeen[0].isDirty, true);
      assert.equal(w.isDestroyed(), false);
      assert.equal(ctrl.getCloseGuardState().isDirty, true);

      // Click X with Save & Close -> saves high quality into guardMfproj, then closes
      nextDecision = "save_and_proceed";
      const closedPromise = new Promise((resolve) => w.once("closed", resolve));
      w.close();
      await closedPromise;
      assert.equal(promptsSeen.length, 2);
      assert.equal(w.isDestroyed(), true);
      await ctrl.dispose();

      const reopenedAfterCloseSave = await openProjectArchive(guardMfproj, path.join(workRoot, "close_guard_verify"));
      assert.equal(reopenedAfterCloseSave.activeComposition.exportSettings.quality, "high");
    }

    // 6c. Active / Pending Render Queue -> Cancel keeps queue running; Confirm closes & cleans queue
    {
      const promptsSeen = [];
      let nextDecision = "cancel";
      const { w, ctrl } = await createGuardedWindow(async (ctx) => {
        promptsSeen.push(ctx);
        return nextDecision;
      });
      const qSession = await ctrl.createPastedHtmlSession(
        buildGsapCompositionHtml({ inlineGsap: true, durationSec: 1.5 }),
        "CloseGuardQueue"
      );
      assert.equal(qSession.ok, true);

      const enq = await w.webContents.executeJavaScript(`
        window.mfStudio.enqueueRenderJob({
          sessionId: ${JSON.stringify(qSession.session.sessionId)},
          format: "mp4",
          quality: "high",
          fps: { num: 30, den: 1 }
        })
      `);
      await sleep(250);
      assert.ok(ctrl.getCloseGuardState().activeOrQueuedCount >= 1);

      // Click X with Cancel -> window stays open and job is NOT cancelled
      nextDecision = "cancel";
      w.close();
      await sleep(350);
      assert.equal(promptsSeen.length, 1);
      assert.ok(promptsSeen[0].activeOrQueuedCount >= 1);
      assert.equal(w.isDestroyed(), false);
      const qMid = await w.webContents.executeJavaScript(`window.mfStudio.getRenderQueueSnapshot()`);
      const midItem = qMid.items.find((x) => x.jobId === enq.jobId);
      assert.ok(midItem && midItem.status !== "cancelled", `Expected job still active/queued on cancel, got ${midItem?.status}`);

      // Click X with Cancel Queue & Close -> closes window and disposes/cancels queue cleanly
      nextDecision = "proceed";
      const closedPromise = new Promise((resolve) => w.once("closed", resolve));
      w.close();
      await closedPromise;
      assert.equal(w.isDestroyed(), true);
      await ctrl.dispose();
    }

    assert.equal(consoleErrors.length, 0, `Unexpected renderer errors: ${consoleErrors.join(" | ")}`);
    assert.equal(unhandledRejections.length, 0, `Unhandled rejections: ${unhandledRejections.join(" | ")}`);
    assert.ok(PINNED_RUNTIME.hyperframesEngineVersion);
    console.log("SPRINT_7_PROJECT_PERSISTENCE_PASS");
    return 0;
  } finally {
    await controller.dispose().catch(() => {});
    if (!studioWindow.isDestroyed()) studioWindow.destroy();
    purgeSessionDirectorySync(workRoot);
  }
}
