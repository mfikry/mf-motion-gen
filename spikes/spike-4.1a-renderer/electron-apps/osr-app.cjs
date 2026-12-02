const { app, BrowserWindow } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs");

const navUrl = process.env.SPIKE_NAV_URL;
let activeSeek = null;
const paintEventsLog = [];
const orphanPaintEvents = [];

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    frame: false,
    resizable: false,
    enableLargerThanScreen: true,
    width: 1920,
    height: 1080,
    useContentSize: true,
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setContentSize(1920, 1080);

  win.webContents.setFrameRate(30);

  win.webContents.on("paint", (_event, dirty, image) => {
    const arrivalMs = Date.now();
    const size = image.getSize();
    const pngBuf = image.toPNG();
    const pngSha256 = crypto.createHash("sha256").update(pngBuf).digest("hex");

    const record = {
      arrivalMs,
      dirty,
      width: size.width,
      height: size.height,
      pngBytes: pngBuf.length,
      pngSha256,
      pngBase64: pngBuf.toString("base64"),
    };

    if (activeSeek && !activeSeek.windowClosed && arrivalMs <= activeSeek.deadlineAt) {
      activeSeek.paints.push({
        ...record,
        deltaFromDispatchMs: arrivalMs - activeSeek.dispatchedAt,
      });
    } else {
      orphanPaintEvents.push({
        arrivalMs,
        dirty,
        width: size.width,
        height: size.height,
        pngSha256,
        reason: activeSeek?.windowClosed
          ? "arrived_after_window_closed_belonging_to_prior_or_orphan"
          : "no_active_seek_or_past_deadline",
        lastClosedSeekId: activeSeek?.seekId ?? null,
      });
    }
    paintEventsLog.push({ arrivalMs, activeSeekId: activeSeek?.windowClosed ? null : activeSeek?.seekId ?? null, pngSha256 });
  });

  await win.loadURL(navUrl);

  const preflight = await win.webContents.executeJavaScript(`(async () => {
    const deadline = Date.now() + 5000;
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    while (Date.now() < deadline) {
      const tl = window.__timelines && window.__timelines.main;
      if (tl && typeof tl.seek === "function") {
        return {
          ok: true,
          hasWindowHf: typeof window.__hf !== "undefined",
          duration: typeof tl.duration === "function" ? tl.duration() : null
        };
      }
      await new Promise(r => setTimeout(r, 50));
    }
    return { ok: false, error: "TIMELINE_PREFLIGHT_TIMEOUT" };
  })()`);

  if (!preflight?.ok) {
    process.stdout.write(JSON.stringify({ ok: false, preflight }) + "\n");
    app.quit();
    return;
  }

  await new Promise((r) => setTimeout(r, 350));
  const initialStartupPaints = orphanPaintEvents.splice(0, orphanPaintEvents.length);

  const steps = JSON.parse(process.env.SPIKE_OSR_STEPS || "[]");

  // Track T3-A: paint event + invalidate() with STRICT serial lock (max 1 active seek)
  const t3aResults = [];
  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    if (activeSeek && !activeSeek.windowClosed) {
      throw new Error("VIOLATION: Attempted overlapping seek while prior seek active");
    }

    const seekId = `t3a_${idx}_${step.label}`;
    const dispatchedAt = Date.now();
    activeSeek = {
      seekId,
      dispatchedAt,
      deadlineAt: dispatchedAt + 1200,
      windowClosed: false,
      paints: [],
    };

    const seekDone = await win.webContents.executeJavaScript(`(() => {
      const tl = window.__timelines.main;
      tl.pause();
      tl.seek(${step.t}, true);
      return { time: tl.time(), paused: tl.paused() };
    })()`);

    win.webContents.invalidate();

    const startWait = Date.now();
    let firstPaintAt = null;
    while (Date.now() < activeSeek.deadlineAt) {
      if (activeSeek.paints.length > 0 && !firstPaintAt) {
        firstPaintAt = Date.now();
      }
      if (firstPaintAt && Date.now() - firstPaintAt >= 120) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    activeSeek.windowClosed = true;
    const windowClosedAt = Date.now();
    const capturedPaints = activeSeek.paints;

    await new Promise((r) => setTimeout(r, 100));

    t3aResults.push({
      seekId,
      label: step.label,
      frameIndex: step.frameIndex,
      t: step.t,
      seekDone,
      dispatchedAt,
      windowClosedAt,
      waitElapsedMs: windowClosedAt - startWait,
      paintCountInWindow: capturedPaints.length,
      selectedPaint: capturedPaints.length > 0 ? capturedPaints[capturedPaints.length - 1] : null,
      earlierInWindowPaintsCount: Math.max(0, capturedPaints.length - 1),
    });
  }

  // Track T3-B: Separate webContents.capturePage() path
  const t3bResults = [];
  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    const seekDone = await win.webContents.executeJavaScript(`(() => {
      const tl = window.__timelines.main;
      tl.pause();
      tl.seek(${step.t}, true);
      return { time: tl.time(), paused: tl.paused() };
    })()`);
    win.webContents.invalidate();
    await new Promise((r) => setTimeout(r, 80));
    const img = await win.webContents.capturePage();
    const pngBuf = img.toPNG();
    const size = img.getSize();
    t3bResults.push({
      label: step.label,
      frameIndex: step.frameIndex,
      t: step.t,
      seekDone,
      width: size.width,
      height: size.height,
      pngBytes: pngBuf.length,
      pngBase64: pngBuf.toString("base64"),
    });
  }

  const outFile = process.env.SPIKE_OSR_OUTFILE;
  const payload = {
    ok: true,
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    nodeVersion: process.versions.node,
    preflight,
    initialStartupPaintsCount: initialStartupPaints.length,
    orphanPaintEvents,
    t3aResults,
    t3bResults,
  };
  fs.writeFileSync(outFile, JSON.stringify(payload));
  process.stdout.write(JSON.stringify({ ok: true, outFile }) + "\n");
  app.quit();
});
