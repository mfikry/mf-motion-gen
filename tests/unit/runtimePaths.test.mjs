import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildWorkerRuntimeEnv,
  resolveAppIconPath,
  resolveBundledCatalogDir,
  resolveBundledChromeHeadlessPath,
  resolveFfmpegBinaryPath,
  resolveFfprobeBinaryPath,
  resolvePinnedChromeCandidates,
} from "../../dist/shared/runtimePaths.js";

function withTempTree(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-runtime-paths-"));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("runtimePaths prefers packaged resourcesPath binaries over PATH defaults", () =>
  withTempTree((root) => {
    const resDir = path.join(root, "packaged-resources");
    const ffmpegExe = path.join(resDir, "bin", "ffmpeg", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
    const ffprobeExe = path.join(resDir, "bin", "ffmpeg", process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
    const chromeExe = path.join(
      resDir,
      "bin",
      "chrome-headless-shell",
      "win64-158.0.8127.36",
      "chrome-headless-shell-win64",
      "chrome-headless-shell.exe"
    );
    const catalogManifest = path.join(resDir, "deps-catalog", "catalog-manifest.json");

    fs.mkdirSync(path.dirname(ffmpegExe), { recursive: true });
    fs.mkdirSync(path.dirname(chromeExe), { recursive: true });
    fs.mkdirSync(path.dirname(catalogManifest), { recursive: true });
    fs.writeFileSync(ffmpegExe, "ffmpeg-stub");
    fs.writeFileSync(ffprobeExe, "ffprobe-stub");
    fs.writeFileSync(chromeExe, "chrome-stub");
    fs.writeFileSync(catalogManifest, "{}");

    const opts = { resourcesPath: resDir, repoRoot: path.join(root, "empty-repo"), env: {}, homeDir: path.join(root, "empty-home") };
    assert.equal(resolveFfmpegBinaryPath(opts), ffmpegExe);
    assert.equal(resolveFfprobeBinaryPath(opts), ffprobeExe);
    assert.equal(resolveBundledChromeHeadlessPath(opts), chromeExe);
    assert.equal(resolveBundledCatalogDir(opts), path.join(resDir, "deps-catalog"));

    const chromeCands = resolvePinnedChromeCandidates(undefined, opts);
    assert.equal(chromeCands[0], chromeExe);

    const workerEnv = buildWorkerRuntimeEnv({ ELECTRON_RUN_AS_NODE: "1" }, opts);
    assert.equal(workerEnv.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(workerEnv.MF_RESOURCES_PATH, resDir);
    assert.equal(workerEnv.HYPERFRAMES_FFMPEG_PATH, ffmpegExe);
    assert.equal(workerEnv.HYPERFRAMES_FFPROBE_PATH, ffprobeExe);
    assert.equal(workerEnv.MF_CHROME_PATH, chromeExe);
  }));

test("runtimePaths honors explicit HYPERFRAMES_FFMPEG_PATH and MF_CHROME_PATH overrides", () =>
  withTempTree((root) => {
    const customFfmpeg = path.join(root, "custom-ffmpeg.exe");
    const customFfprobe = path.join(root, "custom-ffprobe.exe");
    const customChrome = path.join(root, "custom-chrome.exe");
    const env = {
      HYPERFRAMES_FFMPEG_PATH: customFfmpeg,
      HYPERFRAMES_FFPROBE_PATH: customFfprobe,
      MF_CHROME_PATH: customChrome,
    };
    const opts = { resourcesPath: path.join(root, "missing"), repoRoot: path.join(root, "missing"), env };
    assert.equal(resolveFfmpegBinaryPath(opts), customFfmpeg);
    assert.equal(resolveFfprobeBinaryPath(opts), customFfprobe);
    assert.equal(resolvePinnedChromeCandidates(undefined, opts)[0], customChrome);
  }));

test("runtimePaths resolves bundled or repo icon.ico deterministically", () =>
  withTempTree((root) => {
    const resDir = path.join(root, "packaged-resources");
    const pkgIcon = path.join(resDir, "icon.ico");
    fs.mkdirSync(resDir, { recursive: true });
    fs.writeFileSync(pkgIcon, "ico-stub");
    assert.equal(
      resolveAppIconPath({ resourcesPath: resDir, repoRoot: path.join(root, "empty"), env: {} }),
      pkgIcon
    );
    assert.equal(resolveAppIconPath(), path.resolve(process.cwd(), "icon.ico"));
  }));
