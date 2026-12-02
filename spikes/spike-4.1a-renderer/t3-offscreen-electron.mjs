import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startReadOnlyFixtureServer } from "./lib/http-fixture-server.mjs";
import {
  compareCanonicalRgbaBuffers,
  computeFfmpegSsimPsnr,
  decodeBase64PngToCanonicalRgba,
  decodePngFileToCanonicalRgba,
} from "./lib/image-metrics.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const pocRoot = path.join(repoRoot, "poc", "hyperframes-spike");
const artifactsDir = path.join(__dirname, "artifacts", "t3");
const t2C1Dir = path.join(__dirname, "artifacts", "t2", "c1_near_version_156_0_8078_80");
const t1C0Dir = path.join(__dirname, "artifacts", "t1");
fs.mkdirSync(artifactsDir, { recursive: true });

const ELECTRON_BIN = path.join(__dirname, "node_modules", "electron", "dist", "electron.exe");
const OSR_APP = path.join(__dirname, "electron-apps", "osr-app.cjs");

const FPS = 30;
const ROUND2_STEPS = [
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

const ROUND1_STEPS = [
  { label: "fwd_F0", frameIndex: 0, t: 0 / FPS },
  { label: "fwd_F30", frameIndex: 30, t: 30 / FPS },
  { label: "fwd_F120", frameIndex: 120, t: 120 / FPS },
  { label: "fwd_F210", frameIndex: 210, t: 210 / FPS },
  { label: "bwd_F0", frameIndex: 0, t: 0 / FPS },
  { label: "bwd_F120", frameIndex: 120, t: 120 / FPS },
];

async function runOsrBenchmark(benchId, navUrl, steps, refDirForComparison) {
  const outDir = path.join(artifactsDir, benchId);
  fs.mkdirSync(outDir, { recursive: true });
  const rawOutFile = path.join(outDir, "osr_raw.json");

  await new Promise((resolve, reject) => {
    const cleanEnv = {
      ...process.env,
      SPIKE_NAV_URL: navUrl,
      SPIKE_OSR_STEPS: JSON.stringify(steps),
      SPIKE_OSR_OUTFILE: rawOutFile,
    };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    const child = spawn(ELECTRON_BIN, [OSR_APP], {
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`OSR timeout for ${benchId}`));
    }, 90000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0 || !fs.existsSync(rawOutFile)) {
        reject(new Error(`OSR ${benchId} exited code=${code}: ${err}\n${out}`));
      } else {
        resolve();
      }
    });
  });

  const raw = JSON.parse(fs.readFileSync(rawOutFile, "utf8"));

  // Analyze T3-A with strict reference matching & Guardrail #3 orphan/unmatched rules
  let frameDropCount = 0;
  let staleOrMultiPaintCount = 0;
  let duplicateAcrossDistinctTimestampCount = 0;
  let unmatchedOrphanCount = 0;
  let matchedExpectedCount = 0;

  const t3aEvaluated = [];
  let prevDistinctFrameIndex = null;
  let prevDecoded = null;
  const t3aByFrame = new Map();

  for (const item of raw.t3aResults) {
    if (!item.selectedPaint) {
      frameDropCount++;
      t3aEvaluated.push({
        label: item.label,
        frameIndex: item.frameIndex,
        t: item.t,
        status: "FRAME_DROP_MISSING_PAINT",
        paintCountInWindow: item.paintCountInWindow,
      });
      continue;
    }

    if (item.earlierInWindowPaintsCount > 0) {
      staleOrMultiPaintCount++;
    }

    const decoded = decodeBase64PngToCanonicalRgba(item.selectedPaint.pngBase64);
    const pngPath = path.join(outDir, `t3a_${item.label}.png`);
    fs.writeFileSync(pngPath, decoded.pngBuf);

    // Check against prior distinct frame (duplicate detection)
    let identicalToPrevDistinct = false;
    if (prevDecoded && prevDistinctFrameIndex !== item.frameIndex) {
      identicalToPrevDistinct = prevDecoded.rgbaSha256 === decoded.rgbaSha256;
      if (identicalToPrevDistinct) duplicateAcrossDistinctTimestampCount++;
    }

    // Match bitmap against expected reference frame (C1 preferred, else C0)
    let refMatch = null;
    let status = "UNMATCHED_NO_REFERENCE_CHECKED";
    if (refDirForComparison) {
      const refCandidate = path.join(refDirForComparison, `${item.label}.png`);
      if (fs.existsSync(refCandidate)) {
        const refDecoded = decodePngFileToCanonicalRgba(refCandidate);
        const rgbaCmp = compareCanonicalRgbaBuffers(decoded.rgba, refDecoded.rgba, decoded.width, decoded.height);
        const ffMetrics = computeFfmpegSsimPsnr(pngPath, refCandidate);
        refMatch = {
          refPath: path.relative(__dirname, refCandidate),
          rgbaCmp,
          ffmpeg: ffMetrics,
        };
        if (ffMetrics.ssim !== null && ffMetrics.ssim >= 0.98 && !identicalToPrevDistinct) {
          status = "MATCHED_EXPECTED_REFERENCE";
          matchedExpectedCount++;
        } else {
          status = "UNMATCHED_ORPHAN_MISMATCH";
          unmatchedOrphanCount++;
        }
      }
    }

    if (!t3aByFrame.has(item.frameIndex)) t3aByFrame.set(item.frameIndex, []);
    t3aByFrame.get(item.frameIndex).push({ label: item.label, ...decoded });

    prevDistinctFrameIndex = item.frameIndex;
    prevDecoded = decoded;

    t3aEvaluated.push({
      label: item.label,
      frameIndex: item.frameIndex,
      t: item.t,
      paintCountInWindow: item.paintCountInWindow,
      earlierInWindowPaintsCount: item.earlierInWindowPaintsCount,
      identicalToPrevDistinctTimestamp: identicalToPrevDistinct,
      width: decoded.width,
      height: decoded.height,
      rgbaSha256: decoded.rgbaSha256,
      status,
      refMatch,
    });
  }

  const t3aDeterminism = [];
  for (const [frameIndex, list] of t3aByFrame.entries()) {
    if (list.length < 2) continue;
    const base = list[0];
    for (let i = 1; i < list.length; i++) {
      t3aDeterminism.push({
        frameIndex,
        baseLabel: base.label,
        compareLabel: list[i].label,
        sameRgbaSha256: base.rgbaSha256 === list[i].rgbaSha256,
        ...compareCanonicalRgbaBuffers(base.rgba, list[i].rgba, base.width, base.height),
      });
    }
  }

  // Analyze T3-B capturePage()
  const t3bEvaluated = [];
  const t3bByFrame = new Map();
  for (const item of raw.t3bResults) {
    const decoded = decodeBase64PngToCanonicalRgba(item.pngBase64);
    const pngPath = path.join(outDir, `t3b_${item.label}.png`);
    fs.writeFileSync(pngPath, decoded.pngBuf);

    let refMatch = null;
    if (refDirForComparison) {
      const refCandidate = path.join(refDirForComparison, `${item.label}.png`);
      if (fs.existsSync(refCandidate)) {
        refMatch = computeFfmpegSsimPsnr(pngPath, refCandidate);
      }
    }
    if (!t3bByFrame.has(item.frameIndex)) t3bByFrame.set(item.frameIndex, []);
    t3bByFrame.get(item.frameIndex).push({ label: item.label, ...decoded });

    t3bEvaluated.push({
      label: item.label,
      frameIndex: item.frameIndex,
      t: item.t,
      width: decoded.width,
      height: decoded.height,
      rgbaSha256: decoded.rgbaSha256,
      vsReference: refMatch,
    });
  }

  const t3bDeterminism = [];
  for (const [frameIndex, list] of t3bByFrame.entries()) {
    if (list.length < 2) continue;
    const base = list[0];
    for (let i = 1; i < list.length; i++) {
      t3bDeterminism.push({
        frameIndex,
        baseLabel: base.label,
        compareLabel: list[i].label,
        sameRgbaSha256: base.rgbaSha256 === list[i].rgbaSha256,
        ...compareCanonicalRgbaBuffers(base.rgba, list[i].rgba, base.width, base.height),
      });
    }
  }

  // Delete giant raw base64 json so artifact directory stays tidy
  fs.unlinkSync(rawOutFile);

  const summary = {
    benchId,
    electronVersion: raw.electronVersion,
    chromeVersion: raw.chromeVersion,
    nodeVersion: raw.nodeVersion,
    preflight: raw.preflight,
    t3a: {
      initialStartupPaintsCount: raw.initialStartupPaintsCount,
      orphanPaintEventsOutsideWindowCount: raw.orphanPaintEvents.length,
      orphanPaintEventsOutsideWindow: raw.orphanPaintEvents,
      frameDropCount,
      staleOrMultiPaintInWindowCount: staleOrMultiPaintCount,
      duplicateAcrossDistinctTimestampCount,
      unmatchedOrphanCount,
      matchedExpectedCount,
      samples: t3aEvaluated,
      determinism: t3aDeterminism,
    },
    t3b: {
      samples: t3bEvaluated,
      determinism: t3bDeterminism,
    },
  };

  fs.writeFileSync(path.join(outDir, "t3_report.json"), JSON.stringify(summary, null, 2));
  return summary;
}

