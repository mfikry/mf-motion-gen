import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  decodePngFileToCanonicalRgba,
  compareCanonicalRgbaBuffers,
  computeFfmpegSsimPsnr,
} from "./lib/image-metrics.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const node22 = path.join(repoRoot, "poc", "hyperframes-spike", "tools", "node22", "node.exe");
const workerScript = path.join(__dirname, "t4-engine-worker.mjs");
const artifactsDir = path.join(__dirname, "artifacts", "t4");
fs.mkdirSync(artifactsDir, { recursive: true });

const C0_BIN =
  "C:\\Users\\User\\.cache\\hyperframes\\chrome\\chrome-headless-shell\\win64-158.0.8127.36\\chrome-headless-shell-win64\\chrome-headless-shell.exe";
const C1_BIN = path.join(
  __dirname,
  "browsers",
  "156.0.8078.80",
  "chrome-headless-shell-win64",
  "chrome-headless-shell.exe"
);

function runWorker(opts) {
  const res = spawnSync(node22, [workerScript, JSON.stringify(opts)], {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`Worker failed (${opts.outDir}): exit=${res.status}\n${res.stderr}\n${res.stdout}`);
  }
  return JSON.parse(fs.readFileSync(path.join(opts.outDir, "worker_report.json"), "utf8"));
}

function compareTwoRunsFrames(label, runA, runB) {
  const frames = [];
  for (const fA of runA.isolated.forwardFrames) {
    const fB = runB.isolated.forwardFrames.find((x) => x.frameIndex === fA.frameIndex);
    const decA = decodePngFileToCanonicalRgba(fA.pngPath);
    const decB = decodePngFileToCanonicalRgba(fB.pngPath);
    const rgbaCmp = compareCanonicalRgbaBuffers(decA.rgba, decB.rgba, decA.width, decA.height);
    const ff = computeFfmpegSsimPsnr(fA.pngPath, fB.pngPath);
    frames.push({
      frameIndex: fA.frameIndex,
      sameRgbaSha256: decA.rgbaSha256 === decB.rgbaSha256,
      ...rgbaCmp,
      ffmpeg: ff,
    });
  }
  const ssims = frames.map((x) => x.ffmpeg.ssim).filter((x) => typeof x === "number");
  const avgSsim = ssims.length ? Number((ssims.reduce((a, b) => a + b, 0) / ssims.length).toFixed(6)) : null;
  return {
    comparisonLabel: label,
    benchmarkId: runA.benchmarkId,
    allBitExact: frames.every((f) => f.byteExact),
    minSsim: ssims.length ? Math.min(...ssims) : null,
    avgSsim,
    frames,
  };
}

const summary = {
  guardrailNote:
    "Engine-version comparison fixes browser binary (C0 158.0.8127.36); browser-version comparison fixes engine version (0.9.84 or 0.9.93) and compares C0 (158.0.8127.36) vs C1 (156.0.8078.80, Near-Version Control).",
  axisA_engineVersionComparison_fixedC0: {},
  axisB_browserVersionComparison_fixedEngine: {},
};

for (const benchmarkId of ["round1", "round2"]) {
  // Axis A: Fixed browser C0 (158.0.8127.36), engine 0.9.84 vs 0.9.93 (Isolated + Full-Stack)
  const run84C0 = runWorker({
    engineVersion: "0.9.84",
    chromePath: C0_BIN,
    chromeLabel: "C0_158.0.8127.36",
    benchmarkId,
    runFullStack: true,
    outDir: path.join(artifactsDir, `${benchmarkId}_eng0.9.84_C0`),
  });
  const run93C0 = runWorker({
    engineVersion: "0.9.93",
    chromePath: C0_BIN,
    chromeLabel: "C0_158.0.8127.36",
    benchmarkId,
    runFullStack: true,
    outDir: path.join(artifactsDir, `${benchmarkId}_eng0.9.93_C0`),
  });

  // Axis B: Fixed engine (0.9.84 and 0.9.93), browser C0 (158.0.8127.36) vs C1 (156.0.8078.80)
  const run84C1 = runWorker({
    engineVersion: "0.9.84",
    chromePath: C1_BIN,
    chromeLabel: "C1_156.0.8078.80_NearVersion",
    benchmarkId,
    runFullStack: false,
    outDir: path.join(artifactsDir, `${benchmarkId}_eng0.9.84_C1`),
  });
  const run93C1 = runWorker({
    engineVersion: "0.9.93",
    chromePath: C1_BIN,
    chromeLabel: "C1_156.0.8078.80_NearVersion",
    benchmarkId,
    runFullStack: false,
    outDir: path.join(artifactsDir, `${benchmarkId}_eng0.9.93_C1`),
  });

  summary.axisA_engineVersionComparison_fixedC0[benchmarkId] = {
    isolatedCrossEngineDelta: compareTwoRunsFrames(
      `0.9.84 vs 0.9.93 on fixed C0 (158.0.8127.36) [${benchmarkId}]`,
      run84C0,
      run93C0
    ),
    v0_9_84: {
      captureMode: run84C0.isolated.captureMode,
      initMs: run84C0.isolated.initMs,
      samplesCaptureMs: run84C0.isolated.samplesTotalCaptureMs,
      peakNodeRssMb: run84C0.isolated.peakNodeRssMb,
      backwardDeterminism: run84C0.isolated.backwardDeterminism,
      fullStack: {
        mp4: {
          wallMs: run84C0.fullStack.mp4.wallMs,
          fileBytes: run84C0.fullStack.mp4.fileBytes,
          ffprobe: run84C0.fullStack.mp4.ffprobe,
        },
        mov: {
          wallMs: run84C0.fullStack.mov.wallMs,
          fileBytes: run84C0.fullStack.mov.fileBytes,
          ffprobe: run84C0.fullStack.mov.ffprobe,
        },
        parityAverages: run84C0.fullStack.parityAverages,
      },
    },
    v0_9_93: {
      captureMode: run93C0.isolated.captureMode,
      initMs: run93C0.isolated.initMs,
      samplesCaptureMs: run93C0.isolated.samplesTotalCaptureMs,
      peakNodeRssMb: run93C0.isolated.peakNodeRssMb,
      backwardDeterminism: run93C0.isolated.backwardDeterminism,
      fullStack: {
        mp4: {
          wallMs: run93C0.fullStack.mp4.wallMs,
          fileBytes: run93C0.fullStack.mp4.fileBytes,
          ffprobe: run93C0.fullStack.mp4.ffprobe,
        },
        mov: {
          wallMs: run93C0.fullStack.mov.wallMs,
          fileBytes: run93C0.fullStack.mov.fileBytes,
          ffprobe: run93C0.fullStack.mov.ffprobe,
        },
        parityAverages: run93C0.fullStack.parityAverages,
      },
    },
  };

  summary.axisB_browserVersionComparison_fixedEngine[benchmarkId] = {
    fixedEngine_0_9_84_C0_vs_C1: compareTwoRunsFrames(
      `Fixed engine 0.9.84: C0 (158.0.8127.36) vs C1 (156.0.8078.80 Near-Version) [${benchmarkId}]`,
      run84C0,
      run84C1
    ),
    fixedEngine_0_9_93_C0_vs_C1: compareTwoRunsFrames(
      `Fixed engine 0.9.93: C0 (158.0.8127.36) vs C1 (156.0.8078.80 Near-Version) [${benchmarkId}]`,
      run93C0,
      run93C1
    ),
  };
}

fs.writeFileSync(path.join(artifactsDir, "t4_summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
