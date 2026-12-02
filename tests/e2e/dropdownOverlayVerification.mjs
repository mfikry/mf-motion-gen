import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { dialog } from "electron";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";
import { purgeSessionDirectorySync } from "../../dist/main/import/sessionFsUtils.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runElectronVerification({ BrowserWindow, RenderCoordinator }) {
  const repoRoot = process.cwd();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-e2e-dropdown-"));
  const compPath = path.join(workDir, "square_demo.html");
  fs.writeFileSync(
    compPath,
    `<!doctype html>
<html>
<body style="margin:0;width:1080px;height:1080px;background:linear-gradient(135deg,#0ea5e9,#9333ea);overflow:hidden;font-family:sans-serif;color:#fff;">
  <div data-composition-id="main" data-start="0" data-duration="2" data-width="1080" data-height="1080" data-fps="30">
    <div id="hero" style="position:absolute;left:70px;top:60px;width:940px;height:960px;border:10px solid #fef08a;background:rgba(15,23,42,0.62);display:flex;align-items:center;justify-content:center;font-size:66px;font-weight:800;">
      VIDEO PREVIEW AREA
    </div>
  </div>
  <script>window.__timelines = { main: { duration: () => 2, seek: () => {} } };</script>
</body>
</html>`,
    "utf8"
  );

  const win = new BrowserWindow({
    width: 1280,
    height: 780,
    backgroundColor: "#0b0f19",
    show: process.env.MF_CAPTURE_SCREENSHOT_DIR ? true : false,
    paintWhenInitiallyHidden: true,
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
  const coord = new RenderCoordinator();
  const studioHtmlPath = path.join(repoRoot, "src", "renderer", "index.html");
  const ctrl = registerStudioIpcHandlers(
    win,
    pathToFileURL(studioHtmlPath).href,
    pm,
    coord
  );

  const origShowOpenDialog = dialog.showOpenDialog;
  let dialogClicks = [];
  dialog.showOpenDialog = async (_w, opts) => {
    dialogClicks.push(opts?.title || "open");
    return { canceled: true, filePaths: [] };
  };

  async function realClickAt(x, y) {
    if (!win.isDestroyed()) {
      win.focus();
      win.webContents.focus();
    }
    const px = Math.round(x);
    const py = Math.round(y);
    win.webContents.sendInputEvent({ type: "mouseMove", x: px, y: py });
    win.webContents.sendInputEvent({ type: "mouseDown", x: px, y: py, button: "left", clickCount: 1 });
    await sleep(30);
    win.webContents.sendInputEvent({ type: "mouseUp", x: px, y: py, button: "left", clickCount: 1 });
    await sleep(100);
  }

  try {
    await win.loadFile(studioHtmlPath);
    await sleep(300);

    await ctrl.importBatchHtmlFiles([compPath], false);
    await win.webContents.executeJavaScript(`document.querySelector('#listCompositions .comp-item')?.click()`);
    for (let i = 0; i < 40; i += 1) {
      await sleep(50);
      const sid = await win.webContents.executeJavaScript(`window.__mfWorkbenchUi.getState().sessionId`);
      if (sid && pm.getActiveSession()?.sessionId === sid) break;
    }
    await sleep(300);

    const activeSess = pm.getActiveSession();
    assert.ok(activeSess, "Active preview session must exist");
    assert.equal(activeSess.view.getVisible(), true, "Preview WebContentsView starts visible");
    const initialBounds = activeSess.view.getBounds();

    // 1. Open "+ Tambahkan ke Project" dropdown via real mouse click
    const btnRect = await win.webContents.executeJavaScript(`(() => {
      const b = document.getElementById("btnAddToProject").getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, disabled: document.getElementById("btnAddToProject").disabled };
    })()`);
    assert.equal(btnRect.disabled, false, "+ Tambahkan ke Project button must be enabled");
    await realClickAt(btnRect.x, btnRect.y);

    // Wait up to 800ms for capturePage -> (backdrop decode if visible) -> setVisible(false) handshake
    const winVisible = win.isVisible();
    for (let i = 0; i < 20; i += 1) {
      await sleep(40);
      const bReady = await win.webContents.executeJavaScript(`(() => {
        const img = document.getElementById("viewportMenuBackdrop");
        return !img.classList.contains("hidden") && img.complete && img.naturalWidth > 0;
      })()`);
      if (pm.isOverlaySuspended() && !activeSess.view.getVisible() && (!winVisible || bReady)) break;
    }

    const debugState = await win.webContents.executeJavaScript(`({
      hidden: document.getElementById("addProjectMenu").classList.contains("hidden"),
      sessionId: window.__mfWorkbenchUi.getState().sessionId,
      overlaySuspended: ${pm.isOverlaySuspended()},
    })`);
    assert.equal(debugState.hidden, false, `Menu should be open after real click: ${JSON.stringify(debugState)}`);
    assert.equal(pm.isOverlaySuspended(), true, "PreviewContainerManager must suspend overlapping WebContentsView while dropdown is open");
    assert.equal(activeSess.view.getVisible(), false, "Child WebContentsView must yield to allow Studio dropdown on top");

    // 2. Verify menu placement, non-clipping, backdrop image presence, and hit-testing on ALL 3 items
    const openInspect = await win.webContents.executeJavaScript(`(() => {
      const rect = (id) => {
        const el = document.getElementById(id);
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const topBar = rect("topBar");
      const btn = rect("btnAddToProject");
      const menu = rect("addProjectMenu");
      const backdrop = document.getElementById("viewportMenuBackdrop");
      const ids = ["btnAddHtml", "btnAddFolder", "btnAddZip"];
      const items = ids.map((id) => {
        const ir = rect(id);
        const cx = ir.left + ir.width / 2;
        const cy = ir.top + ir.height / 2;
        const hitEl = document.elementFromPoint(cx, cy);
        return {
          id,
          rect: ir,
          cx,
          cy,
          hitMatches: Boolean(hitEl && (hitEl.id === id || document.getElementById(id).contains(hitEl))),
        };
      });
      return {
        hidden: document.getElementById("addProjectMenu").classList.contains("hidden"),
        backdropVisible: !backdrop.classList.contains("hidden") && backdrop.src.startsWith("data:image/png;base64,"),
        backdropRect: rect("viewportMenuBackdrop"),
        topBar,
        btn,
        menu,
        items,
      };
    })()`);

    assert.equal(openInspect.hidden, false);
    if (win.isVisible()) {
      assert.equal(openInspect.backdropVisible, true, "Frozen preview snapshot backdrop must remain visible beneath open menu");
    }
    assert.ok(openInspect.menu.bottom > openInspect.topBar.bottom, "Dropdown intentionally overflows below topBar without clipping");
    assert.ok(openInspect.menu.bottom <= initialBounds.y + initialBounds.height, "Dropdown sits over preview stage region cleanly");
    assert.ok(Math.abs(openInspect.menu.right - openInspect.btn.right) <= 2, "Dropdown right edge stays anchored to trigger button");
    assert.ok(Math.abs(openInspect.menu.top - openInspect.btn.bottom - 4) <= 2, "Dropdown top stays 4px below trigger button");

    for (const item of openInspect.items) {
      assert.ok(item.rect.width > 100 && item.rect.height >= 20, `${item.id} must have non-collapsed visible geometry`);
      assert.equal(item.hitMatches, true, `document.elementFromPoint must hit ${item.id} directly (not covered)`);
    }

    if (process.env.MF_CAPTURE_SCREENSHOT_DIR) {
      const pngOpen = await win.capturePage();
      fs.writeFileSync(
        path.join(process.env.MF_CAPTURE_SCREENSHOT_DIR, "dropdown_after_fix.png"),
        pngOpen.toPNG()
      );
    }

    // 3. Window resize while dropdown is open -> menu tracks trigger button & backdrop tracks stage!
    win.setSize(1040, 740);
    await sleep(300);
    const resizedInspect = await win.webContents.executeJavaScript(`(() => {
      const b = document.getElementById("btnAddToProject").getBoundingClientRect();
      const m = document.getElementById("addProjectMenu").getBoundingClientRect();
      const bd = document.getElementById("viewportMenuBackdrop").getBoundingClientRect();
      const st = document.getElementById("viewportStage").getBoundingClientRect();
      return {
        hidden: document.getElementById("addProjectMenu").classList.contains("hidden"),
        btn: { right: b.right, bottom: b.bottom },
        menu: { top: m.top, right: m.right, width: m.width, height: m.height },
        backdropWithinStage: !document.getElementById("viewportMenuBackdrop").classList.contains("hidden")
          ? bd.left >= st.left - 1 && bd.right <= st.right + 1 && bd.width > 50
          : true,
      };
    })()`);
    assert.equal(resizedInspect.hidden, false);
    assert.ok(Math.abs(resizedInspect.menu.right - resizedInspect.btn.right) <= 2, "Menu stays anchored after resize");
    assert.ok(Math.abs(resizedInspect.menu.top - resizedInspect.btn.bottom - 4) <= 2, "Menu vertical anchor stays synced after resize");
    assert.equal(resizedInspect.backdropWithinStage, true, "Preview backdrop tracks stage on resize");

    if (process.env.MF_CAPTURE_SCREENSHOT_DIR) {
      const pngResized = await win.capturePage();
      fs.writeFileSync(
        path.join(process.env.MF_CAPTURE_SCREENSHOT_DIR, "dropdown_after_resize.png"),
        pngResized.toPNG()
      );
    }

    // Restore window size cleanly
    win.setSize(1280, 780);
    await sleep(250);

    // 4. Outside click directly inside Video Preview region closes dropdown & restores live WebContentsView!
    const outsidePreviewPt = await win.webContents.executeJavaScript(`(() => {
      const st = document.getElementById("viewportStage").getBoundingClientRect();
      const m = document.getElementById("addProjectMenu").getBoundingClientRect();
      return { x: st.left + 40, y: m.bottom + 40 };
    })()`);
    await realClickAt(outsidePreviewPt.x, outsidePreviewPt.y);
    await sleep(150);

    const afterOutsideClick = await win.webContents.executeJavaScript(`({
      menuHidden: document.getElementById("addProjectMenu").classList.contains("hidden"),
      backdropHidden: document.getElementById("viewportMenuBackdrop").classList.contains("hidden"),
    })`);
    assert.equal(afterOutsideClick.menuHidden, true, "Clicking outside (including Video Preview area) must close dropdown");
    assert.equal(afterOutsideClick.backdropHidden, true);
    assert.equal(pm.isOverlaySuspended(), false);
    assert.equal(activeSess.view.getVisible(), true, "Live WebContentsView must be restored after outside click");

    // 5. Real mouse clicks on ALL 3 dropdown items work cleanly
    for (const itemId of ["btnAddHtml", "btnAddFolder", "btnAddZip"]) {
      const triggerPt = await win.webContents.executeJavaScript(`(() => {
        const b = document.getElementById("btnAddToProject").getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      })()`);
      await realClickAt(triggerPt.x, triggerPt.y);
      await sleep(120);

      const itemPt = await win.webContents.executeJavaScript(`(() => {
        const el = document.getElementById(${JSON.stringify(itemId)});
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await realClickAt(itemPt.x, itemPt.y);
      await sleep(150);

      assert.equal(pm.isOverlaySuspended(), false, `After clicking ${itemId}, preview overlay must resume`);
      assert.equal(activeSess.view.getVisible(), true, `After clicking ${itemId}, preview WebContentsView must be visible`);
    }
    assert.equal(dialogClicks.length, 3, `Expected all 3 dropdown buttons to trigger dialogs, got ${dialogClicks.length}`);

    // 6. Toolbar & Preview bounds stayed unchanged throughout
    const finalViewBounds = activeSess.view.getBounds();
    assert.deepEqual(finalViewBounds, initialBounds, "Video Preview WebContentsView bounds must remain unchanged");

    console.log("DROPDOWN_OVERLAY_E2E_VERIFIED:", JSON.stringify({
      dialogClicks,
      initialBounds,
      finalViewBounds,
      allHitTestsPassed: true,
    }));
    return 0;
  } finally {
    dialog.showOpenDialog = origShowOpenDialog;
    if (!win.isDestroyed()) win.destroy();
    await ctrl.dispose().catch(() => {});
    await coord.shutdown().catch(() => {});
    await pm.disposeActiveSession().catch(() => {});
    purgeSessionDirectorySync(workDir);
  }
}
