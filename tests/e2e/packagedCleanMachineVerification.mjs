import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { clipboard, dialog } from "electron";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runElectronVerification({
  app,
  BrowserWindow,
  RenderCoordinator,
  PreviewContainerManager,
  registerStudioIpcHandlers,
  PINNED_RUNTIME,
}) {
  assert.equal(app.isPackaged, true, "Packaged clean-machine verification must run from packaged app.asar");

  const resourcesPath = process.resourcesPath;
  assert.ok(resourcesPath && fs.existsSync(resourcesPath), `resourcesPath must exist: ${resourcesPath}`);

  // 1. Verify bundled resources & legal notices exist inside resourcesPath
  const requiredResourceFiles = [
    path.join(resourcesPath, "THIRD_PARTY_LICENSES.txt"),
    path.join(resourcesPath, "GEMINI_AI_STUDIO_PROMPT_V2.md"),
    path.join(resourcesPath, "icon.ico"),
    path.join(resourcesPath, "deps-catalog", "catalog-manifest.json"),
    path.join(resourcesPath, "bin", "ffmpeg", "ffmpeg.exe"),
    path.join(resourcesPath, "bin", "ffmpeg", "ffprobe.exe"),
    path.join(resourcesPath, "bin", "ffmpeg", "LICENSE"),
    path.join(
      resourcesPath,
      "bin",
      "chrome-headless-shell",
      `win64-${PINNED_RUNTIME.chromeHeadlessShellVersion}`,
      "chrome-headless-shell-win64",
      "chrome-headless-shell.exe"
    ),
  ];
  for (const f of requiredResourceFiles) {
    assert.ok(fs.existsSync(f), `Missing bundled release resource: ${f}`);
  }

  // Verify dev/test folders were NOT packed into app.asar
  const appPath = app.getAppPath();
  assert.equal(fs.existsSync(path.join(appPath, "poc")), false, "poc/ must be excluded from app.asar");
  assert.equal(fs.existsSync(path.join(appPath, "tests")), false, "tests/ must be excluded from app.asar");

  const workRoot = path.join(process.env.MF_PACKAGED_WORK_ROOT || app.getPath("temp"), "clean-verify-run");
  fs.rmSync(workRoot, { recursive: true, force: true });
  fs.mkdirSync(workRoot, { recursive: true });

  // Confirm clean PATH has no chocolatey/ffmpeg and no pre-set override env vars
  assert.equal(
    (process.env.PATH || "").toLowerCase().includes("chocolatey"),
    false,
    "Clean-machine test PATH must exclude chocolatey/system FFmpeg"
  );
  assert.equal(process.env.HYPERFRAMES_FFMPEG_PATH, undefined, "Parent env must not pre-set HYPERFRAMES_FFMPEG_PATH");
  assert.equal(process.env.HYPERFRAMES_FFPROBE_PATH, undefined, "Parent env must not pre-set HYPERFRAMES_FFPROBE_PATH");
  assert.equal(process.env.MF_CHROME_PATH, undefined, "Parent env must not pre-set MF_CHROME_PATH");

  const studioHtmlPath = path.join(appPath, "src", "renderer", "index.html");
  const studioOrigin = pathToFileURL(studioHtmlPath).href;
  const preloadPath = path.join(appPath, "dist", "preload", "studioPreload.cjs");
  assert.ok(fs.existsSync(studioHtmlPath), `Missing studioHtmlPath in bundle: ${studioHtmlPath}`);
  assert.ok(fs.existsSync(preloadPath), `Missing preloadPath in bundle: ${preloadPath}`);

  const consoleErrors = [];
  const securityViolations = [];
  const studioWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    useContentSize: true,
    frame: false,
    autoHideMenuBar: true,
    show: false,
    paintWhenInitiallyHidden: true,
    backgroundColor: "#0b0f19",
    webPreferences: {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      backgroundThrottling: false,
    },
  });
  studioWindow.setMenuBarVisibility(false);
  studioWindow.removeMenu();

  studioWindow.webContents.on("console-message", (d) => {
    if (d && d.level >= 3) {
      consoleErrors.push(d.message);
      console.error("[STUDIO CONSOLE ERROR]", d.message);
    }
  });

  process.env.MF_E2E_FORCE_ONBOARDING = "1";
  const previewManager = new PreviewContainerManager((ev) => securityViolations.push(ev));
  previewManager.attachHostWindow(studioWindow);
  const coordinator = new RenderCoordinator();
  const depCacheDir = path.join(workRoot, "deps-cache");
  const onboardingDir = path.join(workRoot, "onboarding-state");
  const licenseDir = path.join(workRoot, "license-state");
  registerStudioIpcHandlers(studioWindow, studioOrigin, previewManager, coordinator, {
    dependencyCacheDir: depCacheDir,
    onboardingStateDir: onboardingDir,
    licenseStateDir: licenseDir,
  });

  await studioWindow.loadFile(studioHtmlPath);
  await sleep(300);

  // 1a-0. Packaged app MUST start locked until valid offline Ed25519 license is activated
  const lockUiStart = await studioWindow.webContents.executeJavaScript(`(async () => {
    const ov = document.getElementById("licenseLockOverlay");
    const mCode = document.getElementById("lblLicenseMachineCode")?.textContent?.trim() ?? "";
    const status = await window.mfStudio.getLicenseStatus();
    const winState = await window.mfStudio.getWindowState();
    const tb = document.getElementById("titleBar");
    const tbRect = tb?.getBoundingClientRect();
    const closeBtn = document.getElementById("btnWinClose");
    const closeRect = closeBtn?.getBoundingClientRect();
    const hitClose = closeRect
      ? document.elementFromPoint(closeRect.left + closeRect.width / 2, closeRect.top + closeRect.height / 2)
      : null;
    let pasteBlockedCode = "";
    try {
      await window.mfStudio.loadPastedHtml("<html></html>", "Blocked");
    } catch (e) {
      pasteBlockedCode = String(e?.message || e);
    }
    return {
      lockedOverlayOpen: Boolean(ov && !ov.classList.contains("hidden")),
      tourHiddenWhileLocked: Boolean(document.getElementById("tutorialOverlay")?.classList.contains("hidden")),
      titleBarHeight: tbRect?.height ?? 0,
      titleBarText: (tb?.textContent ?? "").replace(/\\s+/g, " ").trim(),
      closeButtonClickableOverLock: Boolean(hitClose && (hitClose === closeBtn || closeBtn?.contains(hitClose))),
      hasTopBarBrandDup: Boolean(document.querySelector("#topBar .brand")),
      windowMaximizedInitial: winState?.isMaximized ?? null,
      mCode,
      licensed: status.licensed,
      adminWa: status.adminWhatsapp,
      pasteBlockedCode,
    };
  })()`);
  assert.equal(lockUiStart.lockedOverlayOpen, true, "Packaged app must start locked on fresh machine");
  assert.equal(lockUiStart.tourHiddenWhileLocked, true, "Onboarding tour must wait until license unlocked");
  assert.ok(lockUiStart.titleBarHeight >= 32, "Custom frameless #titleBar must render at top");
  assert.match(lockUiStart.titleBarText, /MF Motion Gen/);
  assert.match(lockUiStart.titleBarText, /V2\.1\.5/);
  assert.match(lockUiStart.titleBarText, /Motion Graphics Studio/);
  assert.equal(lockUiStart.closeButtonClickableOverLock, true, "Custom titlebar controls must remain clickable while locked");
  assert.equal(lockUiStart.hasTopBarBrandDup, false, "#topBar must not duplicate brand label");
  assert.equal(lockUiStart.windowMaximizedInitial, false);
  assert.equal(lockUiStart.licensed, false);
  assert.equal(lockUiStart.adminWa, "085157522768");
  assert.match(lockUiStart.mCode, /^MF2-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.match(lockUiStart.pasteBlockedCode, /LICENSE_REQUIRED/);

  // Click machine code to auto-copy to clipboard
  await studioWindow.webContents.executeJavaScript(`document.getElementById("btnCopyMachineCode").click()`);
  await sleep(150);
  const copiedMachineCode = String(await Promise.resolve(clipboard.readText())).trim();
  assert.equal(copiedMachineCode, lockUiStart.mCode);

  // Invalid code must stay locked with clear Indonesian error
  await studioWindow.webContents.executeJavaScript(`(() => {
    document.getElementById("txtLicenseCodeInput").value = "MF2L-INVALID";
    document.getElementById("btnActivateLicense").click();
  })()`);
  await sleep(200);
  const badAttempt = await studioWindow.webContents.executeJavaScript(`({
    stillLocked: !document.getElementById("licenseLockOverlay")?.classList.contains("hidden"),
    errText: document.getElementById("lblLicenseError")?.textContent?.trim() ?? "",
  })`);
  assert.equal(badAttempt.stillLocked, true);
  assert.ok(badAttempt.errText.length > 0);

  // Issue valid Ed25519 lifetime license via admin signing key on build host & unlock packaged app
  const adminKeyPath = process.env.MF_ADMIN_SIGNING_KEY_PATH || path.join(os.homedir(), ".mf-motion-gen-admin", "admin-signing-key.json");
  assert.equal(fs.existsSync(adminKeyPath), true, `Missing admin signing key for packaged test at ${adminKeyPath}`);
  const adminKey = JSON.parse(fs.readFileSync(adminKeyPath, "utf8"));
  const { issueLifetimeLicenseCode, issueTimedLicenseCode } = await import(
    pathToFileURL(path.join(appPath, "dist", "shared", "licenseCodec.js")).href
  );

  // Verify an already-expired custom 1-day token stays locked cleanly in packaged app
  const expiredOneDayCode = issueTimedLicenseCode({
    machineCode: lockUiStart.mCode,
    privateKeyPem: adminKey.privateKeyPem,
    validDays: 1,
    issuedAtMs: Date.now() - 2 * 86_400_000,
  }).licenseCode;
  await studioWindow.webContents.executeJavaScript(`(() => {
    document.getElementById("txtLicenseCodeInput").value = ${JSON.stringify(expiredOneDayCode)};
    document.getElementById("btnActivateLicense").click();
  })()`);
  await sleep(200);
  const expiredCheck = await studioWindow.webContents.executeJavaScript(`({
    stillLocked: !document.getElementById("licenseLockOverlay")?.classList.contains("hidden"),
    errText: document.getElementById("lblLicenseError")?.textContent?.trim() ?? "",
  })`);
  assert.equal(expiredCheck.stillLocked, true, "Expired 1-day custom license must stay locked");
  assert.match(expiredCheck.errText, /berakhir/i);

  // Issue valid 7-day custom timed license -> unlocks packaged app & shows remaining days in StatusBar
  const timed7DaysCode = issueTimedLicenseCode({
    machineCode: lockUiStart.mCode,
    privateKeyPem: adminKey.privateKeyPem,
    validDays: 7,
  }).licenseCode;
  await studioWindow.webContents.executeJavaScript(`(() => {
    document.getElementById("txtLicenseCodeInput").value = ${JSON.stringify(timed7DaysCode)};
    document.getElementById("btnActivateLicense").click();
  })()`);
  await sleep(250);
  const timedUnlockState = await studioWindow.webContents.executeJavaScript(`(async () => ({
    st: await window.mfStudio.getLicenseStatus(),
    badgeText: document.getElementById("lblLicenseStatusBadge")?.textContent ?? "",
  }))()`);
  assert.equal(timedUnlockState.st.licensed, true);
  assert.equal(timedUnlockState.st.licenseKind, "timed_days");
  assert.equal(timedUnlockState.st.validDays, 7);
  assert.match(timedUnlockState.badgeText, /Sisa/);

  // 1a. Verify app unlocked AND first-run Guided Tour auto-launched right after activation!
  const tourStart = await studioWindow.webContents.executeJavaScript(`(async () => {
    const ov = document.getElementById("tutorialOverlay");
    const badge = document.getElementById("lblTutorialStepBadge")?.textContent;
    const spotRect = document.getElementById("tutorialSpotlight")?.getBoundingClientRect();
    const lockHidden = Boolean(document.getElementById("licenseLockOverlay")?.classList.contains("hidden"));
    const st = await window.mfStudio.getLicenseStatus();
    return {
      lockHidden,
      licensed: st.licensed,
      open: Boolean(ov && !ov.classList.contains("hidden")),
      badge,
      spotWidth: spotRect?.width ?? 0,
    };
  })()`);
  assert.equal(tourStart.lockHidden, true, "Lock overlay must dismiss after valid activation");
  assert.equal(tourStart.licensed, true);
  assert.equal(tourStart.open, true, "First-run guided tour must auto-launch right after first activation");
  assert.equal(tourStart.badge, "Langkah 1 / 7");
  assert.ok(tourStart.spotWidth > 20, "Spotlight rect must target TopBar element");

  for (let i = 0; i < 6; i++) {
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnTutorialNext").click()`);
    await sleep(60);
  }
  const tourEndStep = await studioWindow.webContents.executeJavaScript(`({
    badge: document.getElementById("lblTutorialStepBadge")?.textContent,
    nextLabel: document.getElementById("btnTutorialNext")?.textContent
  })`);
  assert.equal(tourEndStep.badge, "Langkah 7 / 7");
  assert.equal(tourEndStep.nextLabel, "Selesai ✓");

  await studioWindow.webContents.executeJavaScript(`document.getElementById("btnTutorialNext").click()`);
  await sleep(150);
  const tourClosedState = await studioWindow.webContents.executeJavaScript(`(async () => ({
    open: !document.getElementById("tutorialOverlay")?.classList.contains("hidden"),
    onboarding: await window.mfStudio.getOnboardingState()
  }))()`);
  assert.equal(tourClosedState.open, false);
  assert.equal(tourClosedState.onboarding.completed, true);

  // Upgrade cleanly from 7-day timed license to Lifetime Ed25519 license via UI/IPC
  const issuedCode = issueLifetimeLicenseCode({
    machineCode: lockUiStart.mCode,
    privateKeyPem: adminKey.privateKeyPem,
  });
  await studioWindow.webContents.executeJavaScript(`(() => {
    document.getElementById("txtLicenseCodeInput").value = ${JSON.stringify(issuedCode)};
    document.getElementById("btnActivateLicense").click();
  })()`);
  await sleep(250);
  const lifetimeState = await studioWindow.webContents.executeJavaScript(`(async () => ({
    st: await window.mfStudio.getLicenseStatus(),
    badgeText: document.getElementById("lblLicenseStatusBadge")?.textContent ?? "",
  }))()`);
  assert.equal(lifetimeState.st.licensed, true);
  assert.equal(lifetimeState.st.licenseKind, "lifetime");
  assert.match(lifetimeState.badgeText, /Lifetime Aktif/);

  // 1b. Click Copy Prompt AI Studio button and verify OS clipboard + UI feedback
  const prevClipboard = await Promise.resolve(clipboard.readText());
  try {
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnCopyPrompt").click()`);
    let copiedText = "";
    let btnLabel = "";
    for (let i = 0; i < 20; i++) {
      await sleep(80);
      copiedText = String(await Promise.resolve(clipboard.readText()));
      btnLabel = await studioWindow.webContents.executeJavaScript(
        `(document.getElementById("btnCopyPrompt")?.querySelector(".btn-label")?.textContent ?? document.getElementById("btnCopyPrompt")?.textContent ?? "").trim()`
      );
      if (copiedText.includes("MF Motion Gen 2.0") && btnLabel.includes("Tersalin")) break;
    }
    assert.match(copiedText, /Silent Visual Output Only \(NO AUDIO\)/);
    assert.match(copiedText, /data-duration="10"/);
    assert.match(copiedText, /data-fps="60"/);
    assert.match(copiedText, /window\.__hf/);
    assert.equal(btnLabel, "✓ Prompt Tersalin");
  } finally {
    if (typeof prevClipboard === "string" && prevClipboard.length > 0) {
      await Promise.resolve(clipboard.writeText(prevClipboard));
    } else {
      clipboard.clear();
    }
  }

  // 1c. Verify 2.1.4 built-in Showcase auto-played default_preview.html offline without manual approval
  //     AND TopBar "Contoh Hasil" menu lists contoh1..4 (excluding default_preview.html) and opens contoh3 cleanly
  let showcaseDefaultState = null;
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    showcaseDefaultState = await studioWindow.webContents.executeJavaScript(`(async () => {
      const ui = window.__mfWorkbenchUi.getState();
      const dep = ui.dependencyStatus;
      const compStateText = document.getElementById("chipCompositionState")?.textContent ?? "";
      const approveBtnHidden = Boolean(document.getElementById("btnApproveExternalSnapshots")?.classList.contains("hidden"));
      const approveAllBtnHidden = Boolean(document.getElementById("btnApproveAllExternalSnapshots")?.classList.contains("hidden"));
      return {
        sessionId: ui.sessionId,
        isShowcaseMode: ui.isShowcaseMode,
        showcaseItemsCount: ui.showcaseItemsCount,
        chipProjectStatusText: ui.chipProjectStatusText,
        compStateText,
        approveBtnHidden,
        approveAllBtnHidden,
        totalFrames: ui.totalFrames,
        pendingExternalCount: dep?.externalDependencies?.length ?? 0,
        inspName: document.getElementById("inspName")?.textContent ?? "",
      };
    })()`);
    if (showcaseDefaultState.sessionId && showcaseDefaultState.isShowcaseMode && showcaseDefaultState.compStateText === "Preview Terisolasi") break;
  }
  assert.ok(showcaseDefaultState?.sessionId, "Default showcase must auto-load after unlock");
  assert.equal(showcaseDefaultState.isShowcaseMode, true, "Startup preview must run in showcase mode");
  assert.equal(showcaseDefaultState.chipProjectStatusText, "✨ Contoh Animasi");
  assert.equal(showcaseDefaultState.compStateText, "Preview Terisolasi");
  assert.ok(showcaseDefaultState.totalFrames > 0, "default_preview.html must have playable duration frames");
  assert.equal(showcaseDefaultState.pendingExternalCount, 0, "default_preview.html must have zero pending external CDN dependencies");
  assert.equal(showcaseDefaultState.approveBtnHidden, true, "default_preview.html must NOT require Approve & Snapshot Offline click");
  assert.equal(showcaseDefaultState.approveAllBtnHidden, true);

  // Resize to narrow non-fullscreen window (~1080x740) so TopBar wraps to 2 rows, matching real user desktop layout
  studioWindow.setSize(1080, 740);
  await sleep(200);
  await studioWindow.webContents.executeJavaScript(`document.getElementById("btnShowcaseMenu").click()`);
  await sleep(150);
  const showcaseMenuDom = await studioWindow.webContents.executeJavaScript(`(() => {
    const popEl = document.getElementById("showcaseMenuPop");
    const popRect = popEl?.getBoundingClientRect();
    const popHidden = Boolean(popEl?.classList.contains("hidden"));
    const items = Array.from(document.querySelectorAll("#listShowcaseItems button[data-showcase-file]"))
      .map((el) => el.getAttribute("data-showcase-file") || "");
    const tutText = (document.getElementById("btnTutorial")?.textContent ?? "").trim();
    const menuBtnText = (document.getElementById("btnShowcaseMenu")?.textContent ?? "").trim();
    return {
      popHidden,
      items,
      tutText,
      menuBtnText,
      popLeft: popRect?.left ?? -1,
      popRight: popRect?.right ?? -1,
      winWidth: window.innerWidth,
    };
  })()`);
  assert.equal(showcaseMenuDom.popHidden, false, "Clicking Contoh Animasi must open showcase popover");
  assert.equal(showcaseMenuDom.tutText, "", "#btnTutorial must render icon-only without '? Tutorial' text");
  assert.equal(showcaseMenuDom.menuBtnText, "Contoh Animasi ▾");
  assert.ok(
    showcaseMenuDom.popLeft >= 4 && showcaseMenuDom.popRight <= showcaseMenuDom.winWidth - 4,
    `Showcase popover must NOT clip outside non-fullscreen window (${showcaseMenuDom.popLeft}..${showcaseMenuDom.popRight} vs winWidth=${showcaseMenuDom.winWidth})`
  );
  assert.equal(
    showcaseMenuDom.items.some((f) => f.toLowerCase() === "default_preview.html"),
    false,
    "Contoh Animasi gallery menu must exclude default_preview.html"
  );
  assert.ok(showcaseMenuDom.items.includes("contoh1.html"), "Gallery menu must include contoh1.html");
  assert.ok(showcaseMenuDom.items.includes("contoh3.html"), "Gallery menu must include contoh3.html");

  await studioWindow.webContents.executeJavaScript(
    `document.querySelector('#listShowcaseItems button[data-showcase-file="contoh3.html"]').click()`
  );
  studioWindow.setSize(1280, 780);
  let showcaseGalleryState = null;
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    showcaseGalleryState = await studioWindow.webContents.executeJavaScript(`(() => {
      const ui = window.__mfWorkbenchUi.getState();
      const dep = ui.dependencyStatus;
      const inspName = document.getElementById("inspName")?.textContent ?? "";
      const approveBtnHidden = Boolean(document.getElementById("btnApproveExternalSnapshots")?.classList.contains("hidden"));
      const approveAllBtnHidden = Boolean(document.getElementById("btnApproveAllExternalSnapshots")?.classList.contains("hidden"));
      return {
        sessionId: ui.sessionId,
        isShowcaseMode: ui.isShowcaseMode,
        inspName,
        approveBtnHidden,
        approveAllBtnHidden,
        pendingExternalCount: dep?.externalDependencies?.length ?? 0,
        compStateText: document.getElementById("chipCompositionState")?.textContent ?? "",
      };
    })()`);
    if (
      showcaseGalleryState.sessionId &&
      showcaseGalleryState.sessionId !== showcaseDefaultState.sessionId &&
      showcaseGalleryState.isShowcaseMode &&
      showcaseGalleryState.compStateText === "Preview Terisolasi"
    ) {
      break;
    }
  }
  assert.notEqual(
    showcaseGalleryState?.sessionId,
    showcaseDefaultState.sessionId,
    "Clicking contoh3.html must open a fresh showcase preview session"
  );
  assert.equal(showcaseGalleryState.isShowcaseMode, true);
  assert.equal(showcaseGalleryState.compStateText, "Preview Terisolasi");
  assert.equal(showcaseGalleryState.pendingExternalCount, 0, "contoh3.html must have zero pending external CDN dependencies");
  assert.equal(showcaseGalleryState.approveBtnHidden, true, "contoh3.html must NOT require Approve & Snapshot Offline click");
  assert.equal(showcaseGalleryState.approveAllBtnHidden, true);

  // 2. Paste HTML using bundled catalog dependency (animejs@3.2.2 CDN ref -> Resolve Offline)
  //    + window.__timelines.main / window.__hf so deterministic timeline & Export Parity run cleanly
  const pastedHtml = `<!doctype html>
<html>
<head>
  <meta charset="UTF-8" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; animation: none !important; transition: none !important; }
    html, body, #root { width: 640px; height: 360px; overflow: hidden; background: #09111f; }
    #box { position: absolute; left: 40px; top: 120px; width: 120px; height: 120px; background: #38bdf8; border-radius: 12px; }
  </style>
  <script src="https://cdn.jsdelivr.net/npm/animejs@3.2.2/lib/anime.min.js"></script>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="640" data-height="360" data-fps="30">
    <div id="box"></div>
  </div>
  <script>
    const el = document.getElementById("box");
    const anim = anime({ targets: el, translateX: 400, duration: 500, easing: "linear", autoplay: false });
    const seekTo = (tSec) => {
      anim.seek(Math.max(0, Math.min(500, Number(tSec || 0) * 1000)));
    };
    window.__hf = { duration: 0.5, seek: seekTo };
    window.__timelines = { main: { duration: () => 0.5, seek: seekTo } };
  </script>
</body>
</html>`;

  await studioWindow.webContents.executeJavaScript(`
    document.getElementById("btnTogglePaste").click();
    document.getElementById("txtPasteHtml").value = ${JSON.stringify(pastedHtml)};
    document.getElementById("btnLoadPaste").click();
  `);

  // Wait until dependencies status lists animejs@3.2.2
  let depStatus = null;
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    depStatus = await studioWindow.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState().dependencyStatus`);
    if (depStatus && depStatus.candidateActions && depStatus.candidateActions.length > 0) break;
  }
  assert.ok(depStatus && depStatus.candidateActions.length > 0, "Bundled catalog animejs action must be detected in packaged app");

  const compId = depStatus.compositionId;
  const findingId = depStatus.candidateActions[0].findingId;
  const resolvePreview = await studioWindow.webContents.executeJavaScript(
    `window.mfStudio.previewDependencyResolution(${JSON.stringify(compId)}, ${JSON.stringify(findingId)}, false)`
  );
  assert.equal(resolvePreview.ok, true, `Bundled catalog resolve preview failed: ${JSON.stringify(resolvePreview)}`);
  const applyResolve = await studioWindow.webContents.executeJavaScript(
    `window.mfStudio.applyDependencyResolution(${JSON.stringify(resolvePreview.preview.proposalId)})`
  );
  assert.equal(applyResolve.ok, true, `Bundled catalog apply failed: ${JSON.stringify(applyResolve)}`);

  const sessionId = applyResolve.session?.sessionId ?? previewManager.getActiveSession()?.sessionId;
  assert.ok(sessionId, "SessionId must exist after bundled catalog promotion");

  const evalInRenderer = async (label, expr) => {
    console.log(`[CLEAN-VERIFY] step: ${label}`);
    const wrapped = await studioWindow.webContents.executeJavaScript(`(async () => {
      try {
        const val = await (${expr});
        return { __evalOk: true, value: val };
      } catch (e) {
        return { __evalOk: false, message: String(e && e.stack ? e.stack : e) };
      }
    })()`);
    if (!wrapped.__evalOk) {
      throw new Error(`Renderer step "${label}" threw: ${wrapped.message}`);
    }
    return wrapped.value;
  };

  // 3. Run real Verify Export Parity (exercises bundled ffmpeg.exe + ffprobe.exe + chrome-headless-shell.exe inside utilityProcess!)
  const parityRes = await evalInRenderer(
    "runWebGlParityVerification",
    `window.mfStudio.runWebGlParityVerification(${JSON.stringify(compId)})`
  );
  assert.equal(parityRes.ok, true, `Packaged clean-machine parity verification failed: ${JSON.stringify(parityRes)}`);
  assert.equal(parityRes.parityEvidence?.gateStatus, "PASS", `Parity gate must PASS cleanly: ${JSON.stringify(parityRes)}`);

  // 4. Export real MP4 + Save & Reopen .mfproj
  const outMfproj = path.join(workRoot, "clean-packaged.mfproj");
  const origShowSave = dialog.showSaveDialog;
  const origShowOpen = dialog.showOpenDialog;
  let exportedMp4Path = null;
  try {
    const renderRes = await evalInRenderer(
      "startSessionRender",
      `window.mfStudio.startSessionRender({
        sessionId: ${JSON.stringify(sessionId)},
        format: "mp4",
        quality: "standard",
        fps: { num: 30, den: 1 }
      })`
    );
    assert.equal(renderRes.status, "complete", `Packaged MP4 export failed: ${JSON.stringify(renderRes)}`);
    exportedMp4Path = renderRes.outputPath;
    assert.ok(
      exportedMp4Path && fs.existsSync(exportedMp4Path) && fs.statSync(exportedMp4Path).size > 1000,
      `Exported MP4 must be non-empty: ${exportedMp4Path}`
    );

    dialog.showSaveDialog = async () => ({ canceled: false, filePath: outMfproj });
    const saveRes = await evalInRenderer(
      "saveProject",
      `window.mfStudio.saveProject({
        sessionId: ${JSON.stringify(sessionId)},
        saveAs: false,
        exportSettings: {
          format: "mp4",
          quality: "standard",
          fpsMode: "source",
          fps: { num: 30, den: 1 },
          crf: null
        }
      })`
    );
    assert.equal(saveRes.ok, true, `Save .mfproj failed: ${JSON.stringify(saveRes)}`);
    assert.ok(fs.existsSync(outMfproj), ".mfproj archive must be written");

    await evalInRenderer("closeSession", `window.mfStudio.closeSession(${JSON.stringify(sessionId)})`);
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [outMfproj] });
    const openRes = await evalInRenderer("openProjectDialog", `window.mfStudio.openProjectDialog()`);
    assert.equal(openRes.ok, true, `Reopen .mfproj failed: ${JSON.stringify(openRes)}`);

    // Verify TopBar "? Tutorial" button replays the Guided Tour cleanly even while Preview is mounted
    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnTutorial").click()`);
    await sleep(250);
    const replayState = await studioWindow.webContents.executeJavaScript(`({
      open: !document.getElementById("tutorialOverlay")?.classList.contains("hidden"),
      badge: document.getElementById("lblTutorialStepBadge")?.textContent
    })`);
    assert.equal(replayState.open, true, "Clicking ? Tutorial must reopen guided tour");
    assert.equal(replayState.badge, "Langkah 1 / 7");

    await studioWindow.webContents.executeJavaScript(`document.getElementById("btnTutorialSkip").click()`);
    await sleep(150);
    const afterSkip = await studioWindow.webContents.executeJavaScript(
      `document.getElementById("tutorialOverlay")?.classList.contains("hidden")`
    );
    assert.equal(afterSkip, true);

    // Verify 2.1.2 collapsible side panels & tab switching cleanly
    const uiRespCheck = await studioWindow.webContents.executeJavaScript(`(() => {
      document.getElementById("btnToggleLeftPanel").click();
      document.getElementById("btnToggleRightPanel").click();
      const collapsedBoth =
        document.body.classList.contains("left-collapsed") &&
        document.body.classList.contains("right-collapsed");
      document.getElementById("btnToggleLeftPanel").click();
      document.getElementById("btnToggleRightPanel").click();
      document.getElementById("btnTabLeftAnalyzer").click();
      document.getElementById("btnTabRightQueue").click();
      const restored =
        !document.body.classList.contains("left-collapsed") &&
        !document.body.classList.contains("right-collapsed") &&
        document.getElementById("btnTabLeftAnalyzer").classList.contains("active") &&
        document.getElementById("btnTabRightQueue").classList.contains("active");
      return { collapsedBoth, restored };
    })()`);
    assert.equal(uiRespCheck.collapsedBoth, true, "Side panel toggles must collapse left and right panels");
    assert.equal(uiRespCheck.restored, true, "Toggles and tab switchers must restore panels and activate tabs cleanly");
  } finally {
    dialog.showSaveDialog = origShowSave;
    dialog.showOpenDialog = origShowOpen;
  }

  console.log("=== PACKAGED CLEAN-MACHINE VERIFICATION PASSED ===");
  console.log(
    JSON.stringify(
      {
        isPackaged: app.isPackaged,
        appPath,
        resourcesPath,
        depCatalogResolved: true,
        showcaseDefaultAutoLoaded: Boolean(showcaseDefaultState?.isShowcaseMode),
        showcaseGalleryItems: showcaseMenuDom.items,
        showcaseContoh3AutoApproved: Boolean(showcaseGalleryState?.isShowcaseMode && showcaseGalleryState?.approveBtnHidden),
        parityGateStatus: parityRes.parityEvidence?.gateStatus,
        exportedMp4Bytes: fs.statSync(exportedMp4Path).size,
        mfprojBytes: fs.statSync(outMfproj).size,
        securityViolationCount: securityViolations.length,
        consoleErrorCount: consoleErrors.length,
      },
      null,
      2
    )
  );

  assert.equal(securityViolations.length, 0, `Unexpected security violations: ${JSON.stringify(securityViolations)}`);
  assert.equal(consoleErrors.length, 0, `Unexpected studio console errors: ${JSON.stringify(consoleErrors)}`);

  await previewManager.disposeActiveSession();
  await coordinator.shutdown();
  studioWindow.destroy();
  return 0;
}
