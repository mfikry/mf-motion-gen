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
import { validateCompositionPreflight } from "../../dist/main/validation/hostPreflightValidator.js";
import { computeCompositionSourceContentSha256 } from "../../dist/main/verification/compositionParityVerifier.js";
import { queryMediaAndWorkerProcesses } from "../../dist/main/render/windowsProcessTree.js";
import { purgeSessionDirectorySync } from "../../dist/main/import/sessionFsUtils.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createParityFixture(rootDir) {
  fs.mkdirSync(path.join(rootDir, "styles"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "assets", "nested"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "scripts"), { recursive: true });

  fs.writeFileSync(
    path.join(rootDir, "styles", "theme.css"),
    `#badge { border: 6px solid #38bdf8; }\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(rootDir, "assets", "nested", "badge.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90"><rect width="90" height="90" fill="#22c55e"/></svg>\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(rootDir, "assets", "data.json"),
    JSON.stringify({ bg: "#a855f7", label: "BOUNDARY-OK" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(rootDir, "scripts", "helper.js"),
    `window.__largeFolderMove = (t) => Math.round(t * 240);\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(rootDir, "index.html"),
    `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Large Folder Boundary E2E</title>
  <link rel="stylesheet" href="./styles/theme.css" />
  <script src="./scripts/helper.js"></script>
</head>
<body style="margin:0;width:640px;height:360px;background:#0f172a;overflow:hidden;">
  <div data-composition-id="main" data-start="0" data-duration="0.25" data-width="640" data-height="360" data-fps="30">
    <img id="badge" src="./assets/nested/badge.svg" style="position:absolute;left:40px;top:120px;width:90px;height:90px;background:#a855f7;" />
  </div>
  <script>
    window.__hf = window.__hf || {};
    let fetchedColor = "#a855f7";
    fetch("./assets/data.json").then(r => r.json()).then(d => { fetchedColor = d.bg; }).catch(() => {});
    window.__timelines = {
      main: {
        duration: () => 0.25,
        seek: (t) => {
          const el = document.getElementById("badge");
          const dx = window.__largeFolderMove ? window.__largeFolderMove(t) : 0;
          el.style.transform = "translateX(" + dx + "px)";
          el.style.background = fetchedColor;
        }
      }
    };
  </script>
</body>
</html>`,
    "utf8"
  );
}

function populateUnreferencedFolderTree(rootDir) {
  // 32 MB unreferenced binary + excluded dirs (.git, node_modules, .cache, renders) + 280 sibling junk files
  const bigBin = path.join(rootDir, "unused_footage", "large_capture.bin");
  fs.mkdirSync(path.dirname(bigBin), { recursive: true });
  fs.writeFileSync(bigBin, Buffer.alloc(32 * 1024 * 1024, 0x3c));

  for (const [parts, count] of [
    [[".git", "objects", "00"], 40],
    [["node_modules", "unused-lib", "dist"], 40],
    [[".cache", "previews"], 40],
    [["a_unused_bucket", "sub1", "sub2"], 260],
    [["renders", "old_exports"], 40],
  ]) {
    const dir = path.join(rootDir, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < count; i++) {
      fs.writeFileSync(path.join(dir, `unused_${i}.dat`), `unused-content-${i}`, "utf8");
    }
  }
}

