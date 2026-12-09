import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PINNED_RUNTIME } from "./renderContracts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "..", "..");

export interface RuntimePathOptions {
  resourcesPath?: string | null;
  repoRoot?: string | null;
  env?: NodeJS.ProcessEnv;
  homeDir?: string | null;
  chromeVersion?: string;
}

function getProcessResourcesPath(): string | undefined {
  return (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
}

/**
 * Returns ordered candidate directories that may contain `deps-catalog` or `bin/`
 * (packaged Electron `process.resourcesPath` first, followed by dev staging folders).
 */
export function resolveCandidateResourceDirs(options: RuntimePathOptions = {}): string[] {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const dirs: string[] = [];
  const pushUnique = (dir: string | null | undefined): void => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (!dirs.includes(resolved)) {
      dirs.push(resolved);
    }
  };

  pushUnique(env.MF_RESOURCES_PATH);
  pushUnique(options.resourcesPath ?? getProcessResourcesPath());
  pushUnique(path.join(repoRoot, "build-resources", "win-x64"));
  pushUnique(path.join(repoRoot, "resources"));
  pushUnique(path.resolve(process.cwd(), "build-resources", "win-x64"));
  pushUnique(path.resolve(process.cwd(), "resources"));
  return dirs;
}

function resolveFirstExistingFile(candidates: string[]): string | null {
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore unreadable candidates and continue fallback chain
    }
  }
  return null;
}

export function resolveFfmpegBinaryPath(options: RuntimePathOptions = {}): string {
  const env = options.env ?? process.env;
  const explicit = env.HYPERFRAMES_FFMPEG_PATH?.trim();
  if (explicit) {
    return explicit;
  }

  const exeName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const bundled = resolveFirstExistingFile(
    resolveCandidateResourceDirs(options).map((dir) => path.join(dir, "bin", "ffmpeg", exeName))
  );
  if (bundled) {
    return bundled;
  }
  return "ffmpeg";
}

export function resolveFfprobeBinaryPath(options: RuntimePathOptions = {}): string {
  const env = options.env ?? process.env;
  const explicit = env.HYPERFRAMES_FFPROBE_PATH?.trim();
  if (explicit) {
    return explicit;
  }

  const exeName = process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
  const bundled = resolveFirstExistingFile(
    resolveCandidateResourceDirs(options).map((dir) => path.join(dir, "bin", "ffmpeg", exeName))
  );
  if (bundled) {
    return bundled;
  }
  return "ffprobe";
}

export function resolveBundledChromeHeadlessPath(options: RuntimePathOptions = {}): string | null {
  const chromeVersion = options.chromeVersion ?? PINNED_RUNTIME.chromeHeadlessShellVersion;
  const exeName = process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
  const subParts =
    process.platform === "win32"
      ? ["bin", "chrome-headless-shell", `win64-${chromeVersion}`, "chrome-headless-shell-win64", exeName]
      : ["bin", "chrome-headless-shell", chromeVersion, exeName];

  return resolveFirstExistingFile(
    resolveCandidateResourceDirs(options).map((dir) => path.join(dir, ...subParts))
  );
}

export function resolvePinnedChromeCandidates(
  overridePath?: string,
  options: RuntimePathOptions = {}
): string[] {
  const env = options.env ?? process.env;
  const chromeVersion = options.chromeVersion ?? PINNED_RUNTIME.chromeHeadlessShellVersion;
  const homeDir = options.homeDir ?? os.homedir();
  const bundled = resolveBundledChromeHeadlessPath(options);
  const candidates: string[] = [];

  if (overridePath?.trim()) candidates.push(overridePath.trim());
  if (env.MF_CHROME_PATH?.trim()) candidates.push(env.MF_CHROME_PATH.trim());
  if (bundled) candidates.push(bundled);

  candidates.push(
    path.join(
      homeDir,
      ".cache",
      "hyperframes",
      "chrome",
      "chrome-headless-shell",
      `win64-${chromeVersion}`,
      "chrome-headless-shell-win64",
      "chrome-headless-shell.exe"
    )
  );
  return candidates;
}

