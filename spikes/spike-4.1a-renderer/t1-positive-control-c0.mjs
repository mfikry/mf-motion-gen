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
  decodeBase64PngToCanonicalRgba,
} from "./lib/image-metrics.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const pocRoot = path.join(repoRoot, "poc", "hyperframes-spike");
const artifactsDir = path.join(__dirname, "artifacts", "t1");
fs.mkdirSync(artifactsDir, { recursive: true });

const C0_BIN =
  "C:\\Users\\User\\.cache\\hyperframes\\chrome\\chrome-headless-shell\\win64-158.0.8127.36\\chrome-headless-shell-win64\\chrome-headless-shell.exe";

const FPS = 30;
const INTERVAL_MS = 1000 / FPS;

function buildSampleSteps() {
  return [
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
}

async function run() {
  const report = {
    track: "T1-PositiveControl-C0",
    binary: C0_BIN,
    binaryExists: fs.existsSync(C0_BIN),
    startedAt: new Date().toISOString(),
  };

  if (!report.binaryExists) {
    throw new Error(`Missing C0 binary at ${C0_BIN}`);
  }

  const httpServer = await startReadOnlyFixtureServer({
    pocRoot,
    spikeFixturesRoot: path.join(__dirname, "fixtures"),
  });
  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spike-t1-c0-"));

  const chromeArgs = [
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${cdpPort}`,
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
  ];

  const proc = spawn(C0_BIN, chromeArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdoutLog = "";
  let stderrLog = "";
  proc.stdout.on("data", (d) => (stdoutLog += d.toString("utf8")));
  proc.stderr.on("data", (d) => (stderrLog += d.toString("utf8")));

  let cdp = null;
  let targetId = null;

  try {
    console.error("[T1] waiting for CDP endpoint on 127.0.0.1:" + cdpPort);
    const versionInfo = await waitForCdpEndpoint(cdpPort, 15000);
    console.error("[T1] CDP ready, inspecting OS port binding & cmdline");
    report.versionInfo = versionInfo;
    report.requestedArgs = chromeArgs;

    // Inspect actual OS TCP binding & command line
    report.osInspection = inspectPortBindingAndCmdline(cdpPort, proc.pid);
    console.error("[T1] OS inspection done; connecting WebSocket");

    cdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
    await cdp.connect();

    // 1. Create target with enableBeginFrameControl: true
    console.error("[T1] Target.createTarget enableBeginFrameControl=true");
    const createRes = await cdp.send("Target.createTarget", {
      url: "about:blank",
      width: 1920,
      height: 1080,
      enableBeginFrameControl: true,
    });
    targetId = createRes.targetId;
    report.targetCreate = { ok: true, targetId };

    // 2. Attach flat child session
    console.error("[T1] Target.attachToTarget flatten=true");
    const attachRes = await cdp.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    const sessionId = attachRes.sessionId;
    report.attachChildSession = { ok: Boolean(sessionId), sessionId };

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: 1920,
        height: 1080,
        deviceScaleFactor: 1,
        mobile: false,
      },
      sessionId
    );
    console.error("[T1] Page/Runtime/DeviceMetrics configured");

    // 3. Diagnostic-only HeadlessExperimental.enable check
    try {
      await cdp.send("HeadlessExperimental.enable", {}, sessionId);
      report.headlessExperimentalEnableDiagnostic = { ok: true };
    } catch (err) {
      report.headlessExperimentalEnableDiagnostic = { ok: false, error: err.message };
    }

    // 4. Navigate to Round 2 raw HTML FIRST while pumping beginFrame warmup ticks
    // (Do NOT pause virtual time before Page.navigate, otherwise script/task scheduling freezes before loadEventFired!)
    console.error("[T1] Navigating to", `${httpServer.baseUrl}/compositions/round2/breaking_news_localized.html`);
    const loadPromise = cdp.waitForEvent("Page.loadEventFired", (_p, sid) => sid === sessionId, 15000);
    const navUrl = `${httpServer.baseUrl}/compositions/round2/breaking_news_localized.html`;
    await cdp.send("Page.navigate", { url: navUrl }, sessionId);

    // Inspect candidate virtualTimeTicksBase from Emulation.setVirtualTimePolicy? Wait:
    // First drive a few warmup ticks without pausing virtual time? No! We can query performance/virtualTimeTicksBase right AFTER load!
    // Wait: let's pump initial warmup beginFrame ticks with base=0 (for page-load under --deterministic-mode),
    // OR read candidate virtualTimeTicksBase right before pausing!
    let loadDone = false;
    loadPromise.then(() => (loadDone = true)).catch(() => (loadDone = true));
    let stepCounter = 0;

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
    await loadPromise;
    console.error("[T1] Page.loadEventFired received after warmup steps:", stepCounter);

    // Wait for fonts & run bounded fail-fast preflight check for window.__timelines.main
    const preflightEval = await cdp.send(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          const deadline = Date.now() + 5000;
          if (document.fonts && document.fonts.ready) {
            await document.fonts.ready;
          }
          while (Date.now() < deadline) {
            const tl = window.__timelines && window.__timelines.main;
            if (tl && typeof tl.seek === "function") {
              return {
                ok: true,
                hasWindowHf: typeof window.__hf !== "undefined",
                duration: typeof tl.duration === "function" ? tl.duration() : null,
                fontCount: document.fonts ? document.fonts.size : null
              };
            }
            await new Promise(r => setTimeout(r, 50));
          }
          return {
            ok: false,
            error: "TIMELINE_PREFLIGHT_TIMEOUT: window.__timelines.main.seek missing",
            hasWindowHf: typeof window.__hf !== "undefined"
          };
        })()`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId
    );

    const preflight = preflightEval?.result?.value;
    report.preflight = preflight;
    if (!preflight?.ok) {
      throw new Error(`Raw HTML Preflight Failed: ${JSON.stringify(preflight)}`);
    }

    // 5. Probe virtualTimeTicksBase candidate AFTER Page.loadEventFired & preflight (policy: "pause")
    let virtualTimeRes = null;
    try {
      virtualTimeRes = await cdp.send(
        "Emulation.setVirtualTimePolicy",
        { policy: "pause" },
        sessionId
      );
      report.virtualTimePolicyAfterLoad = { ok: true, result: virtualTimeRes };
    } catch (err) {
      report.virtualTimePolicyAfterLoad = { ok: false, error: err.message };
    }

    // Test candidate baseTicks = virtualTimeTicksBase vs 0-base empirically on C0!
    const candidateBase = Number(virtualTimeRes?.virtualTimeTicksBase ?? 0);
    let baseTicks = candidateBase;
    let timeTicksMode = "virtualTimeTicksBase";

    try {
      await cdp.send(
        "HeadlessExperimental.beginFrame",
        {
          frameTimeTicks: candidateBase + INTERVAL_MS,
          interval: INTERVAL_MS,
          noDisplayUpdates: true,
        },
        sessionId,
        3000
      );
      stepCounter = 1;
      report.timeTicksProbeWithVirtualBase = {
        ok: true,
        candidateBase,
        testedFrameTimeTicks: candidateBase + INTERVAL_MS,
      };
    } catch (err) {
      report.timeTicksProbeWithVirtualBase = {
        ok: false,
        candidateBase,
        error: err.message,
      };
      baseTicks = 0;
      timeTicksMode = "zeroBaseFallback";
    }

    // One visual commit beginFrame before sample loop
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

    report.clockDomainSummary = {
      timeTicksMode,
      baseTicks,
      intervalMs: INTERVAL_MS,
      warmupSteps: stepCounter,
    };

    // 6. Seek via window.__timelines.main.seek(t) BEFORE each HeadlessExperimental.beginFrame
    const samples = [];
    const decodedByFrame = new Map();

    for (const step of buildSampleSteps()) {
      const seekRes = await cdp.send(
        "Runtime.evaluate",
        {
          expression: `Promise.resolve((() => {
            const tl = window.__timelines.main;
            tl.pause();
            tl.seek(${step.t}, true);
            return { seekTime: tl.time(), paused: tl.paused() };
          })())`,
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId
      );

      stepCounter++;
      const frameTimeTicks = Number((baseTicks + stepCounter * INTERVAL_MS).toFixed(4));
      const bfRes = await cdp.send(
        "HeadlessExperimental.beginFrame",
        {
          frameTimeTicks,
          interval: INTERVAL_MS,
          screenshot: { format: "png" },
        },
        sessionId,
        15000
      );

      const decoded = decodeBase64PngToCanonicalRgba(bfRes.screenshotData);
      const pngPath = path.join(artifactsDir, `${step.label}.png`);
      fs.writeFileSync(pngPath, decoded.pngBuf);

      const entry = {
        label: step.label,
        frameIndex: step.frameIndex,
        compositionSeekSec: step.t,
        reportedTimelineSec: seekRes?.result?.value?.seekTime ?? null,
        rendererFrameTimeTicksMs: frameTimeTicks,
        hasDamage: bfRes.hasDamage ?? null,
        width: decoded.width,
        height: decoded.height,
        pngBytes: decoded.pngBuf.length,
        rgbaSha256: decoded.rgbaSha256,
        pngPath,
      };
      samples.push(entry);

      if (!decodedByFrame.has(step.frameIndex)) {
        decodedByFrame.set(step.frameIndex, []);
      }
      decodedByFrame.get(step.frameIndex).push({ label: step.label, ...decoded });
    }

    report.samples = samples;

    // 7. Determinism comparisons on canonical RGBA
    const determinism = [];
    for (const [frameIndex, entries] of decodedByFrame.entries()) {
      if (entries.length < 2) continue;
      const base = entries[0];
      for (let i = 1; i < entries.length; i++) {
        const cmp = compareCanonicalRgbaBuffers(base.rgba, entries[i].rgba, base.width, base.height);
        determinism.push({
          frameIndex,
          baseLabel: base.label,
          compareLabel: entries[i].label,
          sameRgbaSha256: base.rgbaSha256 === entries[i].rgbaSha256,
          ...cmp,
        });
      }
    }
    report.determinism = determinism;
    report.allSamplesCaptured = samples.length === buildSampleSteps().length;
    report.allDeterminismBitExact = determinism.every((d) => d.byteExact && d.sameRgbaSha256);
    report.passed = Boolean(
      report.osInspection.strictlyLoopback &&
        report.targetCreate.ok &&
        report.preflight.ok &&
        report.allSamplesCaptured &&
        report.allDeterminismBitExact
    );
  } catch (err) {
    report.passed = false;
    report.error = err?.stack || String(err);
    throw err;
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
    await httpServer.close();
    report.finishedAt = new Date().toISOString();
    report.stderrTail = stderrLog.slice(-1000);
    fs.writeFileSync(path.join(artifactsDir, "t1_report.json"), JSON.stringify(report, null, 2));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    } catch (cleanupErr) {
      report.tempDirCleanupWarning = cleanupErr.message;
      fs.writeFileSync(path.join(artifactsDir, "t1_report.json"), JSON.stringify(report, null, 2));
    }
  }

  console.log(JSON.stringify({
    passed: report.passed,
    strictlyLoopback: report.osInspection?.strictlyLoopback,
    tcpBindings: report.osInspection?.tcpBindings,
    timeTicksMode: report.clockDomainSummary?.timeTicksMode,
    timeTicksProbeWithVirtualBase: report.timeTicksProbeWithVirtualBase,
    preflight: report.preflight,
    allDeterminismBitExact: report.allDeterminismBitExact,
    determinism: report.determinism,
    portClosedAfterTeardown: report.portClosedAfterTeardown,
  }, null, 2));
}

run().catch((err) => {
  console.error("T1 FAILED:", err);
  process.exit(1);
});
