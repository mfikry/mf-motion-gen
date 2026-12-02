import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CompositionDepsLockFile,
  DependencyLockFileEntry,
  DependencyLockRecord,
} from "../../shared/dependencyContracts.js";
import { MAX_PROJECT_BYTES, MAX_PROJECT_FILES } from "../import/projectImporter.js";
import {
  applyReadOnlyAttributeSync,
  computeFileSha256Sync,
  purgeSessionDirectorySync,
} from "../import/sessionFsUtils.js";

export interface CachedPackageIntegrityManifest {
  integrityVersion: 1;
  packageName: string;
  version: string;
  sourceOrigin: string;
  license: string;
  storedAtIso: string;
  files: Record<
    string,
    {
      sha256: string;
      sizeBytes: number;
    }
  >;
}

export interface DependencyCacheIndex {
  indexVersion: 1;
  updatedAtIso: string;
  entries: Array<{
    packageName: string;
    version: string;
    license: string;
    sourceOrigin: string;
    storedAtIso: string;
    fileCount: number;
    totalBytes: number;
  }>;
}

export interface MaterializeInputFile {
  targetRelPath: string;
  data: Buffer;
  expectedSha256?: string;
  /** Test-only accounted file byte size allowing exact 500 MB boundary checks without allocating huge RAM buffers */
  accountedSizeBytesForTest?: number;
}

/**
 * Resolves cross-platform dedicated dependency cache root.
 * - Windows: strictly `%LOCALAPPDATA%\MF Motion Gen\deps-cache` (never `%APPDATA%` roaming).
 * - macOS: `~/Library/Caches/MF Motion Gen/deps-cache`.
 * - Linux/Other: `$XDG_CACHE_HOME/mf-motion-gen/deps-cache` or `~/.cache/mf-motion-gen/deps-cache`.
 */
export function resolveDefaultDependencyCacheDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir()
): string {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(homedir, "AppData", "Local");
    return path.join(localAppData, "MF Motion Gen", "deps-cache");
  }
  if (platform === "darwin") {
    return path.join(homedir, "Library", "Caches", "MF Motion Gen", "deps-cache");
  }
  const xdgCache = env.XDG_CACHE_HOME?.trim() || path.join(homedir, ".cache");
  return path.join(xdgCache, "mf-motion-gen", "deps-cache");
}

export function sanitizePackageSegment(raw: string): string {
  if (!raw || raw.includes("..") || raw.includes("\\") || raw.includes(":") || raw.includes("\0")) {
    throw new Error(`Unsafe package cache segment: "${raw}"`);
  }
  return raw.replace(/[^a-zA-Z0-9._@-]/g, "_");
}

function sanitizeRelPosixSegments(relPosix: string): string[] {
  const norm = relPosix.replace(/\\/g, "/");
  const segs = norm.split("/").filter(Boolean);
  if (segs.length === 0) throw new Error("Dependency relative path cannot be empty");
  for (const s of segs) {
    if (s === "." || s === ".." || s.includes(":") || /[. ]$/.test(s)) {
      throw new Error(`Unsafe relative path segment "${s}" in "${relPosix}"`);
    }
  }
  return segs;
}

