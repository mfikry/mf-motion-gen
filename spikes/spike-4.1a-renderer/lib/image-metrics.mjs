import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function decodeBase64PngToCanonicalRgba(base64Str) {
  if (typeof base64Str !== "string" || base64Str.length === 0) {
    throw new Error("screenshotData is empty or not a string");
  }
  const pngBuf = Buffer.from(base64Str, "base64");
  if (pngBuf.length < 8 || !pngBuf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error(`Decoded screenshotData does not start with PNG signature (len=${pngBuf.length})`);
  }
  const png = PNG.sync.read(pngBuf);
  const expectedLen = png.width * png.height * 4;
  if (png.data.length !== expectedLen) {
    throw new Error(`Decoded RGBA length mismatch: got ${png.data.length}, expected ${expectedLen}`);
  }
  const rgbaSha256 = crypto.createHash("sha256").update(png.data).digest("hex");
  const pngSha256 = crypto.createHash("sha256").update(pngBuf).digest("hex");
  return {
    pngBuf,
    rgba: png.data,
    width: png.width,
    height: png.height,
    rgbaSha256,
    pngSha256,
  };
}

export function decodePngFileToCanonicalRgba(pngPath) {
  const pngBuf = fs.readFileSync(pngPath);
  if (pngBuf.length < 8 || !pngBuf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error(`File does not have PNG signature: ${pngPath}`);
  }
  const png = PNG.sync.read(pngBuf);
  const rgbaSha256 = crypto.createHash("sha256").update(png.data).digest("hex");
  return {
    width: png.width,
    height: png.height,
    rgba: png.data,
    rgbaSha256,
    pngSha256: crypto.createHash("sha256").update(pngBuf).digest("hex"),
  };
}

export function encodeRgbaToPngFile(rgbaBuf, width, height, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const png = new PNG({ width, height });
  Buffer.from(rgbaBuf).copy(png.data);
  const buf = PNG.sync.write(png);
  fs.writeFileSync(outPath, buf);
  return {
    outPath,
    bytes: buf.length,
    rgbaSha256: crypto.createHash("sha256").update(rgbaBuf).digest("hex"),
  };
}

export function compareCanonicalRgbaBuffers(bufA, bufB, width, height) {
  if (bufA.length !== bufB.length) {
    return {
      sameDimensions: false,
      lenA: bufA.length,
      lenB: bufB.length,
    };
  }
  const totalPixels = width * height;
  let exactPixels = 0;
  let deltaLe5 = 0;
  let deltaGt50 = 0;
  let maxChannelDiff = 0;
  let sumDiff = 0;
  let sumSqDiff = 0;

  for (let i = 0; i < bufA.length; i += 4) {
    const dr = Math.abs(bufA[i] - bufB[i]);
    const dg = Math.abs(bufA[i + 1] - bufB[i + 1]);
    const db = Math.abs(bufA[i + 2] - bufB[i + 2]);
    const da = Math.abs(bufA[i + 3] - bufB[i + 3]);
    const m = Math.max(dr, dg, db, da);
    if (m > maxChannelDiff) maxChannelDiff = m;
    sumDiff += dr + dg + db;
    sumSqDiff += dr * dr + dg * dg + db * db;
    if (m === 0) exactPixels++;
    if (m <= 5) deltaLe5++;
    if (m > 50) deltaGt50++;
  }

  const mse = sumSqDiff / (totalPixels * 3);
  const psnrRgb = mse === 0 ? Infinity : Number((10 * Math.log10((255 * 255) / mse)).toFixed(4));
  return {
    sameDimensions: true,
    byteExact: exactPixels === totalPixels,
    exactPixels,
    totalPixels,
    exactPct: Number(((exactPixels / totalPixels) * 100).toFixed(4)),
    withinLe5Pct: Number(((deltaLe5 / totalPixels) * 100).toFixed(4)),
    gt50Pixels: deltaGt50,
    maxChannelDiff,
    meanRgbDiff: Number((sumDiff / (totalPixels * 3)).toFixed(4)),
    psnrRgb: psnrRgb === Infinity ? "Inf" : psnrRgb,
  };
}

export function computeFfmpegSsimPsnr(fileA, fileB, scaleWidth = null, scaleHeight = null) {
  const filterPsnr = scaleWidth && scaleHeight
    ? `[0:v]scale=${scaleWidth}:${scaleHeight}:flags=lanczos[v0];[1:v]scale=${scaleWidth}:${scaleHeight}:flags=lanczos[v1];[v0][v1]psnr`
    : "psnr";
  const filterSsim = scaleWidth && scaleHeight
    ? `[0:v]scale=${scaleWidth}:${scaleHeight}:flags=lanczos[v0];[1:v]scale=${scaleWidth}:${scaleHeight}:flags=lanczos[v1];[v0][v1]ssim`
    : "ssim";

  const psnrRes = spawnSync("ffmpeg", ["-i", fileA, "-i", fileB, "-filter_complex", filterPsnr, "-f", "null", "-"], { encoding: "utf8" });
  const ssimRes = spawnSync("ffmpeg", ["-i", fileA, "-i", fileB, "-filter_complex", filterSsim, "-f", "null", "-"], { encoding: "utf8" });
  const pText = (psnrRes.stderr || "") + (psnrRes.stdout || "");
  const sText = (ssimRes.stderr || "") + (ssimRes.stdout || "");
  const pMatch = pText.match(/average:([0-9.]+|inf)/i);
  const sMatch = sText.match(/All:([0-9.]+)/);

  return {
    psnr: pMatch ? (pMatch[1].toLowerCase() === "inf" ? "Inf" : Number(pMatch[1])) : null,
    ssim: sMatch ? Number(sMatch[1]) : null,
    psnrExit: psnrRes.status,
    ssimExit: ssimRes.status,
  };
}
