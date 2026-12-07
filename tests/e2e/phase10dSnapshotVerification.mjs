import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dialog } from "electron";
import { computeFileSha256Sync, purgeSessionDirectorySync } from "../../dist/main/import/sessionFsUtils.js";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";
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
const workRoot = path.join(repoRoot, "tmp", "phase10d-e2e");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createSolidPng(width, height, r, g, b, a = 255) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowLen;
    raw[base] = 0;
    for (let x = 0; x < width; x++) {
      const p = base + 1 + x * 4;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
      raw[p + 3] = a;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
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
      setTimeout(finish, 110);
      requestAnimationFrame(() => requestAnimationFrame(finish));
    })`
  );
  await sleep(40);
  const img = await session.view.webContents.capturePage();
  const rawPath = `${outPath}.raw.png`;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(rawPath, img.toPNG());
  normalizePngToResolution(rawPath, outPath, width, height);
  fs.unlinkSync(rawPath);
  return outPath;
}

export async function runElectronVerification({ BrowserWindow, RenderCoordinator, PINNED_RUNTIME }) {
  purgeSessionDirectorySync(workRoot);
  fs.mkdirSync(workRoot, { recursive: true });

  const woffFixture = fs.readFileSync(
    path.join(repoRoot, "poc", "sprint10-gate0", "fixtures", "poc-wide.woff")
  );
  const heroPng = createSolidPng(96, 96, 34, 211, 238, 255);

  const serverHits = [];
  const assetServer = http.createServer((req, res) => {
    const reqUrl = req.url || "/";
    serverHits.push({ url: reqUrl, cookie: req.headers.cookie ?? null, ts: Date.now() });

    if (reqUrl === "/fonts.css") {
      res.writeHead(200, { "Content-Type": "text/css", "Access-Control-Allow-Origin": "*" });
      res.end(
        `@font-face { font-family: 'PocWide'; src: url('/assets/poc-wide.woff') format('woff'); font-display: block; }`
      );
      return;
    }
    if (reqUrl === "/assets/poc-wide.woff") {
      res.writeHead(200, { "Content-Type": "font/woff", "Access-Control-Allow-Origin": "*" });
      res.end(woffFixture);
      return;
    }
    if (reqUrl === "/assets/hero.png") {
      res.writeHead(200, { "Content-Type": "image/png", "Access-Control-Allow-Origin": "*" });
      res.end(heroPng);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => assetServer.listen(0, "127.0.0.1", resolve));
  const assetPort = assetServer.address().port;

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
  const ipcCtrl = registerStudioIpcHandlers(studioWindow, studioOrigin, previewManager, coordinator, {
    dependencyCacheDir: path.join(workRoot, "deps-cache"),
  });
  ipcCtrl.setExternalSnapshotTestOverride({
    allowLocalHttpForTest: true,
  });

  await studioWindow.loadFile(studioHtmlPath);
  await studioWindow.webContents.executeJavaScript(`new Promise((r) => setTimeout(r, 150))`);

  const sourceDir = path.join(workRoot, "source-comp");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
    path.join(sourceDir, "gsap.min.js")
  );
  const origHtmlPath = path.join(sourceDir, "index.html");
  fs.writeFileSync(
    origHtmlPath,
    `<!doctype html><html><head>
      <meta charset="UTF-8" />
      <link rel="preconnect" href="http://127.0.0.1:${assetPort}" />
      <link rel="preconnect" href="http://127.0.0.1:${assetPort}/" crossorigin />
      <link rel="stylesheet" href="http://127.0.0.1:${assetPort}/fonts.css" />
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; animation: none !important; transition: none !important; }
        html, body, #root { width: 640px; height: 360px; overflow: hidden; background: #0f172a; font-family: 'PocWide', sans-serif; }
        #titleText { position: absolute; left: 40px; top: 36px; font-size: 32px; color: #f8fafc; font-family: 'PocWide', sans-serif; }
        #heroImg { position: absolute; left: 40px; top: 140px; width: 96px; height: 96px; display: block; }
      </style>
      <script src="./gsap.min.js"></script>
    </head><body>
      <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30">
        <div id="titleText">PHASE 10D</div>
        <img id="heroImg" src="http://127.0.0.1:${assetPort}/assets/hero.png" />
      </div>
      <script>
        const tl = gsap.timeline({ paused: true });
        tl.to("#heroImg", { x: 360, duration: 0.5, ease: "none" }, 0);
        window.__timelines = { main: tl };
      </script>
    </body></html>`,
    "utf8"
  );
  const origSha = computeFileSha256Sync(origHtmlPath);

  try {
    // 1. RenderCoordinator MUST block unmaterialized external HTML before any consent
    let renderRejectedPreConsent = false;
    try {
      await coordinator.render({
        jobId: "phase10d-preconsent-block",
        stageDir: sourceDir,
        entryFile: "index.html",
        outputPath: path.join(workRoot, "never.mp4"),
        format: "mp4",
        quality: "draft",
        fps: { num: 30, den: 1 },
        strictness: "strict",
      });
    } catch (err) {
      renderRejectedPreConsent = err && err.name === "RenderPreflightError";
    }
    assert.equal(renderRejectedPreConsent, true);
    assert.equal(serverHits.length, 0, "Zero egress hits permitted before user consent");

    // 2. Open HTML in Studio UI: workspace created unmounted, consent banner shown, 0 server hits
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [origHtmlPath] });
    const openRes = await studioWindow.webContents.executeJavaScript(`window.mfStudio.openCompositionDialog()`);
    assert.equal(openRes.ok, false);
    assert.equal(openRes.needsDependencyResolution, true);
    assert.equal(previewManager.getActiveSession(), null);
    assert.equal(serverHits.length, 0);

    await sleep(150);
    const consentBannerVisible = await studioWindow.webContents.executeJavaScript(`(() => {
      const box = document.getElementById("extSnapshotConsentBox");
      const btn = document.getElementById("btnApproveExternalSnapshots");
      return Boolean(box && !box.classList.contains("hidden") && btn && !btn.classList.contains("hidden"));
    })()`);
    assert.equal(consentBannerVisible, true);

    // 3. Partial allowlist without "font" must fail BEFORE fetching /assets/poc-wide.woff
    const partialRes = await studioWindow.webContents.executeJavaScript(`
      window.mfStudio.approveAndSnapshotExternalAssets({
        compositionId: "comp-1",
        approvedHosts: [{
          hostname: "127.0.0.1",
          scheme: "https:",
          port: 443,
          allowedResourceTypes: ["stylesheet", "image"],
          userApprovedAtIso: new Date().toISOString()
        }],
        persistConsent: false
      })
    `);
    assert.equal(partialRes.ok, false);
    assert.equal(partialRes.errorCode, "ERR_EGRESS_RESOURCE_TYPE_DENIED");
    assert.equal(serverHits.some((h) => h.url === "/assets/poc-wide.woff"), false);
    serverHits.length = 0;

    // 4. Two-step CSS sub-asset consent flow directly in Studio UI:
    // Step 4a: First click approves initial HTML hosts (stylesheet + image), fetches fonts.css, discovers /assets/poc-wide.woff (font),
    // and surfaces secondary "font" resource approval BEFORE downloading the font!
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnApproveExternalSnapshots").click()`);
    await sleep(300);
    assert.equal(previewManager.getActiveSession(), null, "Must still pause before downloading secondary font resource");
    const step2Banner = await studioWindow.webContents.executeJavaScript(`(() => {
      const txt = document.getElementById("lblExtSnapshotSummary")?.textContent || "";
      const btn = document.getElementById("btnApproveExternalSnapshots");
      return { txt, visible: Boolean(btn && !btn.classList.contains("hidden") && !btn.disabled) };
    })()`);
    assert.equal(step2Banner.visible, true);
    assert.ok(step2Banner.txt.includes("font"), `Secondary consent prompt must mention discovered font type: ${step2Banner.txt}`);

    // Step 4b: Second click confirms the discovered secondary CSS font resource -> downloads & mounts Preview!
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnApproveExternalSnapshots").click()`);
    let mountedSession = null;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      mountedSession = previewManager.getActiveSession();
      if (mountedSession) break;
    }
    assert.ok(mountedSession, "Preview session must mount automatically after Snapshot materialization");
    assert.equal(computeFileSha256Sync(origHtmlPath), origSha, "Original HTML must remain untouched");
    assert.ok(serverHits.length >= 3, "Main fetcher fetched external CSS, WOFF, and PNG during approval");
    assert.ok(serverHits.every((h) => h.cookie === null), "Zero cookies sent by Main fetcher");

    const previewRuntime = await mountedSession.view.webContents.executeJavaScript(`(async () => {
      await document.fonts.ready;
      const fontLoaded = Array.from(document.fonts).some((f) => f.family.includes("PocWide") && f.status === "loaded");
      const img = document.getElementById("heroImg");
      return {
        fontLoaded,
        imgComplete: Boolean(img && img.complete && img.naturalWidth === 96),
        imgSrc: img ? img.getAttribute("src") : null,
      };
    })()`);
    assert.equal(previewRuntime.fontLoaded, true);
    assert.equal(previewRuntime.imgComplete, true);
    assert.ok(previewRuntime.imgSrc?.includes(".mf-snapshots/"));

    // 5. Reset hit counters: Preview scrubbing + Export MP4 render MUST incur ZERO external server hits
    serverHits.length = 0;
    const outMp4 = path.join(workRoot, "snapshot-export.mp4");
    const renderRes = await studioWindow.webContents.executeJavaScript(`
      window.mfStudio.startSessionRender({
        sessionId: ${JSON.stringify(mountedSession.sessionId)},
        format: "mp4",
        quality: "high",
        fps: { num: 30, den: 1 }
      })
    `);
    assert.equal(renderRes.status, "complete", `Render failed: ${JSON.stringify(renderRes)}`);
    assert.equal(fs.existsSync(outMp4) || fs.existsSync(renderRes.outputPath), true);

    const probed = probeVideoDetailed(renderRes.outputPath);
    const plan = computeParitySamplePlan(probed.actualFrameCount, { num: 30, den: 1 });
    const samples = [];
    for (const pt of [plan.samples.first, plan.samples.middle, plan.samples.last]) {
      const prevPng = path.join(workRoot, `prev_${pt.label}.png`);
      const expPng = path.join(workRoot, `exp_${pt.label}.png`);
      await capturePreviewFrame(previewManager, mountedSession, pt.timeSec, prevPng, 640, 360);
      decodeVideoFrameToPng(renderRes.outputPath, pt.frameIndex, expPng, "rgb24");
      const rawP = extractRawRgbBuffer(prevPng);
      const rawE = extractRawRgbBuffer(expPng);
      const rgb = computeRgbFrameDifference(rawP.data, rawE.data, 640, 360);
      const ff = computeFfmpegSsimAndPsnr(prevPng, expPng);
      samples.push({
        label: pt.label,
        frameIndex: pt.frameIndex,
        timeSec: pt.timeSec,
        maePerChannel: rgb.maePerChannel,
        rmsePerChannel: rgb.rmsePerChannel,
        pctWithinTol2: rgb.pctWithinTol2,
        pctWithinTol5: rgb.pctWithinTol5,
        ssimAll: ff.ssimAll,
        psnrDb: ff.psnrDb,
        psnrInfinite: ff.psnrInfinite,
      });
    }
    const parityGate = evaluateParityGateDetails(samples, APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR.MP4_H264);
    assert.equal(parityGate.status, "PASS", `Parity failed: ${parityGate.reason}`);
    assert.equal(serverHits.length, 0, "Zero external HTTP hits allowed during Preview seek & Export render");

    // 6. Save .mfproj v2, shut down external server completely, reopen offline & export cleanly
    const mfprojPath = path.join(workRoot, "phase10d.mfproj");
    const saved = await ipcCtrl.saveProjectToPath(
      mountedSession.sessionId,
      mfprojPath,
      { format: "mp4", quality: "high", fpsMode: "source", fps: { num: 30, den: 1 }, crf: 18 },
      "Phase 10D Snapshot Project"
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.workspace.schemaVersion, 2);
    assert.equal(saved.workspace.externalAllowlist.length, 1);

    // 5b. Import 2-HTML folder with external stylesheet/font/image + <link rel="preconnect"> via real Studio UI:
    // Verify BOTH enter workspace ("2 / 100"), Entry Picker labels them "PERLU RESOLVE",
    // Approve & Snapshot Offline appears immediately, and switching to comp-2 works cleanly.
    const multiFolderDir = path.join(workRoot, "multi-folder-snapshot");
    fs.mkdirSync(multiFolderDir, { recursive: true });
    fs.copyFileSync(
      path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
      path.join(multiFolderDir, "gsap.min.js")
    );
    const makeFolderEntry = (titleText) => fs.readFileSync(origHtmlPath, "utf8").replace("PHASE 10D", titleText);
    fs.writeFileSync(path.join(multiFolderDir, "ai_studio_code.html"), makeFolderEntry("FOLDER 1"), "utf8");
    fs.writeFileSync(path.join(multiFolderDir, "ai_studio_code (2).html"), makeFolderEntry("FOLDER 2"), "utf8");

    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [multiFolderDir] });
    dialog.showMessageBox = async () => ({ response: 1 });

    // Trigger genuine UI folder import flow end-to-end (Entry Picker -> Confirm -> 2/100 + Approve button -> switch comp-2)
    await studioWindow.webContents.executeJavaScript(`
      document.getElementById("btnImportFolder").click();
    `);
    await sleep(350);
    const pickerUi = await studioWindow.webContents.executeJavaScript(`(() => {
      const drawer = document.getElementById("entryPickerDrawer");
      const pills = Array.from(document.querySelectorAll("#listEntryCandidates .pill")).map((p) => p.textContent);
      document.querySelectorAll('#listEntryCandidates input[type="checkbox"]').forEach((cb) => {
        cb.checked = true;
      });
      return { open: !drawer.classList.contains("hidden"), pills };
    })()`);
    assert.equal(pickerUi.open, true);
    assert.deepEqual(pickerUi.pills, ["PERLU RESOLVE", "PERLU RESOLVE"]);

    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnConfirmEntryPick").click()`);
    await sleep(450);

    const multiAfterConfirm = await studioWindow.webContents.executeJavaScript(`(() => {
      const count = document.getElementById("lblCompCount")?.textContent;
      const box = document.getElementById("extSnapshotConsentBox");
      const btn = document.getElementById("btnApproveExternalSnapshots");
      const btnAll = document.getElementById("btnApproveAllExternalSnapshots");
      return {
        count,
        consentVisible: Boolean(box && !box.classList.contains("hidden") && btn && !btn.classList.contains("hidden")),
        batchAllVisible: Boolean(btnAll && !btnAll.classList.contains("hidden")),
        batchAllText: btnAll?.textContent?.trim() ?? "",
      };
    })()`);
    assert.equal(multiAfterConfirm.count, "2 / 100");
    assert.equal(multiAfterConfirm.consentVisible, true, "Approve & Snapshot Offline button must appear after 2-file folder import");
    assert.equal(multiAfterConfirm.batchAllVisible, true, "Approve & Snapshot Semua button must appear for multi-comp pending snapshots");
    assert.equal(multiAfterConfirm.batchAllText, "Approve & Snapshot Semua (2)");

    // Click comp-2 in KOMPOSISI PROJECT while still un-snapshotted and verify Approve All stays available
    await studioWindow.webContents.executeJavaScript(`
      document.querySelector('#listCompositions [data-composition-id="comp-2"]').click()
    `);
    await sleep(300);
    const comp2Consent = await studioWindow.webContents.executeJavaScript(`(() => {
      const activeId = document.querySelector('#listCompositions .comp-item.active')?.dataset?.compositionId;
      const box = document.getElementById("extSnapshotConsentBox");
      const btnAll = document.getElementById("btnApproveAllExternalSnapshots");
      return {
        activeId,
        batchAllVisible: Boolean(btnAll && !btnAll.classList.contains("hidden")),
      };
    })()`);
    assert.equal(comp2Consent.activeId, "comp-2");
    assert.equal(comp2Consent.batchAllVisible, true);

    // Approve ALL 2 compositions at once (127.0.0.1 is non-Google host so step 1 discovers /assets/poc-wide.woff,
    // then step 2 approves font for BOTH compositions together with shared URL cache deduplication!)
    serverHits.length = 0;
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnApproveAllExternalSnapshots").click()`);
    await sleep(400);
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnApproveAllExternalSnapshots").click()`);
    await sleep(650);

    const afterBatchAll = await studioWindow.webContents.executeJavaScript(`(() => {
      const blockerPills = document.querySelectorAll("#listCompositions .pill-blocked").length;
      const feedback = document.getElementById("lblDepWorkflowBody")?.textContent ?? "";
      return { blockerPills, feedback };
    })()`);
    assert.equal(afterBatchAll.blockerPills, 0, "All 2 folder compositions must become preflight-ready after batch snapshot");
    assert.ok(previewManager.getActiveSession(), "Active composition must mount cleanly after batch snapshot");
    const woffHitsDuringBatch = serverHits.filter((h) => h.url === "/assets/poc-wide.woff").length;
    assert.equal(woffHitsDuringBatch, 1, `Shared URL cache must fetch /assets/poc-wide.woff only once across 2 comps, got ${woffHitsDuringBatch}`);

    await new Promise((resolve) => assetServer.close(resolve));

    const reopened = await ipcCtrl.openProjectFromPath(mfprojPath);
    assert.equal(reopened.ok, true);
    assert.equal(reopened.workspace.schemaVersion, 2);
    assert.equal(reopened.workspace.externalAllowlist.length, 1);

    const offlineRender = await studioWindow.webContents.executeJavaScript(`
      window.mfStudio.startSessionRender({
        sessionId: ${JSON.stringify(reopened.session.sessionId)},
        format: "mp4",
        quality: "draft",
        fps: { num: 30, den: 1 }
      })
    `);
    assert.equal(offlineRender.status, "complete", `Offline reopen render failed: ${JSON.stringify(offlineRender)}`);
    assert.equal(securityViolations.length, 0);

    console.log("=== PHASE 10D OFFLINE SNAPSHOT MATERIALIZER E2E PASSED ===");
    console.log(
      JSON.stringify(
        {
          contractPhase: "Phase 10D (Opsi 1 — Offline Snapshot Materializer)",
          pinnedRuntime: PINNED_RUNTIME,
          preConsentRenderBlocked: renderRejectedPreConsent,
          originalFileShaPreserved: true,
          previewFontAndImageLoaded: previewRuntime,
          zeroHitsDuringPreviewAndExport: true,
          parityGateStatus: parityGate.status,
          paritySamples: samples,
          mfprojV2OfflineReopenExportStatus: offlineRender.status,
          consoleErrorCount: consoleErrors.length,
        },
        null,
        2
      )
    );
  } finally {
    try {
      assetServer.close();
    } catch {
      // already closed
    }
    await ipcCtrl.dispose();
    await coordinator.shutdown();
    studioWindow.destroy();
    purgeSessionDirectorySync(workRoot);
  }
}
