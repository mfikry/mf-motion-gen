import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PNG } from "pngjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const pocRoot = path.join(repoRoot, "poc", "hyperframes-spike");
const artifactsDir = path.join(__dirname, "artifacts");
const C0_BIN =
  "C:\\Users\\User\\.cache\\hyperframes\\chrome\\chrome-headless-shell\\win64-158.0.8127.36\\chrome-headless-shell-win64\\chrome-headless-shell.exe";

const FPS = 30;

function readPngIhdrMetadata(pngBuf) {
  // PNG signature (8) + IHDR length (4) + "IHDR" (4) = offset 16
  return {
    width: pngBuf.readUInt32BE(16),
    height: pngBuf.readUInt32BE(20),
    bitDepth: pngBuf[24],
    colorType: pngBuf[25],
  };
}

function ffprobeJson(filePath) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", filePath],
    { encoding: "utf8" }
  );
  if (res.status !== 0) throw new Error(`ffprobe failed on ${filePath}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

// =========================================================================
// TRACK 4.1B-T1 — Producer MOV ProRes 4444 & Pixel-Level Alpha Precision
// =========================================================================
async function runT1AlphaForEngine(engineVer) {
  const outDir = path.join(artifactsDir, "t1", `v${engineVer}`);
  const stageDir = path.join(outDir, "stage");
  fs.mkdirSync(stageDir, { recursive: true });

  const engineRoot = path.join(__dirname, "engines", `v${engineVer}`, "node_modules");
  const enginePkg = await import(pathToFileURL(path.join(engineRoot, "@hyperframes/engine/dist/index.js")).href);
  const producerPkg = await import(pathToFileURL(path.join(engineRoot, "@hyperframes/producer/dist/index.js")).href);

  // Stage read-only copy of Phase 3 transparent_alpha_test.html
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(path.join(pocRoot, "assets", "gsap.min.js"), path.join(stageDir, "assets", "gsap.min.js"));
  let html = fs.readFileSync(path.join(pocRoot, "compositions", "transparent_alpha_test.html"), "utf8");
  html = html.replace(/\.\.\/assets\/gsap\.min\.js/g, "./assets/gsap.min.js");
  fs.writeFileSync(path.join(stageDir, "index.html"), html);

  // 1. Capture Reference RGBA PNG directly via @hyperframes/engine at F30 (1.0s), F60 (2.0s), F75 (2.5s)
  const sampleFrames = [30, 60, 75];
  const refServer = await producerPkg.createFileServer({ projectDir: stageDir, fps: { num: FPS, den: 1 } });
  const cfgRef = enginePkg.resolveConfig({ chromePath: C0_BIN, format: "png", useDrawElement: false, enableBrowserPool: false });
  const refSession = await enginePkg.createCaptureSession(
    refServer.url,
    path.join(outDir, "ref_cap"),
    { width: 1920, height: 1080, fps: { num: FPS, den: 1 }, format: "png", duration: 4 },
    null,
    cfgRef
  );

  const refMeta = {};
  const refAlphaPlanes = {};
  try {
    await enginePkg.initializeSession(refSession);
    for (const fIdx of sampleFrames) {
      const cap = await enginePkg.captureFrameToBuffer(refSession, fIdx, fIdx / FPS);
      const pngPath = path.join(outDir, `ref_F${fIdx}.png`);
      fs.writeFileSync(pngPath, cap.buffer);
      refMeta[fIdx] = readPngIhdrMetadata(cap.buffer);
      const decoded = PNG.sync.read(cap.buffer);
      refAlphaPlanes[fIdx] = {
        pngPath,
        width: decoded.width,
        height: decoded.height,
        data: decoded.data, // RGBA uint8
      };
    }
  } finally {
    await enginePkg.closeCaptureSession(refSession);
    await refServer.close();
  }

  // 2. Execute full Producer MOV ProRes 4444 render
  const movPath = path.join(outDir, "alpha_test.mov");
  const prodCfg = enginePkg.resolveConfig({ chromePath: C0_BIN, useDrawElement: false, enableBrowserPool: false });
  const job = producerPkg.createRenderJob({
    fps: { num: FPS, den: 1 },
    quality: "high",
    format: "mov",
    proresProfile: "4444",
    entryFile: "index.html",
    producerConfig: prodCfg,
  });

  const t0 = Date.now();
  await producerPkg.executeRenderJob(job, stageDir, movPath);
  const wallMs = Date.now() - t0;

  const probe = ffprobeJson(movPath);
  const vStream = (probe.streams || []).find((s) => s.codec_type === "video") || {};
  const nativeScaleMax = vStream.pix_fmt === "yuva444p12le" ? 4095 : vStream.pix_fmt === "yuva444p10le" ? 1023 : 65535;

  // 3. Compare MOV Alpha Plane at full 16-bit (rgba64le) + native raw yuva444p12le/10le against Reference PNG Alpha
  const frameEvaluations = [];
  for (const fIdx of sampleFrames) {
    const ref = refAlphaPlanes[fIdx];
    const totalPixels = ref.width * ref.height;

    // Decode MOV frame WITHOUT 8-bit down-conversion using -pix_fmt rgba64le
    const dec64 = spawnSync(
      "ffmpeg",
      [
        "-v", "error",
        "-i", movPath,
        "-vf", `select=eq(n\\,${fIdx})`,
        "-vsync", "0",
        "-pix_fmt", "rgba64le",
        "-f", "rawvideo",
        "-vframes", "1",
        "-",
      ],
      { maxBuffer: 64 * 1024 * 1024 }
    );
    if (dec64.status !== 0 || dec64.stdout.length !== totalPixels * 8) {
      throw new Error(`rgba64le decode failed F${fIdx}: status=${dec64.status}, len=${dec64.stdout?.length}`);
    }

    // Also decode MOV native planar format (-pix_fmt yuva444p12le or 10le) directly to inspect native uint16 alpha values
    const nativeFmt = vStream.pix_fmt === "yuva444p10le" ? "yuva444p10le" : "yuva444p12le";
    const decNative = spawnSync(
      "ffmpeg",
      [
        "-v", "error",
        "-i", movPath,
        "-vf", `select=eq(n\\,${fIdx})`,
        "-vsync", "0",
        "-pix_fmt", nativeFmt,
        "-f", "rawvideo",
        "-vframes", "1",
        "-",
      ],
      { maxBuffer: 64 * 1024 * 1024 }
    );
    const nativeAlphaOffset = totalPixels * 2 * 3; // Y(2B) + U(2B) + V(2B) planes precede A(2B)
    const hasNativeAlpha = decNative.status === 0 && decNative.stdout.length === totalPixels * 8;

    let sumErr = 0;
    let sumSqErr = 0;
    let maxErr = 0;
    let withinHalf8Bit = 0;
    let sumNativeErr = 0;
    let maxNativeErr = 0;
    let aZero = 0;
    let aSemi = 0;
    let aOpaque = 0;

    for (let p = 0; p < totalPixels; p++) {
      const refA8 = ref.data[p * 4 + 3];
      const refNorm = refA8 / 255.0;

      const movA16 = dec64.stdout.readUInt16LE(p * 8 + 6);
      const movNorm = movA16 / 65535.0;

      const err = Math.abs(movNorm - refNorm);
      sumErr += err;
      sumSqErr += err * err;
      if (err > maxErr) maxErr = err;
      if (err <= 0.5 / 255.0) withinHalf8Bit++;

      if (hasNativeAlpha) {
        const rawNativeVal = decNative.stdout.readUInt16LE(nativeAlphaOffset + p * 2);
        const nativeNorm = rawNativeVal / nativeScaleMax;
        const nErr = Math.abs(nativeNorm - refNorm);
        sumNativeErr += nErr;
        if (nErr > maxNativeErr) maxNativeErr = nErr;
        if (rawNativeVal === 0) aZero++;
        else if (rawNativeVal >= nativeScaleMax) aOpaque++;
        else aSemi++;
      }
    }

    const mse = sumSqErr / totalPixels;
    const alphaPsnrDb = mse === 0 ? "Inf" : Number((10 * Math.log10(1.0 / mse)).toFixed(4));

    // Also compute FFmpeg SSIM between extracted 16-bit alpha planes via gray16le
    const refA16Path = path.join(outDir, `ref_a16_F${fIdx}.png`);
    const movA16Path = path.join(outDir, `mov_a16_F${fIdx}.png`);
    spawnSync("ffmpeg", ["-y", "-v", "error", "-i", ref.pngPath, "-vf", "alphaextract,format=gray16le", refA16Path]);
    spawnSync("ffmpeg", ["-y", "-v", "error", "-i", movPath, "-vf", `select=eq(n\\,${fIdx}),alphaextract,format=gray16le`, "-vframes", "1", movA16Path]);
    const ssimRes = spawnSync("ffmpeg", ["-i", refA16Path, "-i", movA16Path, "-filter_complex", "ssim", "-f", "null", "-"], { encoding: "utf8" });
    const sMatch = ((ssimRes.stderr || "") + (ssimRes.stdout || "")).match(/All:([0-9.]+)/);

    frameEvaluations.push({
      frameIndex: fIdx,
      referencePngIhdr: refMeta[fIdx],
      rgba64leVsRefNorm: {
        maxNormError: Number(maxErr.toFixed(6)),
        meanNormError: Number((sumErr / totalPixels).toFixed(6)),
        rmseNorm: Number(Math.sqrt(mse).toFixed(6)),
        eq8BitLsbMax: Number((maxErr * 255).toFixed(4)),
        eq8BitLsbMean: Number(((sumErr / totalPixels) * 255).toFixed(4)),
        eq12BitLsbMax: Number((maxErr * 4095).toFixed(4)),
        withinHalf8BitQuantPct: Number(((withinHalf8Bit / totalPixels) * 100).toFixed(4)),
        alphaPsnrDb,
        alphaSsim: sMatch ? Number(sMatch[1]) : null,
      },
      nativePlanarCheck: hasNativeAlpha
        ? {
            nativeFmt,
            nativeScaleMax,
            maxNormError: Number(maxNativeErr.toFixed(6)),
            meanNormError: Number((sumNativeErr / totalPixels).toFixed(6)),
            alphaDistribution: {
              zeroPct: Number(((aZero / totalPixels) * 100).toFixed(2)),
              semiPct: Number(((aSemi / totalPixels) * 100).toFixed(2)),
              opaquePct: Number(((aOpaque / totalPixels) * 100).toFixed(2)),
            },
          }
        : null,
    });
  }

  return {
    engineVersion: engineVer,
    wallMs,
    outcome: job.outcome,
    referenceBitDepth: refMeta[30]?.bitDepth,
    bitDepthLimitationNote:
      refMeta[30]?.bitDepth === 8
        ? "Reference PNG dari Chromium hanya 8-bit/channel (0..255). Pengukuran membuktikan kesesuaian MOV 12-bit/10-bit terhadap reference 8-bit, bukan fidelitas asli melampaui 8-bit."
        : null,
    movFfprobe: {
      codec_name: vStream.codec_name,
      profile: vStream.profile,
      pix_fmt: vStream.pix_fmt,
      bits_per_raw_sample: vStream.bits_per_raw_sample ?? null,
      nb_frames: vStream.nb_frames,
      duration: probe.format?.duration,
    },
    frameEvaluations,
  };
}

// =========================================================================
// TRACK 4.1B-T2 — Audio Mixing & Empirical A/V Onset Synchronization
// =========================================================================
function writeImpulseWav(outPath, durationSec = 7, sampleRate = 48000, markerTimesSec = [1, 3, 5]) {
  const numSamples = Math.round(durationSec * sampleRate);
  const pcm = new Int16Array(numSamples);
  const pulseSamples = Math.round(0.005 * sampleRate); // 5 ms burst
  for (const tSec of markerTimesSec) {
    const startIdx = Math.round(tSec * sampleRate);
    for (let i = 0; i < pulseSamples && startIdx + i < numSamples; i++) {
      // Sharp onset at i=0 (1.0 amplitude cosine-tapered 1kHz impulse, first sample jumps cleanly >= 0.8)
      const val = Math.cos((2 * Math.PI * 1000 * i) / sampleRate) * 0.9;
      pcm[startIdx + i] = Math.round(val * 32767);
    }
  }

  const dataByteLen = numSamples * 2;
  const buf = Buffer.alloc(44 + dataByteLen);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataByteLen, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36);
  buf.writeUInt32LE(dataByteLen, 40);
  Buffer.from(pcm.buffer).copy(buf, 44);
  fs.writeFileSync(outPath, buf);
}

function analyzeAudioAndVideoSync(videoPath, markerTimesSec = [1, 3, 5]) {
  const probe = ffprobeJson(videoPath);
  const vStream = (probe.streams || []).find((s) => s.codec_type === "video") || {};
  const aStream = (probe.streams || []).find((s) => s.codec_type === "audio") || null;

  if (!aStream) {
    return { hasAudioStream: false, error: "MISSING_AUDIO_STREAM", ffprobe: probe };
  }

  // Decode audio to float32 PCM @ 48000 Hz mono
  const sampleRate = 48000;
  const pcmRes = spawnSync(
    "ffmpeg",
    ["-v", "error", "-i", videoPath, "-vn", "-f", "f32le", "-ac", "1", "-ar", String(sampleRate), "-"],
    { maxBuffer: 32 * 1024 * 1024 }
  );
  if (pcmRes.status !== 0) {
    throw new Error(`Audio PCM decode failed: ${pcmRes.stderr?.toString()}`);
  }
  const fBuf = pcmRes.stdout;
  const sampleCount = Math.floor(fBuf.length / 4);
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = fBuf.readFloatLE(i * 4);
  }

  const markers = [];
  for (const expectedSec of markerTimesSec) {
    // 1. Audio onset detection in [expectedSec - 0.25s, expectedSec + 0.25s]
    const winStart = Math.max(0, Math.round((expectedSec - 0.25) * sampleRate));
    const winEnd = Math.min(sampleCount - 1, Math.round((expectedSec + 0.25) * sampleRate));
    let onsetIdx = -1;
    let peakIdx = winStart;
    let peakVal = 0;
    for (let i = winStart; i <= winEnd; i++) {
      const mag = Math.abs(samples[i]);
      if (mag > peakVal) {
        peakVal = mag;
        peakIdx = i;
      }
      if (onsetIdx === -1 && mag >= 0.25) {
        onsetIdx = i;
      }
    }
    const audioOnsetSec = onsetIdx !== -1 ? onsetIdx / sampleRate : null;
    const audioPeakSec = peakIdx / sampleRate;

    // 2. Visual flash marker detection in [F_expected - 3 .. F_expected + 3]
    const expectedFrame = Math.round(expectedSec * FPS);
    let flashFrame = null;
    let maxCenterMeanLuma = -1;
    const candidateLumas = [];
    for (let f = Math.max(0, expectedFrame - 3); f <= expectedFrame + 3; f++) {
      const fDec = spawnSync(
        "ffmpeg",
        ["-v", "error", "-i", videoPath, "-vf", `select=eq(n\\,${f}),crop=100:100:910:490`, "-vsync", "0", "-pix_fmt", "rgb24", "-f", "rawvideo", "-vframes", "1", "-"],
        { maxBuffer: 1024 * 1024 }
      );
      let sumLuma = 0;
      const bytes = fDec.stdout;
      const px = bytes.length / 3;
      for (let k = 0; k < bytes.length; k += 3) {
        sumLuma += (bytes[k] + bytes[k + 1] + bytes[k + 2]) / 3;
      }
      const meanLuma = px > 0 ? sumLuma / px : 0;
      candidateLumas.push({ f, meanLuma: Number(meanLuma.toFixed(2)) });
      if (meanLuma > maxCenterMeanLuma) {
        maxCenterMeanLuma = meanLuma;
        flashFrame = f;
      }
    }

    const videoFlashSec = flashFrame !== null ? flashFrame / FPS : null;
    const avOffsetMs =
      audioOnsetSec !== null && videoFlashSec !== null
        ? Number((Math.abs(audioOnsetSec - videoFlashSec) * 1000).toFixed(3))
        : null;

    markers.push({
      expectedSec,
      expectedFrame,
      audioOnsetSec: audioOnsetSec !== null ? Number(audioOnsetSec.toFixed(6)) : null,
      audioPeakSec: Number(audioPeakSec.toFixed(6)),
      audioPeakAmplitude: Number(peakVal.toFixed(4)),
      videoFlashFrame: flashFrame,
      videoFlashSec: videoFlashSec !== null ? Number(videoFlashSec.toFixed(6)) : null,
      maxCenterMeanLuma: Number(maxCenterMeanLuma.toFixed(2)),
      avOffsetMs,
      withinThreshold16_67ms: avOffsetMs !== null && avOffsetMs <= 16.67,
      candidateLumas,
    });
  }

  const durV = Number(vStream.duration || probe.format?.duration || 0);
  const durA = Number(aStream.duration || probe.format?.duration || 0);
  const durDeltaMs = Number((Math.abs(durV - durA) * 1000).toFixed(3));

  return {
    hasAudioStream: true,
    videoStream: { codec_name: vStream.codec_name, duration: vStream.duration, nb_frames: vStream.nb_frames },
    audioStream: { codec_name: aStream.codec_name, sample_rate: aStream.sample_rate, channels: aStream.channels, duration: aStream.duration },
    durDeltaMs,
    withinDurThreshold33_33ms: durDeltaMs <= 33.33,
    allMarkersWithin16_67ms: markers.every((m) => m.withinThreshold16_67ms),
    markers,
  };
}

async function runT2AudioForEngine(engineVer) {
  const outDir = path.join(artifactsDir, "t2", `v${engineVer}`);
  const stageDir = path.join(outDir, "stage");
  fs.mkdirSync(stageDir, { recursive: true });

  const engineRoot = path.join(__dirname, "engines", `v${engineVer}`, "node_modules");
  const enginePkg = await import(pathToFileURL(path.join(engineRoot, "@hyperframes/engine/dist/index.js")).href);
  const producerPkg = await import(pathToFileURL(path.join(engineRoot, "@hyperframes/producer/dist/index.js")).href);

  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(path.join(pocRoot, "assets", "gsap.min.js"), path.join(stageDir, "assets", "gsap.min.js"));
  writeImpulseWav(path.join(stageDir, "impulse_7s.wav"), 7, 48000, [1, 3, 5]);

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <script src="./assets/gsap.min.js"></script>
  <style>
    html, body { margin: 0; padding: 0; width: 1920px; height: 1080px; background: #000; overflow: hidden; }
    #root { position: relative; width: 1920px; height: 1080px; background: #000; }
    #flash { position: absolute; left: 760px; top: 340px; width: 400px; height: 400px; background: #ffffff; opacity: 0; }
  </style>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="7" data-width="1920" data-height="1080" data-fps="30">
    <div id="flash"></div>
    <audio id="click-track" src="./impulse_7s.wav" data-start="0" data-duration="7"></audio>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });
    // Flash active exclusively on F30 (1.0000s), F90 (3.0000s), F150 (5.0000s) with 2s tail to 7.0s
    const eps = 0.001;
    for (const sec of [1.0, 3.0, 5.0]) {
      tl.set("#flash", { opacity: 1 }, sec - eps);
      tl.set("#flash", { opacity: 0 }, sec + (1 / 30) - eps);
    }
    tl.to({}, { duration: 7.0 }, 0);
    window.__timelines["main"] = tl;
  </script>
</body>
</html>`;
  fs.writeFileSync(path.join(stageDir, "index.html"), html);

  const outputs = {};
  for (const fmt of ["mp4", "mov"]) {
    const outFile = path.join(outDir, `audio_sync.${fmt}`);
    const prodCfg = enginePkg.resolveConfig({ chromePath: C0_BIN, useDrawElement: false, enableBrowserPool: false });
    const job = producerPkg.createRenderJob({
      fps: { num: FPS, den: 1 },
      quality: "high",
      format: fmt,
      ...(fmt === "mov" ? { proresProfile: "4444" } : {}),
      entryFile: "index.html",
      producerConfig: prodCfg,
    });
    const t0 = Date.now();
    await producerPkg.executeRenderJob(job, stageDir, outFile);
    const sync = analyzeAudioAndVideoSync(outFile, [1, 3, 5]);
    outputs[fmt] = {
      wallMs: Date.now() - t0,
      outcome: job.outcome,
      warnings: job.warnings,
      sync,
    };
  }

  return { engineVersion: engineVer, outputs };
}

async function main() {
  const t1 = {
    v0_9_84: await runT1AlphaForEngine("0.9.84"),
    v0_9_93: await runT1AlphaForEngine("0.9.93"),
  };
  fs.mkdirSync(path.join(artifactsDir, "t1"), { recursive: true });
  fs.writeFileSync(path.join(artifactsDir, "t1", "t1_alpha_report.json"), JSON.stringify(t1, null, 2));

  const t2 = {
    v0_9_84: await runT2AudioForEngine("0.9.84"),
    v0_9_93: await runT2AudioForEngine("0.9.93"),
  };
  fs.mkdirSync(path.join(artifactsDir, "t2"), { recursive: true });
  fs.writeFileSync(path.join(artifactsDir, "t2", "t2_audio_report.json"), JSON.stringify(t2, null, 2));

  console.log(JSON.stringify({ t1Summary: t1, t2Summary: t2 }, null, 2));
}

main().catch((err) => {
  console.error("4.1B T1/T2 FAILED:", err);
  process.exit(1);
});
