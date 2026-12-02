import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  decodePngFileToCanonicalRgba,
  compareCanonicalRgbaBuffers,
  computeFfmpegSsimPsnr,
} from "./lib/image-metrics.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const pocRoot = path.join(repoRoot, "poc", "hyperframes-spike");

const args = JSON.parse(process.argv[2]);
const {
  engineVersion,
  chromePath,
  chromeLabel,
  benchmarkId, // "round1" | "round2"
  runFullStack, // boolean
  outDir,
} = args;

fs.mkdirSync(outDir, { recursive: true });
const engineNodeModules = path.join(__dirname, "engines", `v${engineVersion}`, "node_modules");
const enginePkg = await import(pathToFileURL(path.join(engineNodeModules, "@hyperframes/engine/dist/index.js")).href);
const producerPkg = await import(pathToFileURL(path.join(engineNodeModules, "@hyperframes/producer/dist/index.js")).href);

const BENCHMARKS = {
  round1: {
    entryRel: "compositions/ai_studio_lifetime_fixed.html",
    duration: 8,
    totalFrames: 240,
    fps: 30,
    samples: [0, 30, 120, 186, 210, 233, 239],
    backwardOrder: [239, 120, 0],
    referenceVideo: null,
  },
  round2: {
    entryRel: "compositions/round2/breaking_news_localized.html",
    duration: 10,
    totalFrames: 300,
    fps: 30,
    samples: [0, 30, 60, 90, 150, 240, 270, 285, 299],
    backwardOrder: [299, 150, 0],
    referenceVideo: path.join(pocRoot, "fixtures/round2/reference_breaking_news.mp4"),
  },
};

const spec = BENCHMARKS[benchmarkId];
if (!spec) throw new Error(`Unknown benchmarkId: ${benchmarkId}`);

// Stage read-only copy into spikes/spike-4.1a-renderer/work so poc/hyperframes-spike stays untouched
const stageDir = path.join(outDir, "staged_project");
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
fs.copyFileSync(path.join(pocRoot, "assets", "gsap.min.js"), path.join(stageDir, "assets", "gsap.min.js"));

let rawHtml = fs.readFileSync(path.join(pocRoot, spec.entryRel), "utf8");
// Normalize script src to local ./assets/gsap.min.js
rawHtml = rawHtml.replace(/\.\.\/\.\.\/assets\/gsap\.min\.js/g, "./assets/gsap.min.js");
rawHtml = rawHtml.replace(/\.\.\/assets\/gsap\.min\.js/g, "./assets/gsap.min.js");
fs.writeFileSync(path.join(stageDir, "index.html"), rawHtml);

const result = {
  engineVersion,
  chromePath,
  chromeLabel,
  benchmarkId,
  width: 1920,
  height: 1080,
  fps: spec.fps,
  totalFrames: spec.totalFrames,
  isolated: null,
  fullStack: null,
};

// ------------------------------------------------------------
// 1. ISOLATED ENGINE COMPARISON (producer createFileServer runtime injection + captureFrameToBuffer)
// ------------------------------------------------------------
const isoDir = path.join(outDir, "isolated");
fs.mkdirSync(isoDir, { recursive: true });
const compileStart = Date.now();
const fileServer = await producerPkg.createFileServer({
  projectDir: stageDir,
  fps: { num: spec.fps, den: 1 },
});
const cfg = enginePkg.resolveConfig({
  chromePath,
  format: "png",
  useDrawElement: false,
  enableBrowserPool: false,
});

const session = await enginePkg.createCaptureSession(
  fileServer.url,
  path.join(outDir, "cap_iso"),
  { width: 1920, height: 1080, fps: { num: spec.fps, den: 1 }, format: "png", duration: spec.duration },
  null,
  cfg
);

let peakRssMb = 0;
const sampleRss = () => {
  const mb = process.memoryUsage().rss / (1024 * 1024);
  if (mb > peakRssMb) peakRssMb = mb;
};