function writeFileAtomicSync(targetPath: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  try {
    if (typeof data === "string") {
      fs.writeFileSync(tmpPath, data, "utf8");
    } else {
      fs.writeFileSync(tmpPath, data);
    }
    if (fs.existsSync(targetPath)) {
      try {
        fs.chmodSync(targetPath, 0o666);
      } catch {
        // Ignore on Windows if absent
      }
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export function readCompositionDepsLock(stageDir: string): CompositionDepsLockFile | null {
  const lockPath = path.join(stageDir, ".mf-deps", "deps.lock.json");
  if (!fs.existsSync(lockPath)) return null;
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as CompositionDepsLockFile;
    if (!parsed || parsed.lockVersion !== 1 || !Array.isArray(parsed.dependencies)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function verifyCompositionDepsIntegrity(
  stageDir: string
): { ok: boolean; lockFile: CompositionDepsLockFile | null; errors: string[] } {
  const lockFile = readCompositionDepsLock(stageDir);
  if (!lockFile) {
    return { ok: true, lockFile: null, errors: [] };
  }
  const errors: string[] = [];
  const realRoot = fs.realpathSync(stageDir);

  for (const dep of lockFile.dependencies) {
    for (const fileEntry of dep.files) {
      let segs: string[];
      try {
        segs = sanitizeRelPosixSegments(fileEntry.relPath);
      } catch (err: unknown) {
        errors.push(err instanceof Error ? err.message : String(err));
        continue;
      }
      const absPath = path.resolve(realRoot, ...segs);
      const relCheck = path.relative(realRoot, absPath);
      if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        errors.push(`Lockfile entry escapes composition root: ${fileEntry.relPath}`);
        continue;
      }
      if (!fs.existsSync(absPath)) {
        errors.push(`Missing dependency file locked in deps.lock.json: ${fileEntry.relPath}`);
        continue;
      }
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        errors.push(`Symlink or non-file dependency entry rejected: ${fileEntry.relPath}`);
        continue;
      }
      const actualSha = computeFileSha256Sync(absPath);
      if (actualSha !== fileEntry.sha256) {
        errors.push(
          `SHA-256 mismatch for dependency file ${fileEntry.relPath} (expected ${fileEntry.sha256}, got ${actualSha})`
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    lockFile,
    errors,
  };
}

/**
 * Main-process-only owner of the persistent dependency cache (`%LOCALAPPDATA%\MF Motion Gen\deps-cache` on Windows).
 * Preview & Studio Renderer processes NEVER access this cache directly.
 */
export class MainDependencyCache {
  readonly cacheRoot: string;

  constructor(overrideCacheRoot?: string) {
    this.cacheRoot = overrideCacheRoot ?? resolveDefaultDependencyCacheDir();
  }

  private getPackageVersionDir(packageName: string, version: string): string {
    const safePkg = sanitizePackageSegment(packageName);
    const safeVer = sanitizePackageSegment(version);
    return path.join(this.cacheRoot, "packages", safePkg, safeVer);
  }

  private getIndexPath(): string {
    return path.join(this.cacheRoot, "index.json");
  }

  readIndex(): DependencyCacheIndex {
    const idxPath = this.getIndexPath();
    if (!fs.existsSync(idxPath)) {
      return { indexVersion: 1, updatedAtIso: new Date().toISOString(), entries: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(idxPath, "utf8")) as DependencyCacheIndex;
      if (parsed?.indexVersion === 1 && Array.isArray(parsed.entries)) return parsed;
    } catch {
      // Rebuild cleanly on corrupt index
    }
    return { indexVersion: 1, updatedAtIso: new Date().toISOString(), entries: [] };
  }

  private writeIndex(entries: DependencyCacheIndex["entries"]): void {
    const index: DependencyCacheIndex = {
      indexVersion: 1,
      updatedAtIso: new Date().toISOString(),
      entries,
    };
    writeFileAtomicSync(this.getIndexPath(), JSON.stringify(index, null, 2) + "\n");
  }

  /**
   * Checks cached package integrity against `integrity.sha256.json`.
   * If corruption is detected, removes the corrupted entry cleanly so recovery can occur.
   */
  verifyAndReadCachedFiles(
    packageName: string,
    version: string,
    requiredRelPaths?: string[]
  ):
    | { ok: true; manifest: CachedPackageIntegrityManifest; files: MaterializeInputFile[] }
    | { ok: false; missing: boolean; corrupted: boolean; reason: string } {
    const pkgDir = this.getPackageVersionDir(packageName, version);
    const integrityPath = path.join(pkgDir, "integrity.sha256.json");
    if (!fs.existsSync(integrityPath)) {
      return { ok: false, missing: true, corrupted: false, reason: "Not present in cache" };
    }

    let manifest: CachedPackageIntegrityManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(integrityPath, "utf8")) as CachedPackageIntegrityManifest;
      if (manifest.integrityVersion !== 1 || !manifest.files || typeof manifest.files !== "object") {
        throw new Error("Invalid integrity manifest structure");
      }
    } catch (err: unknown) {
      this.purgeCorruptCacheEntry(packageName, version);
      return {
        ok: false,
        missing: false,
        corrupted: true,
        reason: `Corrupt cache integrity JSON removed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const keys = requiredRelPaths && requiredRelPaths.length > 0 ? requiredRelPaths : Object.keys(manifest.files);
    const out: MaterializeInputFile[] = [];

    try {
      const filesRoot = path.join(pkgDir, "files");
      const realFilesRoot = fs.realpathSync(filesRoot);

      for (const relPosix of keys) {
        const meta = manifest.files[relPosix];
        if (!meta) {
          return {
            ok: false,
            missing: true,
            corrupted: false,
            reason: `Requested artifact "${relPosix}" not cached for ${packageName}@${version}`,
          };
        }
        const segs = sanitizeRelPosixSegments(relPosix);
        const absFile = path.resolve(realFilesRoot, ...segs);
        const rel = path.relative(realFilesRoot, absFile);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error(`Cache file escapes root: ${relPosix}`);
        }
        if (!fs.existsSync(absFile)) {
          throw new Error(`Missing cached file on disk: ${relPosix}`);
        }
        const data = fs.readFileSync(absFile);
        const actualSha = crypto.createHash("sha256").update(data).digest("hex");
        if (actualSha !== meta.sha256) {
          throw new Error(`SHA-256 mismatch on cached "${relPosix}"`);
        }
        out.push({ targetRelPath: relPosix, data, expectedSha256: meta.sha256 });
      }

      return { ok: true, manifest, files: out };
    } catch (err: unknown) {
      this.purgeCorruptCacheEntry(packageName, version);
      return {
        ok: false,
        missing: false,
        corrupted: true,
        reason: `Cache corruption detected and cleared: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private purgeCorruptCacheEntry(packageName: string, version: string): void {
    const pkgDir = this.getPackageVersionDir(packageName, version);
    purgeSessionDirectorySync(pkgDir);
    const current = this.readIndex();
    const filtered = current.entries.filter(
      (e) => !(e.packageName === packageName && e.version === version)
    );
    this.writeIndex(filtered);
  }

  /**
   * Atomically writes verified runtime files + integrity manifest into Main dependency cache.
   */
  writePackageAtomically(params: {
    packageName: string;
    version: string;
    sourceOrigin: string;
    license: string;
    files: MaterializeInputFile[];
  }): CachedPackageIntegrityManifest {
    const finalDir = this.getPackageVersionDir(params.packageName, params.version);
    const parentDir = path.dirname(finalDir);
    fs.mkdirSync(parentDir, { recursive: true });

    const stageTemp = path.join(parentDir, `.staging-${sanitizePackageSegment(params.version)}-${crypto.randomUUID().slice(0, 8)}`);
    const filesMeta: CachedPackageIntegrityManifest["files"] = {};
    let totalBytes = 0;

    try {
      const filesRoot = path.join(stageTemp, "files");
      fs.mkdirSync(filesRoot, { recursive: true });

      for (const item of params.files) {
        const segs = sanitizeRelPosixSegments(item.targetRelPath);
        const sha256 = crypto.createHash("sha256").update(item.data).digest("hex");
        if (item.expectedSha256 && sha256 !== item.expectedSha256) {
          throw new Error(
            `Integrity mismatch before cache commit on "${item.targetRelPath}" (expected ${item.expectedSha256}, got ${sha256})`
          );
        }
        const outAbs = path.join(filesRoot, ...segs);
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, item.data);
        const normRel = segs.join("/");
        filesMeta[normRel] = { sha256, sizeBytes: item.data.length };
        totalBytes += item.data.length;
        if (/^license/i.test(path.basename(normRel))) {
          fs.writeFileSync(path.join(stageTemp, "LICENSE"), item.data);
        }
      }

      const integrityManifest: CachedPackageIntegrityManifest = {
        integrityVersion: 1,
        packageName: params.packageName,
        version: params.version,
        sourceOrigin: params.sourceOrigin,
        license: params.license,
        storedAtIso: new Date().toISOString(),
        files: filesMeta,
      };
      fs.writeFileSync(
        path.join(stageTemp, "integrity.sha256.json"),
        JSON.stringify(integrityManifest, null, 2) + "\n",
        "utf8"
      );

      // Atomic directory replacement
      const backupOld = `${finalDir}.bak-${crypto.randomUUID().slice(0, 8)}`;
      let movedOld = false;
      try {
        if (fs.existsSync(finalDir)) {
          fs.renameSync(finalDir, backupOld);
          movedOld = true;
        }
        fs.renameSync(stageTemp, finalDir);
        if (movedOld && fs.existsSync(backupOld)) {
          purgeSessionDirectorySync(backupOld);
        }
      } catch (err) {
        if (movedOld && !fs.existsSync(finalDir) && fs.existsSync(backupOld)) {
          try {
            fs.renameSync(backupOld, finalDir);
          } catch {
            // Best effort restore
          }
        }
        throw err;
      }

      const idx = this.readIndex();
      const nextEntries = idx.entries.filter(
        (e) => !(e.packageName === params.packageName && e.version === params.version)
      );
      nextEntries.push({
        packageName: params.packageName,
        version: params.version,
        license: params.license,
        sourceOrigin: params.sourceOrigin,
        storedAtIso: integrityManifest.storedAtIso,
        fileCount: Object.keys(filesMeta).length,
        totalBytes,
      });
      this.writeIndex(nextEntries);
      return integrityManifest;
    } catch (err) {
      purgeSessionDirectorySync(stageTemp);
      throw err;
    }
  }

  /**
   * Materializes ONLY the requested runtime dependency files into `<compWorkingDir>/.mf-deps/<pkg>/<ver>/`
   * and updates `<compWorkingDir>/.mf-deps/deps.lock.json`, checking global workspace quotas first.
   */
  materializeToComposition(params: {
    workingDir: string;
    packageName: string;
    version: string;
    sourceKind: DependencyLockRecord["sourceKind"];
    sourceOrigin: string;
    license: string;
    originalReferences: string[];
    entrySubpath: string;
    files: MaterializeInputFile[];
    workspaceCurrentFileCount: number;
    workspaceCurrentBytes: number;
  }): {
    lockFile: CompositionDepsLockFile;
    entryRelPath: string;
    addedFilesCount: number;
    addedBytes: number;
  } {
    const safePkg = sanitizePackageSegment(params.packageName);
    const safeVer = sanitizePackageSegment(params.version);
    const mfDepsRelPrefix = `.mf-deps/${safePkg}/${safeVer}`;
    const compReal = fs.realpathSync(params.workingDir);
    const lockPath = path.join(compReal, ".mf-deps", "deps.lock.json");

    const existingLock = readCompositionDepsLock(compReal) ?? {
      lockVersion: 1 as const,
      generatedAtIso: new Date().toISOString(),
      dependencies: [],
    };
    const lockFileWillBeCreated = !fs.existsSync(lockPath);

    const existingLockBytes = fs.existsSync(lockPath) ? fs.statSync(lockPath).size : 0;
    const entrySegsPre = sanitizeRelPosixSegments(params.entrySubpath);
    const entryRelPath = `${mfDepsRelPrefix}/${entrySegsPre.join("/")}`;

    const preEntries: DependencyLockFileEntry[] = [];
    let deltaFiles = lockFileWillBeCreated ? 1 : 0;
    let deltaFileBytes = 0;

    for (const f of params.files) {
      const segs = sanitizeRelPosixSegments(f.targetRelPath);
      const normRel = segs.join("/");
      const relInComp = `${mfDepsRelPrefix}/${normRel}`;
      const dst = path.join(compReal, ".mf-deps", safePkg, safeVer, ...segs);
      const sha256 = crypto.createHash("sha256").update(f.data).digest("hex");
      if (f.expectedSha256 && sha256 !== f.expectedSha256) {
        throw new Error(`Integrity mismatch materializing "${relInComp}"`);
      }
      const effectiveSize = f.accountedSizeBytesForTest ?? f.data.length;
      if (!fs.existsSync(dst)) {
        deltaFiles += 1;
        deltaFileBytes += effectiveSize;
      } else {
        const oldSize = fs.statSync(dst).size;
        deltaFileBytes += Math.max(0, effectiveSize - oldSize);
      }
      preEntries.push({ relPath: relInComp, sha256, sizeBytes: effectiveSize });
    }

    const mergedDeps = existingLock.dependencies.filter(
      (d) => !(d.packageName === params.packageName && d.version === params.version)
    );
    const existingRecord = existingLock.dependencies.find(
      (d) => d.packageName === params.packageName && d.version === params.version
    );
    const mergedRefs = Array.from(
      new Set([...(existingRecord?.originalReferences ?? []), ...params.originalReferences])
    );

    mergedDeps.push({
      packageName: params.packageName,
      version: params.version,
      sourceKind: params.sourceKind,
      sourceOrigin: params.sourceOrigin,
      license: params.license,
      originalReferences: mergedRefs,
      entryRelPath,
      files: preEntries,
    });

    const nextLock: CompositionDepsLockFile = {
      lockVersion: 1,
      generatedAtIso: new Date().toISOString(),
      dependencies: mergedDeps,
    };
    const nextLockJson = JSON.stringify(nextLock, null, 2) + "\n";
    const nextLockBytes = Buffer.byteLength(nextLockJson, "utf8");
    const deltaLockBytes = Math.max(0, nextLockBytes - existingLockBytes);
    const deltaBytes = deltaFileBytes + deltaLockBytes;

    if (params.workspaceCurrentFileCount + deltaFiles > MAX_PROJECT_FILES - 1) {
      throw new Error(
        `PROJECT_CONTENT_LIMIT_EXCEEDED: Materializing ${params.packageName}@${params.version} exceeds cumulative project file quota (${MAX_PROJECT_FILES - 1} max content files).`
      );
    }
    if (params.workspaceCurrentBytes + deltaBytes > MAX_PROJECT_BYTES) {
      throw new Error(
        `PROJECT_CONTENT_LIMIT_EXCEEDED: Materializing ${params.packageName}@${params.version} exceeds cumulative 500 MB project size limit (${params.workspaceCurrentBytes + deltaBytes} > ${MAX_PROJECT_BYTES}).`
      );
    }

    const depsBaseDir = path.join(compReal, ".mf-deps");
    fs.mkdirSync(depsBaseDir, { recursive: true });

    for (const f of params.files) {
      const segs = sanitizeRelPosixSegments(f.targetRelPath);
      const dst = path.join(compReal, ".mf-deps", safePkg, safeVer, ...segs);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (fs.existsSync(dst)) {
        try {
          fs.chmodSync(dst, 0o666);
        } catch {
          // Ignore
        }
      }
      fs.writeFileSync(dst, f.data);
    }

    writeFileAtomicSync(lockPath, nextLockJson);
    applyReadOnlyAttributeSync(depsBaseDir);

    return {
      lockFile: nextLock,
      entryRelPath,
      addedFilesCount: deltaFiles,
      addedBytes: deltaBytes,
    };
  }
}