export function resolveAppIconPath(options: RuntimePathOptions = {}): string | null {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const candidates: string[] = [];
  for (const dir of resolveCandidateResourceDirs(options)) {
    candidates.push(path.join(dir, "icon.ico"));
  }
  candidates.push(path.join(repoRoot, "icon.ico"));
  candidates.push(path.resolve(process.cwd(), "icon.ico"));
  return resolveFirstExistingFile(candidates);
}

export function resolveBundledCatalogDir(options: RuntimePathOptions = {}): string {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const candidates: string[] = [];
  for (const dir of resolveCandidateResourceDirs(options)) {
    candidates.push(dir.endsWith("deps-catalog") ? dir : path.join(dir, "deps-catalog"));
  }
  candidates.push(path.resolve(process.cwd(), "resources", "deps-catalog"));
  candidates.push(path.resolve(repoRoot, "resources", "deps-catalog"));

  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, "catalog-manifest.json"))) {
        return dir;
      }
    } catch {
      // Ignore unreadable candidate directory
    }
  }
  return candidates[0];
}

export interface ShowcaseResourcePaths {
  rawDir: string;
  preMaterializedDir: string;
}

export function resolveShowcasePaths(options: RuntimePathOptions = {}): ShowcaseResourcePaths {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const procResources = options.resourcesPath ?? getProcessResourcesPath();

  const rawCandidates = [
    env.MF_SHOWCASE_DIR?.trim() ? path.resolve(env.MF_SHOWCASE_DIR.trim()) : "",
    procResources ? path.join(procResources, "contoh-hasil") : "",
    path.join(repoRoot, "contoh-hasil"),
    path.resolve(process.cwd(), "contoh-hasil"),
  ].filter(Boolean);

  const preCandidates = [
    env.MF_SHOWCASE_DIR?.trim() ? path.resolve(env.MF_SHOWCASE_DIR.trim()) : "",
    procResources ? path.join(procResources, "contoh-hasil") : "",
    path.join(repoRoot, "build-resources", "showcase"),
    path.resolve(process.cwd(), "build-resources", "showcase"),
  ].filter(Boolean);

  const pickExistingDir = (list: string[]): string => {
    for (const dir of list) {
      try {
        if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
          return dir;
        }
      } catch {
        // Ignore unreadable dir
      }
    }
    return list[0];
  };

  return {
    rawDir: pickExistingDir(rawCandidates),
    preMaterializedDir: pickExistingDir(preCandidates),
  };
}

export function buildWorkerRuntimeEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: RuntimePathOptions = {}
): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = { ...baseEnv };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;

  const procResources = options.resourcesPath ?? getProcessResourcesPath();
  if (procResources && !cleanEnv.MF_RESOURCES_PATH) {
    cleanEnv.MF_RESOURCES_PATH = procResources;
  }

  const ffmpeg = resolveFfmpegBinaryPath({ ...options, env: cleanEnv });
  if (path.isAbsolute(ffmpeg) && fs.existsSync(ffmpeg) && !cleanEnv.HYPERFRAMES_FFMPEG_PATH) {
    cleanEnv.HYPERFRAMES_FFMPEG_PATH = ffmpeg;
  }

  const ffprobe = resolveFfprobeBinaryPath({ ...options, env: cleanEnv });
  if (path.isAbsolute(ffprobe) && fs.existsSync(ffprobe) && !cleanEnv.HYPERFRAMES_FFPROBE_PATH) {
    cleanEnv.HYPERFRAMES_FFPROBE_PATH = ffprobe;
  }

  const bundledChrome = resolveBundledChromeHeadlessPath({ ...options, env: cleanEnv });
  if (bundledChrome && !cleanEnv.MF_CHROME_PATH) {
    cleanEnv.MF_CHROME_PATH = bundledChrome;
  }

  return cleanEnv;
}
