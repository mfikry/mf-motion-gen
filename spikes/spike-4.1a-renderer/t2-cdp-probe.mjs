import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CdpClient,
  getFreePort,
  inspectPortBindingAndCmdline,
  verifyPortClosed,
  waitForCdpEndpoint,
} from "./lib/cdp-client.mjs";
import { startReadOnlyFixtureServer } from "./lib/http-fixture-server.mjs";
import {
  compareCanonicalRgbaBuffers,
  computeFfmpegSsimPsnr,
  decodeBase64PngToCanonicalRgba,
} from "./lib/image-metrics.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const pocRoot = path.join(repoRoot, "poc", "hyperframes-spike");
const artifactsDir = path.join(__dirname, "artifacts", "t2");
const t1ArtifactsDir = path.join(__dirname, "artifacts", "t1");
fs.mkdirSync(artifactsDir, { recursive: true });

const C1_BIN = path.join(
  __dirname,
  "browsers",
  "156.0.8078.80",
  "chrome-headless-shell-win64",
  "chrome-headless-shell.exe"
);
const ELECTRON_BIN = path.join(__dirname, "node_modules", "electron", "dist", "electron.exe");
const ELECTRON_APP = path.join(__dirname, "electron-apps", "cdp-app.cjs");

const FPS = 30;
const INTERVAL_MS = 1000 / FPS;

const SAMPLES = [
  { label: "fwd_F0", frameIndex: 0, t: 0 / FPS },
  { label: "fwd_F30", frameIndex: 30, t: 30 / FPS },
  { label: "fwd_F150", frameIndex: 150, t: 150 / FPS },
  { label: "fwd_F270", frameIndex: 270, t: 270 / FPS },
  { label: "fwd_F299", frameIndex: 299, t: 299 / FPS },
  { label: "repeat_F150", frameIndex: 150, t: 150 / FPS },
  { label: "bwd_F0", frameIndex: 0, t: 0 / FPS },
  { label: "bwd_F30", frameIndex: 30, t: 30 / FPS },
  { label: "rand_F270", frameIndex: 270, t: 270 / FPS },
];