try {
  const initT0 = Date.now();
  await enginePkg.initializeSession(session);
  const initMs = Date.now() - initT0;
  sampleRss();

  const forwardFrames = [];
  const forwardDecoded = new Map();
  const capT0 = Date.now();

  for (const fIdx of spec.samples) {
    const t = fIdx / spec.fps;
    const cap = await enginePkg.captureFrameToBuffer(session, fIdx, t);
    sampleRss();
    const pngPath = path.join(isoDir, `fwd_F${fIdx}.png`);
    fs.writeFileSync(pngPath, cap.buffer);
    const decoded = decodePngFileToCanonicalRgba(pngPath);
    forwardDecoded.set(fIdx, { pngPath, ...decoded });
    forwardFrames.push({
      frameIndex: fIdx,
      t,
      captureTimeMs: cap.captureTimeMs,
      width: decoded.width,
      height: decoded.height,
      pngBytes: cap.buffer.length,
      rgbaSha256: decoded.rgbaSha256,
      pngPath,
    });
  }

  const backwardDeterminism = [];
  for (const fIdx of spec.backwardOrder) {
    const t = fIdx / spec.fps;
    const cap = await enginePkg.captureFrameToBuffer(session, fIdx, t);
    sampleRss();
    const pngPath = path.join(isoDir, `bwd_F${fIdx}.png`);
    fs.writeFileSync(pngPath, cap.buffer);
    const decoded = decodePngFileToCanonicalRgba(pngPath);
    const ref = forwardDecoded.get(fIdx);
    const cmp = compareCanonicalRgbaBuffers(ref.rgba, decoded.rgba, ref.width, ref.height);
    const ff = computeFfmpegSsimPsnr(ref.pngPath, pngPath);
    backwardDeterminism.push({
      frameIndex: fIdx,
      sameRgbaSha256: ref.rgbaSha256 === decoded.rgbaSha256,
      ...cmp,
      ffmpeg: ff,
    });
  }

  const perfSummary = enginePkg.getCapturePerfSummary(session);
  result.isolated = {
    captureMode: session.captureMode,
    launchCaptureMode: session.launchCaptureMode,
    compileMs: compileStart ? Date.now() - compileStart : null,
    initMs,
    samplesTotalCaptureMs: Date.now() - capT0,
    peakNodeRssMb: Number(peakRssMb.toFixed(2)),
    perfSummary,
    forwardFrames,
    backwardDeterminism,
  };
} finally {
  await enginePkg.closeCaptureSession(session);
  await fileServer.close();
}

