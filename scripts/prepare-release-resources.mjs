import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const PINNED_CHROME_VERSION = "158.0.8127.36";
const MIN_REAL_FFMPEG_BYTES = 10 * 1024 * 1024;
const stagingRoot = path.join(repoRoot, "build-resources", "win-x64");
const ffmpegOutDir = path.join(stagingRoot, "bin", "ffmpeg");
const chromeOutDir = path.join(
  stagingRoot,
  "bin",
  "chrome-headless-shell",
  `win64-${PINNED_CHROME_VERSION}`,
  "chrome-headless-shell-win64"
);

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function resolveSourceFfmpegDir() {
  const candidates = [];
  if (process.env.MF_RELEASE_FFMPEG_BIN_DIR?.trim()) {
    candidates.push(path.resolve(process.env.MF_RELEASE_FFMPEG_BIN_DIR.trim()));
  }
  if (process.env.HYPERFRAMES_FFMPEG_PATH?.trim()) {
    candidates.push(path.dirname(path.resolve(process.env.HYPERFRAMES_FFMPEG_PATH.trim())));
  }
  candidates.push("C:\\ProgramData\\chocolatey\\lib\\ffmpeg\\tools\\ffmpeg\\bin");

  for (const dir of candidates) {
    const ff = path.join(dir, "ffmpeg.exe");
    const fp = path.join(dir, "ffprobe.exe");
    if (fs.existsSync(ff) && fs.existsSync(fp)) {
      const ffSize = fs.statSync(ff).size;
      const fpSize = fs.statSync(fp).size;
      if (ffSize >= MIN_REAL_FFMPEG_BYTES && fpSize >= MIN_REAL_FFMPEG_BYTES) {
        return dir;
      }
      console.warn(`[prepare-release-resources] Skipping shim/undersized FFmpeg in "${dir}" (${ffSize} B).`);
    }
  }
  throw new Error(
    `Unable to locate real FFmpeg binaries (>= 10 MB, non-shim). Checked: ${candidates.join(", ")}. Set MF_RELEASE_FFMPEG_BIN_DIR.`
  );
}

function resolveSourceChromeDir() {
  const candidates = [];
  if (process.env.MF_CHROME_PATH?.trim()) {
    candidates.push(path.dirname(path.resolve(process.env.MF_CHROME_PATH.trim())));
  }
  candidates.push(
    path.join(
      os.homedir(),
      ".cache",
      "hyperframes",
      "chrome",
      "chrome-headless-shell",
      `win64-${PINNED_CHROME_VERSION}`,
      "chrome-headless-shell-win64"
    )
  );
  for (const dir of candidates) {
    const exe = path.join(dir, "chrome-headless-shell.exe");
    if (fs.existsSync(exe)) {
      return dir;
    }
  }
  throw new Error(
    `Unable to locate chrome-headless-shell@${PINNED_CHROME_VERSION}. Checked: ${candidates.join(", ")}.`
  );
}

function copyTreeFiltered(srcDir, dstDir, excludedNames = new Set()) {
  fs.mkdirSync(dstDir, { recursive: true });
  let count = 0;
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (excludedNames.has(ent.name)) continue;
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      count += copyTreeFiltered(srcPath, dstPath, excludedNames);
    } else if (ent.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      count += 1;
    }
  }
  return count;
}

function main() {
  const srcFfmpegDir = resolveSourceFfmpegDir();
  const srcChromeDir = resolveSourceChromeDir();

  fs.rmSync(stagingRoot, { recursive: true, force: true });
  fs.mkdirSync(ffmpegOutDir, { recursive: true });
  fs.mkdirSync(chromeOutDir, { recursive: true });

  for (const exe of ["ffmpeg.exe", "ffprobe.exe"]) {
    const src = path.join(srcFfmpegDir, exe);
    const dst = path.join(ffmpegOutDir, exe);
    fs.copyFileSync(src, dst);
    const verRes = spawnSync(dst, ["-version"], { encoding: "utf8" });
    if (verRes.status !== 0) {
      throw new Error(`Copied ${exe} failed verification: ${verRes.stderr}`);
    }
  }

  const ffParentDir = path.dirname(srcFfmpegDir);
  for (const docName of ["LICENSE", "README.txt"]) {
    const docSrc = path.join(ffParentDir, docName);
    if (fs.existsSync(docSrc)) {
      fs.copyFileSync(docSrc, path.join(ffmpegOutDir, docName));
    }
  }

  const chromeFileCount = copyTreeFiltered(
    srcChromeDir,
    chromeOutDir,
    new Set(["debug.log", "chrome_debug.log"])
  );
  const stagedChromeExe = path.join(chromeOutDir, "chrome-headless-shell.exe");
  if (!fs.existsSync(stagedChromeExe)) {
    throw new Error("chrome-headless-shell.exe missing after staging.");
  }

  const manifest = {
    preparedAtIso: new Date().toISOString(),
    target: "win-x64",
    ffmpeg: {
      sourceDir: srcFfmpegDir,
      ffmpegBytes: fs.statSync(path.join(ffmpegOutDir, "ffmpeg.exe")).size,
      ffmpegSha256: sha256File(path.join(ffmpegOutDir, "ffmpeg.exe")),
      ffprobeBytes: fs.statSync(path.join(ffmpegOutDir, "ffprobe.exe")).size,
      ffprobeSha256: sha256File(path.join(ffmpegOutDir, "ffprobe.exe")),
    },
    chromeHeadlessShell: {
      version: PINNED_CHROME_VERSION,
      sourceDir: srcChromeDir,
      copiedFiles: chromeFileCount,
      exeSha256: sha256File(stagedChromeExe),
    },
  };
  fs.writeFileSync(path.join(stagingRoot, "release-resources.manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify(manifest, null, 2));
}

main();
