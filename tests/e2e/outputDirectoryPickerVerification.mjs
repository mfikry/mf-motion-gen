import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { dialog } from "electron";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ARTIFACT_DIR = "C:\\Users\\User\\.gemini\\antigravity\\brain\\d9596c59-8707-4d68-aa6a-81681f1dd4a2";

function buildMinimalTimelineHtml(title, colorHex) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>html,body{margin:0;width:640px;height:360px;background:#0b1120;overflow:hidden}#box{position:absolute;left:40px;top:140px;width:80px;height:80px;background:${colorHex};}</style>
</head><body>
<div data-composition-id="main" data-start="0" data-duration="0.4" data-width="640" data-height="360" data-fps="30"><div id="box"></div></div>
<script>window.__timelines={main:{duration:()=>0.4,seek:(t)=>{document.getElementById("box").style.transform="translateX("+(t*300)+"px)";}}};</script>
</body></html>`;
}

export async function runElectronVerification({ BrowserWindow, RenderCoordinator }) {
  const repoRoot = process.cwd();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-e2e-outdir-"));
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
  let readOnlyDirToRestore = null;

  try {
    await studioWindow.loadFile(studioHtmlPath);
    await sleep(350);

    // Prepare sample compositions on disk
    const srcDir = path.join(workDir, "sample-project");
    fs.mkdirSync(srcDir, { recursive: true });
    const compAPath = path.join(srcDir, "anime-v3.html");
    const compBPath = path.join(srcDir, "scene-beta.html");
    fs.writeFileSync(compAPath, buildMinimalTimelineHtml("anime-v3", "#38bdf8"), "utf8");
    fs.writeFileSync(compBPath, buildMinimalTimelineHtml("scene-beta", "#a855f7"), "utf8");

    // 8. Default state before selecting custom folder
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [compAPath] });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnOpenHtml").click()`);
    await sleep(450);

    const initialUi = await studioWindow.webContents.executeJavaScript(`({
      label: document.querySelector("#lblExportDest").previousElementSibling?.textContent,
      fieldLabel: document.querySelector("#btnChooseOutput")?.closest(".field")?.querySelector("label")?.textContent,
      btnText: document.getElementById("btnChooseOutput").textContent,
      destText: document.getElementById("lblExportDest").textContent,
      destTitle: document.getElementById("lblExportDest").title,
    })`);
    assert.equal(initialUi.fieldLabel, "Folder Output");
    assert.equal(initialUi.btnText, "Pilih Folder...");
    assert.equal(initialUi.destText, "Folder sementara bawaan");

    // Capture Before-Selection screenshot of Export Settings
    if (process.env.MF_CAPTURE_OUTDIR_SCREENSHOTS === "1") {
      await studioWindow.webContents.executeJavaScript(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const imgDefault = await studioWindow.webContents.capturePage();
      fs.writeFileSync(path.join(ARTIFACT_DIR, "outdir_default_state.png"), imgDefault.toPNG());
    }

    // Default temp directory render works without picking custom folder
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnRender").click()`);
    let defaultJobId = null;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      defaultJobId = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState().completedJobId`);
      if (defaultJobId) break;
    }
    assert.ok(defaultJobId, "Default temp render must complete cleanly");
    const defaultOutPath = controller.getCompletedOutputPath(defaultJobId);
    assert.ok(defaultOutPath && fs.existsSync(defaultOutPath));
    assert.ok(defaultOutPath.startsWith(path.join(os.tmpdir(), "mf-motion-gen", "renders")));

    // 1. Clicking btnChooseOutput opens Folder Picker (openDirectory + createDirectory), NEVER showSaveDialog
    const customDirExisting = path.join(workDir, "D_Motion_Rendered_Very_Long_Folder_Name_For_Truncation_Check");
    fs.mkdirSync(customDirExisting, { recursive: true });
    let openDialogCalls = [];
    let saveDialogCalledDuringPick = false;
    dialog.showSaveDialog = async () => {
      saveDialogCalledDuringPick = true;
      return { canceled: true };
    };
    dialog.showOpenDialog = async (_win, opts) => {
      openDialogCalls.push(opts);
      return { canceled: false, filePaths: [customDirExisting] };
    };

    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnChooseOutput").click()`);
    await sleep(300);

    assert.equal(saveDialogCalledDuringPick, false, "Folder Picker MUST NOT invoke dialog.showSaveDialog");
    assert.equal(openDialogCalls.length, 1);
    assert.ok(openDialogCalls[0].properties.includes("openDirectory"), "Must use openDirectory");
    assert.ok(openDialogCalls[0].properties.includes("createDirectory"), "Must enable createDirectory");

    // 2. Selecting existing folder updates UI button + label + tooltip cleanly
    const afterPickUi = await studioWindow.webContents.executeJavaScript(`({
      btnText: document.getElementById("btnChooseOutput").textContent,
      destText: document.getElementById("lblExportDest").textContent,
      destTitle: document.getElementById("lblExportDest").title,
      hOverflow: document.documentElement.scrollWidth > window.innerWidth + 2,
    })`);
    assert.equal(afterPickUi.btnText, "Ganti Folder...");
    assert.equal(afterPickUi.destText, fs.realpathSync(customDirExisting));
    assert.equal(afterPickUi.destTitle, fs.realpathSync(customDirExisting));
    assert.equal(afterPickUi.hOverflow, false);

    // 3. Simulating Windows Create New Folder flow selects a new directory cleanly
    const createdFolderPath = path.join(workDir, "Created_New_Folder_Exports");
    fs.mkdirSync(createdFolderPath, { recursive: true });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [createdFolderPath] });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnChooseOutput").click()`);
    await sleep(250);
    const afterCreateNewUi = await studioWindow.webContents.executeJavaScript(`({
      btnText: document.getElementById("btnChooseOutput").textContent,
      destText: document.getElementById("lblExportDest").textContent,
    })`);
    assert.equal(afterCreateNewUi.btnText, "Ganti Folder...");
    assert.equal(afterCreateNewUi.destText, fs.realpathSync(createdFolderPath));

    // 4. Clicking Cancel preserves previously chosen folder without resetting
    dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnChooseOutput").click()`);
    await sleep(250);
    const afterCancelUi = await studioWindow.webContents.executeJavaScript(`({
      btnText: document.getElementById("btnChooseOutput").textContent,
      destText: document.getElementById("lblExportDest").textContent,
    })`);
    assert.equal(afterCancelUi.btnText, "Ganti Folder...");
    assert.equal(afterCancelUi.destText, fs.realpathSync(createdFolderPath));

    // 7. Selecting an inaccessible folder AND a non-writable folder display clear Indonesian errors & keep previous valid folder
    const missingDir = path.join(workDir, "missing-folder-check");
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [missingDir] });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnChooseOutput").click()`);
    await sleep(250);
    const afterMissingUi = await studioWindow.webContents.executeJavaScript(`({
      valErr: document.getElementById("lblExportValidation").textContent,
      btnText: document.getElementById("btnChooseOutput").textContent,
      destText: document.getElementById("lblExportDest").textContent,
    })`);
    assert.match(afterMissingUi.valErr, /Folder tidak dapat diakses/i);
    assert.equal(afterMissingUi.btnText, "Ganti Folder...");
    assert.equal(afterMissingUi.destText, fs.realpathSync(createdFolderPath));

    const lockedDir = path.join(workDir, "locked-readonly-dir");
    fs.mkdirSync(lockedDir, { recursive: true });
    controller.setOutputDirFsProbeOverrideForTest({
      writeProbeSync: () => {
        const err = new Error("EACCES: permission denied");
        err.code = "EACCES";
        throw err;
      },
    });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [lockedDir] });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnChooseOutput").click()`);
    await sleep(300);
    controller.setOutputDirFsProbeOverrideForTest(null);
    const afterLockedUi = await studioWindow.webContents.executeJavaScript(`({
      valErr: document.getElementById("lblExportValidation").textContent,
      btnText: document.getElementById("btnChooseOutput").textContent,
      destText: document.getElementById("lblExportDest").textContent,
    })`);
    assert.match(afterLockedUi.valErr, /Tidak memiliki izin untuk menulis/i);
    assert.equal(afterLockedUi.btnText, "Ganti Folder...");
    assert.equal(afterLockedUi.destText, fs.realpathSync(createdFolderPath));

    // 5. Render single composition into selected folder (automatic filename, no Save dialog)
    saveDialogCalledDuringPick = false;
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnRender").click()`);
    let customJobId = null;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      customJobId = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState().completedJobId`);
      if (customJobId && customJobId !== defaultJobId) break;
    }
    assert.ok(customJobId && customJobId !== defaultJobId);
    assert.equal(saveDialogCalledDuringPick, false, "Render & Export must NOT ask for manual MP4 filename");
    const customSingleOutPath = controller.getCompletedOutputPath(customJobId);
    assert.ok(customSingleOutPath && fs.existsSync(customSingleOutPath));
    assert.equal(path.dirname(customSingleOutPath), fs.realpathSync(createdFolderPath));
    assert.match(path.basename(customSingleOutPath), /^render_anime-v3_\d{8}_\d{6}\.mp4$/);

    // Selected custom folder must remain active for subsequent renders
    const afterSingleRenderDest = await studioWindow.webContents.executeJavaScript(`({
      btnText: document.getElementById("btnChooseOutput").textContent,
      destText: document.getElementById("lblExportDest").textContent,
    })`);
    assert.equal(afterSingleRenderDest.btnText, "Ganti Folder...");
    assert.equal(afterSingleRenderDest.destText, fs.realpathSync(createdFolderPath));

    // 6 & 10. Batch render puts ALL unique files into same chosen folder & summary shows actual paths
    const batchImport = await controller.importBatchHtmlFiles([compAPath, compBPath], false);
    assert.equal(batchImport.ok, true);
    await sleep(400);

    // Confirm chosen custom folder persists into RightPanel & batch enqueue uses it cleanly
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnQueueAllValid").click()`);
    let batchSummary = null;
    for (let i = 0; i < 120; i++) {
      await sleep(250);
      batchSummary = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState().lastBatchSummary`);
      if (batchSummary && batchSummary.completed === 2) break;
    }
    assert.ok(batchSummary && batchSummary.completed === 2, "Batch render must complete both jobs");
    assert.equal(batchSummary.jobs.length, 2);
    const outA = batchSummary.jobs[0].outputPath;
    const outB = batchSummary.jobs[1].outputPath;
    assert.notEqual(outA, outB, "Batch outputs MUST have distinct filenames");
    assert.equal(path.dirname(outA), fs.realpathSync(createdFolderPath));
    assert.equal(path.dirname(outB), fs.realpathSync(createdFolderPath));
    assert.equal(fs.existsSync(outA), true);
    assert.equal(fs.existsSync(outB), true);
    const summaryDomText = await studioWindow.webContents.executeJavaScript(
      `document.getElementById("listBatchSummaryItems").textContent`
    );
    assert.ok(summaryDomText.includes(outA), "Summary DOM must display actual output path A");
    assert.ok(summaryDomText.includes(outB), "Summary DOM must display actual output path B");

    if (process.env.MF_CAPTURE_OUTDIR_SCREENSHOTS === "1") {
      await studioWindow.webContents.executeJavaScript(`document.getElementById("batchSummaryBox").scrollIntoView({block:"center"});`);
      await studioWindow.webContents.executeJavaScript(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const imgSelected = await studioWindow.webContents.capturePage();
      fs.writeFileSync(path.join(ARTIFACT_DIR, "outdir_selected_batch_state.png"), imgSelected.toPNG());
    }

    // 9. Save Project As... in TopBar MUST STILL invoke dialog.showSaveDialog for .mfproj
    const savedMfprojPath = path.join(workDir, "project_save_as_check.mfproj");
    let saveProjectDialogOpts = null;
    dialog.showSaveDialog = async (_win, opts) => {
      saveProjectDialogOpts = opts;
      return { canceled: false, filePath: savedMfprojPath };
    };
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnSaveProjectAs").click()`);
    await sleep(500);
    assert.ok(saveProjectDialogOpts, "Save Project As... MUST invoke dialog.showSaveDialog");
    assert.equal(saveProjectDialogOpts.filters[0].extensions[0], "mfproj");
    assert.equal(fs.existsSync(savedMfprojPath), true);

    console.log("OUTPUT_DIR_PICKER_E2E_ALL_10_PASSED");
  } finally {
    if (readOnlyDirToRestore) {
      try {
        execFileSync("icacls", [readOnlyDirToRestore, "/remove:d", os.userInfo().username], { stdio: "ignore" });
      } catch {
        // Ignore ACL restore failures
      }
    }
    dialog.showOpenDialog = origShowOpenDialog;
    dialog.showSaveDialog = origShowSaveDialog;
    await controller.dispose();
    await previewManager.disposeActiveSession().catch(() => {});
    if (!studioWindow.isDestroyed()) studioWindow.destroy();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