// ------------------------------------------------------------
// 2. FULL-STACK COMPARISON (MP4 H.264 + MOV ProRes 4444)
// ------------------------------------------------------------
if (runFullStack) {
  const fsDir = path.join(outDir, "fullstack");
  fs.mkdirSync(fsDir, { recursive: true });
  const mp4Out = path.join(fsDir, `${benchmarkId}.mp4`);
  const movOut = path.join(fsDir, `${benchmarkId}.mov`);

  const runJob = async (format, outFile, extra = {}) => {
    const t0 = Date.now();
    const prodCfg = enginePkg.resolveConfig({
      chromePath,
      useDrawElement: false,
      enableBrowserPool: false,
      ...extra.producerConfig,
    });
    const job = producerPkg.createRenderJob({
      fps: { num: spec.fps, den: 1 },
      quality: "high",
      format,
      entryFile: "index.html",
      producerConfig: prodCfg,
      ...extra.renderConfig,
    });
    await producerPkg.executeRenderJob(job, stageDir, outFile);
    const wallMs = Date.now() - t0;

    const probeRes = spawnSync(
      "ffprobe",
      ["-v", "error", "-show_streams", "-show_format", "-of", "json", outFile],
      { encoding: "utf8" }
    );
    const ffprobeJson = probeRes.status === 0 ? JSON.parse(probeRes.stdout) : { error: probeRes.stderr };
    const vStream = (ffprobeJson.streams || []).find((s) => s.codec_type === "video") || {};

    return {
      format,
      outFile,
      wallMs,
      fileBytes: fs.statSync(outFile).size,
      outcome: job.outcome,
      warnings: job.warnings,
      perfSummary: job.perfSummary ?? null,
      ffprobe: {
        codec_name: vStream.codec_name,
        profile: vStream.profile,
        pix_fmt: vStream.pix_fmt,
        width: vStream.width,
        height: vStream.height,
        nb_frames: vStream.nb_frames,
        r_frame_rate: vStream.r_frame_rate,
        duration: ffprobeJson.format?.duration,
      },
    };
  };

  const mp4Info = await runJob("mp4", mp4Out);
  const movInfo = await runJob("mov", movOut, { renderConfig: { proresProfile: "4444" } });

  // Compute sample parity metrics matching Phase 3 isolated methodology:
  // [A] Isolated PNG vs ProRes 4444 MOV
  // [B] ProRes 4444 MOV vs H.264 MP4
  // [C] Isolated PNG vs H.264 MP4
  // [Ref] Round 2 only: MP4 vs reference_breaking_news.mp4 (scaled to 1024x576)
  const paritySamples = [];
  for (const fIdx of spec.samples) {
    const isoPng = path.join(isoDir, `fwd_F${fIdx}.png`);
    const movPng = path.join(fsDir, `mov_F${fIdx}.png`);
    const mp4Png = path.join(fsDir, `mp4_F${fIdx}.png`);

    spawnSync("ffmpeg", ["-y", "-v", "error", "-i", movOut, "-vf", `select=eq(n\\,${fIdx})`, "-vsync", "0", "-pix_fmt", "rgb24", "-vframes", "1", movPng]);
    spawnSync("ffmpeg", ["-y", "-v", "error", "-i", mp4Out, "-vf", `select=eq(n\\,${fIdx})`, "-vsync", "0", "-pix_fmt", "rgb24", "-vframes", "1", mp4Png]);

    const aRendererVsMov = computeFfmpegSsimPsnr(isoPng, movPng);
    const bMovVsMp4 = computeFfmpegSsimPsnr(movPng, mp4Png);
    const cIsoVsMp4 = computeFfmpegSsimPsnr(isoPng, mp4Png);

    let refMetrics = null;
    if (spec.referenceVideo && fs.existsSync(spec.referenceVideo)) {
      const refPng = path.join(fsDir, `ref_F${fIdx}.png`);
      spawnSync("ffmpeg", [
        "-y", "-v", "error",
        "-ss", (fIdx / spec.fps).toFixed(4),
        "-i", spec.referenceVideo,
        "-vframes", "1",
        refPng,
      ]);
      // Downscale 1080p MP4 frame explicitly to 1024x576 to compare against native 576p reference
      refMetrics = computeFfmpegSsimPsnr(mp4Png, refPng, 1024, 576);
    }

    paritySamples.push({
      frameIndex: fIdx,
      rendererVsMov: aRendererVsMov,
      movVsMp4: bMovVsMp4,
      isoVsMp4: cIsoVsMp4,
      vsReference576p: refMetrics,
    });
  }

  const avg = (arr) => {
    const valid = arr.filter((x) => typeof x === "number" && Number.isFinite(x));
    return valid.length ? Number((valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(4)) : null;
  };

  result.fullStack = {
    mp4: mp4Info,
    mov: movInfo,
    parityAverages: {
      rendererVsMovSsim: avg(paritySamples.map((s) => s.rendererVsMov.ssim)),
      rendererVsMovPsnr: avg(paritySamples.map((s) => s.rendererVsMov.psnr)),
      movVsMp4Ssim: avg(paritySamples.map((s) => s.movVsMp4.ssim)),
      movVsMp4Psnr: avg(paritySamples.map((s) => s.movVsMp4.psnr)),
      isoVsMp4Ssim: avg(paritySamples.map((s) => s.isoVsMp4.ssim)),
      isoVsMp4Psnr: avg(paritySamples.map((s) => s.isoVsMp4.psnr)),
      vsRef576pSsim: avg(paritySamples.map((s) => s.vsReference576p?.ssim)),
      vsRef576pPsnr: avg(paritySamples.map((s) => s.vsReference576p?.psnr)),
    },
    paritySamples,
  };
}

fs.writeFileSync(path.join(outDir, "worker_report.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify({
  engineVersion,
  chromeLabel,
  benchmarkId,
  captureMode: result.isolated?.captureMode,
  initMs: result.isolated?.initMs,
  samplesTotalCaptureMs: result.isolated?.samplesTotalCaptureMs,
  peakNodeRssMb: result.isolated?.peakNodeRssMb,
  fullStackAverages: result.fullStack?.parityAverages ?? null,
  movPixFmt: result.fullStack?.mov?.ffprobe?.pix_fmt ?? null,
}));