async function probeTarget({ id, label, bin, buildArgs, navUrl }) {
  const outDir = path.join(artifactsDir, id);
  fs.mkdirSync(outDir, { recursive: true });

  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `spike-t2-${id}-`));
  const args = buildArgs(cdpPort, userDataDir);

  const report = {
    id,
    label,
    bin,
    requestedArgs: args,
    startedAt: new Date().toISOString(),
  };

  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: cleanEnv });
  let stdoutLog = "";
  let stderrLog = "";
  proc.stdout.on("data", (d) => (stdoutLog += d.toString("utf8")));
  proc.stderr.on("data", (d) => (stderrLog += d.toString("utf8")));

  let cdp = null;
  let targetId = null;

  try {
    const versionInfo = await waitForCdpEndpoint(cdpPort, 15000);
    report.versionInfo = versionInfo;
    report.osInspection = inspectPortBindingAndCmdline(cdpPort, proc.pid);

    cdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
    await cdp.connect();

    // 1. Probe Target.createTarget with enableBeginFrameControl: true
    let createdWithBfc = false;
    try {
      const createRes = await cdp.send("Target.createTarget", {
        url: "about:blank",
        width: 1920,
        height: 1080,
        enableBeginFrameControl: true,
      });
      targetId = createRes.targetId;
      createdWithBfc = true;
      report.targetCreateWithBeginFrameControl = { ok: true, targetId };
    } catch (err) {
      report.targetCreateWithBeginFrameControl = { ok: false, error: err.message };
      // Try creating normal target or attaching to existing page target to inspect HeadlessExperimental separately
      try {
        const createFallback = await cdp.send("Target.createTarget", { url: "about:blank" });
        targetId = createFallback.targetId;
        report.targetCreateFallback = { ok: true, targetId };
      } catch (err2) {
        report.targetCreateFallback = { ok: false, error: err2.message };
        const targetsRes = await cdp.send("Target.getTargets", {});
        const pageTarget = (targetsRes.targetInfos || []).find((t) => t.type === "page");
        if (pageTarget) {
          targetId = pageTarget.targetId;
          report.existingPageTargetFallback = { ok: true, targetId, url: pageTarget.url };
        }
      }
    }

    if (!targetId) {
      throw new Error("No targetId available to attach CDP child session");
    }

    const attachRes = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = attachRes.sessionId;
    report.attachChildSession = { ok: Boolean(sessionId), sessionId };

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
      sessionId
    );

    // 2. Diagnostic-only HeadlessExperimental.enable
    try {
      await cdp.send("HeadlessExperimental.enable", {}, sessionId);
      report.headlessExperimentalEnableDiagnostic = { ok: true };
    } catch (err) {
      report.headlessExperimentalEnableDiagnostic = { ok: false, error: err.message };
    }

    // 3. Direct HeadlessExperimental.beginFrame availability probe before navigation
    let beginFrameWorks = false;
    try {
      await cdp.send(
        "HeadlessExperimental.beginFrame",
        { frameTimeTicks: 33.3333, interval: INTERVAL_MS, noDisplayUpdates: true },
        sessionId,
        4000
      );
      beginFrameWorks = true;
      report.beginFrameDirectProbe = { ok: true, createdWithBfc };
    } catch (err) {
      report.beginFrameDirectProbe = { ok: false, createdWithBfc, error: err.message };
    }

    // 4. Navigate to raw HTML (with warmup beginFrame ticks only if beginFrameWorks)
    const loadPromise = cdp.waitForEvent("Page.loadEventFired", (_p, sid) => sid === sessionId, 15000);
    await cdp.send("Page.navigate", { url: navUrl }, sessionId);

    let stepCounter = 1;
    if (beginFrameWorks) {
      let loadDone = false;
      loadPromise.then(() => (loadDone = true)).catch(() => (loadDone = true));
      while (!loadDone && stepCounter < 180) {
        stepCounter++;
        await cdp.send(
          "HeadlessExperimental.beginFrame",
          {
            frameTimeTicks: stepCounter * INTERVAL_MS,
            interval: INTERVAL_MS,
            noDisplayUpdates: true,
          },
          sessionId,
          5000
        );
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    await loadPromise;

    // 5. Preflight check on raw HTML (window.__timelines.main.seek ONLY)
    const preflightEval = await cdp.send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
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
        })()`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId
    );
    report.preflight = preflightEval?.result?.value;
    if (!report.preflight?.ok) {
      throw new Error(`Preflight failed: ${JSON.stringify(report.preflight)}`);
    }

    // 6. Probe virtualTimeTicksBase after load
    let baseTicks = 0;
    try {
      const vt = await cdp.send("Emulation.setVirtualTimePolicy", { policy: "pause" }, sessionId);
      report.virtualTimePolicyAfterLoad = { ok: true, result: vt };
      if (beginFrameWorks && typeof vt?.virtualTimeTicksBase === "number") {
        try {
          await cdp.send(
            "HeadlessExperimental.beginFrame",
            {
              frameTimeTicks: vt.virtualTimeTicksBase + INTERVAL_MS,
              interval: INTERVAL_MS,
              noDisplayUpdates: true,
            },
            sessionId,
            3000
          );
          baseTicks = vt.virtualTimeTicksBase;
          stepCounter = 1;
          report.timeTicksMode = "virtualTimeTicksBase";
        } catch (err) {
          report.timeTicksMode = "zeroBaseFallback";
          report.virtualBaseBeginFrameError = err.message;
        }
      }
    } catch (err) {
      report.virtualTimePolicyAfterLoad = { ok: false, error: err.message };
    }

    if (beginFrameWorks) {
      stepCounter++;
      await cdp.send(
        "HeadlessExperimental.beginFrame",
        {
          frameTimeTicks: baseTicks + stepCounter * INTERVAL_MS,
          interval: INTERVAL_MS,
          noDisplayUpdates: false,
        },
        sessionId
      );

      // Capture full sample set via beginFrame
      const samples = [];
      const byFrame = new Map();
      for (const s of SAMPLES) {
        await cdp.send(
          "Runtime.evaluate",
          {
            expression: `Promise.resolve((() => { window.__timelines.main.pause(); window.__timelines.main.seek(${s.t}, true); return window.__timelines.main.time(); })())`,
            awaitPromise: true,
            returnByValue: true,
          },
          sessionId
        );
        stepCounter++;
        const frameTimeTicks = Number((baseTicks + stepCounter * INTERVAL_MS).toFixed(4));
        const bf = await cdp.send(
          "HeadlessExperimental.beginFrame",
          {
            frameTimeTicks,
            interval: INTERVAL_MS,
            screenshot: { format: "png" },
          },
          sessionId,
          15000
        );
        const decoded = decodeBase64PngToCanonicalRgba(bf.screenshotData);
        const pngPath = path.join(outDir, `${s.label}.png`);
        fs.writeFileSync(pngPath, decoded.pngBuf);

        let vsC0 = null;
        const c0PngPath = path.join(t1ArtifactsDir, `${s.label}.png`);
        if (fs.existsSync(c0PngPath)) {
          vsC0 = computeFfmpegSsimPsnr(pngPath, c0PngPath);
        }

        samples.push({
          label: s.label,
          frameIndex: s.frameIndex,
          t: s.t,
          rendererFrameTimeTicksMs: frameTimeTicks,
          hasDamage: bf.hasDamage ?? null,
          width: decoded.width,
          height: decoded.height,
          rgbaSha256: decoded.rgbaSha256,
          vsC0,
        });
        if (!byFrame.has(s.frameIndex)) byFrame.set(s.frameIndex, []);
        byFrame.get(s.frameIndex).push({ label: s.label, ...decoded });
      }
      report.samples = samples;

      const determinism = [];
      for (const [frameIndex, list] of byFrame.entries()) {
        if (list.length < 2) continue;
        const base = list[0];
        for (let i = 1; i < list.length; i++) {
          determinism.push({
            frameIndex,
            baseLabel: base.label,
            compareLabel: list[i].label,
            sameRgbaSha256: base.rgbaSha256 === list[i].rgbaSha256,
            ...compareCanonicalRgbaBuffers(base.rgba, list[i].rgba, base.width, base.height),
          });
        }
      }
      report.determinism = determinism;
    } else {
      // Capture via Page.captureScreenshot just as fallback diagnostic when beginFrame fails
      const fallbackSamples = [];
      for (const s of SAMPLES.slice(0, 3)) {
        await cdp.send(
          "Runtime.evaluate",
          {
            expression: `Promise.resolve((() => { window.__timelines.main.pause(); window.__timelines.main.seek(${s.t}, true); return window.__timelines.main.time(); })())`,
            awaitPromise: true,
            returnByValue: true,
          },
          sessionId
        );
        const cap = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
        const decoded = decodeBase64PngToCanonicalRgba(cap.data);
        const pngPath = path.join(outDir, `fallback_${s.label}.png`);
        fs.writeFileSync(pngPath, decoded.pngBuf);
        const c0PngPath = path.join(t1ArtifactsDir, `${s.label}.png`);
        fallbackSamples.push({
          label: s.label,
          frameIndex: s.frameIndex,
          width: decoded.width,
          height: decoded.height,
          rgbaSha256: decoded.rgbaSha256,
          vsC0: fs.existsSync(c0PngPath) ? computeFfmpegSsimPsnr(pngPath, c0PngPath) : null,
        });
      }
      report.captureScreenshotFallbackDiagnostic = fallbackSamples;
    }
  } catch (err) {
    report.error = err?.stack || String(err);
  } finally {
    if (cdp && targetId) {
      try {
        await cdp.send("Target.closeTarget", { targetId });
      } catch {
        // ignore
      }
    }
    if (cdp) {
      try {
        await cdp.send("Browser.close", {});
      } catch {
        // ignore
      }
      cdp.close();
    }
    if (proc.exitCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    report.portClosedAfterTeardown = await verifyPortClosed(cdpPort, 5000);
    report.stdoutTail = stdoutLog.slice(-1500);
    report.stderrTail = stderrLog.slice(-1000);
    report.finishedAt = new Date().toISOString();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (e) {
      report.tempDirCleanupWarning = e.message;
    }
    fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2));
  }

  return report;
}

async function main() {
  const httpServer = await startReadOnlyFixtureServer({
    pocRoot,
    spikeFixturesRoot: path.join(__dirname, "fixtures"),
  });
  const navUrl = `${httpServer.baseUrl}/compositions/round2/breaking_news_localized.html`;

  try {
    const c1 = await probeTarget({
      id: "c1_near_version_156_0_8078_80",
      label: "Near-Version Control C1: chrome-headless-shell 156.0.8078.80 (vs Electron 45.4.1 Chromium 156.0.8078.100)",
      bin: C1_BIN,
      navUrl,
      buildArgs: (port, userDataDir) => [
        "--remote-debugging-address=127.0.0.1",
        `--remote-debugging-port=${port}`,
        "--deterministic-mode",
        "--enable-begin-frame-control",
        "--run-all-compositor-stages-before-draw",
        "--disable-new-content-rendering-timeout",
        "--disable-threaded-animation",
        "--disable-threaded-scrolling",
        "--disable-checker-imaging",
        "--disable-image-animation-resync",
        "--enable-surface-synchronization",
        "--disable-gpu",
        "--disable-gpu-compositing",
        "--headless",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
    });

    const e1 = await probeTarget({
      id: "e1_electron_45_4_1_headless_new",
      label: "Electron 45.4.1 (Chromium 156.0.8078.100) Config E1 (--headless=new)",
      bin: ELECTRON_BIN,
      navUrl,
      buildArgs: (port, userDataDir) => [
        ELECTRON_APP,
        `--spike-port=${port}`,
        "--spike-headless-new",
        `--user-data-dir=${userDataDir}`,
      ],
    });

    const e2 = await probeTarget({
      id: "e2_electron_45_4_1_standard",
      label: "Electron 45.4.1 (Chromium 156.0.8078.100) Config E2 (standard show:false)",
      bin: ELECTRON_BIN,
      navUrl,
      buildArgs: (port, userDataDir) => [
        ELECTRON_APP,
        `--spike-port=${port}`,
        `--user-data-dir=${userDataDir}`,
      ],
    });

    const summary = {
      comparisonNotice:
        "C1 uses chrome-headless-shell 156.0.8078.80 because 156.0.8078.100 is unavailable in Chrome for Testing; all C1 vs Electron comparisons are strictly labeled Near-Version Comparison.",
      targets: [c1, e1, e2].map((r) => ({
        id: r.id,
        label: r.label,
        strictlyLoopback: r.osInspection?.strictlyLoopback,
        targetCreateWithBeginFrameControl: r.targetCreateWithBeginFrameControl,
        headlessExperimentalEnableDiagnostic: r.headlessExperimentalEnableDiagnostic,
        beginFrameDirectProbe: r.beginFrameDirectProbe,
        timeTicksMode: r.timeTicksMode ?? null,
        samplesCount: r.samples?.length ?? 0,
        determinismSummary: r.determinism?.map((d) => ({
          frameIndex: d.frameIndex,
          compareLabel: d.compareLabel,
          byteExact: d.byteExact,
          psnrRgb: d.psnrRgb,
        })),
        captureScreenshotFallbackCount: r.captureScreenshotFallbackDiagnostic?.length ?? 0,
        portClosedAfterTeardown: r.portClosedAfterTeardown,
        error: r.error ?? null,
      })),
    };
    fs.writeFileSync(path.join(artifactsDir, "t2_summary.json"), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await httpServer.close();
  }
}

main().catch((err) => {
  console.error("T2 FAILED:", err);
  process.exit(1);
});