async function main() {
  const httpServer = await startReadOnlyFixtureServer({
    pocRoot,
    spikeFixturesRoot: path.join(__dirname, "fixtures"),
  });

  try {
    const refDir = fs.existsSync(path.join(t2C1Dir, "fwd_F0.png")) ? t2C1Dir : t1C0Dir;
    const r2 = await runOsrBenchmark(
      "round2_breaking_news",
      `${httpServer.baseUrl}/compositions/round2/breaking_news_localized.html`,
      ROUND2_STEPS,
      refDir
    );
    const r1 = await runOsrBenchmark(
      "round1_nexus",
      `${httpServer.baseUrl}/compositions/ai_studio_lifetime_fixed.html`,
      ROUND1_STEPS,
      null
    );

    const overall = {
      referenceUsedForRound2: path.relative(__dirname, refDir),
      round2: {
        preflight: r2.preflight,
        t3aCounts: {
          frameDropCount: r2.t3a.frameDropCount,
          staleOrMultiPaintInWindowCount: r2.t3a.staleOrMultiPaintInWindowCount,
          orphanPaintEventsOutsideWindowCount: r2.t3a.orphanPaintEventsOutsideWindowCount,
          duplicateAcrossDistinctTimestampCount: r2.t3a.duplicateAcrossDistinctTimestampCount,
          unmatchedOrphanCount: r2.t3a.unmatchedOrphanCount,
          matchedExpectedCount: r2.t3a.matchedExpectedCount,
        },
        t3aDeterminism: r2.t3a.determinism,
        t3bDeterminism: r2.t3b.determinism,
        t3bSampleParityVsRef: r2.t3b.samples.map((s) => ({
          label: s.label,
          vsReference: s.vsReference,
        })),
      },
      round1: {
        preflight: r1.preflight,
        t3aCounts: {
          frameDropCount: r1.t3a.frameDropCount,
          staleOrMultiPaintInWindowCount: r1.t3a.staleOrMultiPaintInWindowCount,
          orphanPaintEventsOutsideWindowCount: r1.t3a.orphanPaintEventsOutsideWindowCount,
          duplicateAcrossDistinctTimestampCount: r1.t3a.duplicateAcrossDistinctTimestampCount,
        },
        t3aDeterminism: r1.t3a.determinism,
        t3bDeterminism: r1.t3b.determinism,
      },
    };
    fs.writeFileSync(path.join(artifactsDir, "t3_summary.json"), JSON.stringify(overall, null, 2));
    console.log(JSON.stringify(overall, null, 2));
  } finally {
    await httpServer.close();
  }
}

main().catch((err) => {
  console.error("T3 FAILED:", err);
  process.exit(1);
});