export async function runElectronVerification({ BrowserWindow, RenderCoordinator }) {
  const repoRoot = process.cwd();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-e2e-largefolder-"));
  const fixtureA = path.join(workDir, "fixture-a-minimal");
  const fixtureB = path.join(workDir, "fixture-b-large");
  fs.mkdirSync(fixtureA, { recursive: true });
  fs.mkdirSync(fixtureB, { recursive: true });

  createParityFixture(fixtureA);
  createParityFixture(fixtureB);
  populateUnreferencedFolderTree(fixtureB);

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

    // Compute Fixture A reference parity hash directly
    const preA = validateCompositionPreflight(fixtureA, { entryFile: "index.html" });
    const shaA = computeCompositionSourceContentSha256(fixtureA, {
      sourceMode: "original_file",
      entryFile: "index.html",
      preflight: preA,
    });

    // 1. Open Fixture B directly via Buka HTML (original_file)
    const entryB = path.join(fixtureB, "index.html");
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [entryB] });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnOpenHtml").click()`);
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      const st = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState()`);
      if (st?.session) break;
    }

    // Verify all 4 referenced nested assets remain verified AND explicit ignored pill is surfaced
    const uiTree = await studioWindow.webContents.executeJavaScript(`({
      ignoredCount: document.querySelectorAll(".pill-ignored").length,
      ignoredText: document.querySelector(".pill-ignored")?.closest(".tree-row")?.textContent || "",
      treeHtml: document.getElementById("listAssets")?.textContent || "",
    })`);
    assert.ok(uiTree.ignoredCount >= 1, "UI Local Asset Tree MUST surface ignored summary node");
    assert.ok(uiTree.treeHtml.includes("badge.svg"), "Nested referenced badge.svg MUST NOT be dropped");
    assert.ok(uiTree.treeHtml.includes("theme.css"), "Nested referenced theme.css MUST NOT be dropped");
    assert.ok(uiTree.treeHtml.includes("data.json"), "Referenced data.json MUST NOT be dropped");
    assert.ok(uiTree.treeHtml.includes("helper.js"), "Referenced helper.js MUST NOT be dropped");
    assert.ok(!uiTree.treeHtml.includes("large_capture.bin"), "32 MB unreferenced binary SHOULD NOT bloat or remain unignored when bounded");

    // Verify Preview actually loaded and painted the badge
    const activeSession = previewManager.getActiveSession();
    assert.ok(activeSession, "Active preview session must exist");
    const previewState = await activeSession.view.webContents.executeJavaScript(`(() => {
      const img = document.getElementById("badge");
      return {
        complete: Boolean(img && img.complete && img.naturalWidth > 0),
        hasHelper: typeof window.__largeFolderMove === "function",
      };
    })()`);
    assert.equal(previewState.complete, true, "Preview nested SVG asset must load cleanly");
    assert.equal(previewState.hasHelper, true, "Preview nested JS helper must load cleanly");

    // Parity binding hash for Fixture B must equal Fixture A
    const preB = validateCompositionPreflight(fixtureB, { entryFile: "index.html" });
    const shaB = computeCompositionSourceContentSha256(fixtureB, {
      sourceMode: "original_file",
      entryFile: "index.html",
      preflight: preB,
    });
    assert.equal(shaB, shaA, "Parity SHA-256 of Fixture B (32MB+ unreferenced files) must equal Fixture A");

    // 2. Trigger Render & Export through UI
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnRender").click()`);
    let completedJobId = null;
    for (let i = 0; i < 120; i++) {
      await sleep(250);
      completedJobId = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState().completedJobId`);
      if (completedJobId) break;
    }
    assert.ok(completedJobId, "Render job on large parent folder MUST complete cleanly without heartbeat timeout");

    const outPath = controller.getCompletedOutputPath(completedJobId);
    assert.ok(outPath && fs.existsSync(outPath), "Exported MP4 must exist on disk");
    const probe = JSON.parse(
      execFileSync(getFfprobeBinary(), ["-v", "error", "-show_streams", "-of", "json", outPath], {
        encoding: "utf8",
      })
    );
    assert.ok(Array.isArray(probe.streams) && probe.streams.some((s) => s.codec_type === "video"));

    // 3. Export RenderLogStore payload via UI button & verify persisted assetMetrics
    const exportedLogPath = path.join(workDir, "exported-largefolder-log.json");
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportedLogPath });
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnExportJobLog").click()`);
    let exportedPayload = null;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if (fs.existsSync(exportedLogPath)) {
        exportedPayload = JSON.parse(fs.readFileSync(exportedLogPath, "utf8"));
        break;
      }
    }
    assert.ok(exportedPayload && exportedPayload.jobLog, "Exported log JSON must contain jobLog");
    const jobLog = exportedPayload.jobLog;
    assert.equal(jobLog.jobId, completedJobId);
    assert.ok(jobLog.assetMetrics, "jobLog.assetMetrics must be persisted in RenderLogStore");
    assert.equal(jobLog.assetMetrics.stagedFileCount, 5, "Only entry HTML + 4 referenced assets may be staged");
    assert.ok(
      jobLog.assetMetrics.totalStagedBytes > 0 && jobLog.assetMetrics.totalStagedBytes < 4096,
      `Expected < 4KB staged bytes, got ${jobLog.assetMetrics.totalStagedBytes}`
    );
    assert.ok(jobLog.assetMetrics.ignoredDirectoryCount >= 3, "Preflight ignoredDirectoryCount must be merged into log summary");
    assert.ok(
      jobLog.entries.some((e) => e.event === "asset_staging_summary"),
      "Structured logs must contain asset_staging_summary event"
    );

    console.log("LARGE_FOLDER_E2E_VERIFIED:", JSON.stringify({
      stagedFileCount: jobLog.assetMetrics.stagedFileCount,
      totalStagedBytes: jobLog.assetMetrics.totalStagedBytes,
      ignoredDirectoryCount: jobLog.assetMetrics.ignoredDirectoryCount,
      discoveredFileCount: jobLog.assetMetrics.discoveredFileCount,
      parityShaPrefix: shaB.slice(0, 12),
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
        ((p.CommandLine || "").toLowerCase().includes("mf-e2e-largefolder-") ||
          (p.CommandLine || "").toLowerCase().includes("mf-motion-gen"))
    );
    assert.equal(leftovers.length, 0, `Orphan media/worker processes remained: ${JSON.stringify(leftovers)}`);
    purgeSessionDirectorySync(workDir);
  }
}
