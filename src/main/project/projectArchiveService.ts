import fs from "node:fs";
import path from "node:path";
import type { CompositionSourceMode } from "../../shared/previewContracts.js";
import {
  MFPROJ_MANIFEST_FILENAME,
  MFPROJ_SCHEMA_VERSION,
  ProjectArchiveError,
  type MfProjManifestV1,
  type ProjectCompositionRecord,
  type ProjectExportSettings,
} from "../../shared/projectContracts.js";
import type { PreflightResult } from "../../shared/renderContracts.js";
import { MAX_PROJECT_BYTES, MAX_PROJECT_FILES } from "../import/projectImporter.js";
import { extractZipSecurely } from "../import/secureZipExtractor.js";
import {
  computeFileSha256Sync,
  computeManifestDigestSha256,
  purgeSessionDirectorySync,
} from "../import/sessionFsUtils.js";
import { atomicWriteZipArchive, type AtomicWriteHooks, type ZipWriterSourceEntry } from "./projectZipWriter.js";

const RESERVED_WIN_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const CONTENT_ROOT_RE = /^content\/[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_FORMATS = new Set(["mp4", "mov"]);
const ALLOWED_QUALITIES = new Set(["draft", "standard", "high"]);
const ALLOWED_IMPORT_KINDS = new Set(["html", "paste", "folder", "zip"]);
const ALLOWED_FPS_MODES = new Set(["source", "explicit", "unset"]);

export interface CollectedSaveFile {
  relInComp: string;
  archiveRelPath: string;
  sourcePath: string;
  sizeBytes: number;
  sha256: string;
}

export interface SaveProjectInput {
  targetMfprojPath: string;
  appVersion: string;
  projectTitle: string;
  compositionId: string;
  createdAtIso?: string;
  compositionTitle: string;
  importKind: "html" | "paste" | "folder" | "zip";
  sourceMode: CompositionSourceMode;
  stageDir: string;
  entryFile: string;
  workingCopyModified: boolean;
  sourceDigestSha256: string | null;
  preflight: PreflightResult;
  exportSettings: ProjectExportSettings;
  atomicHooks?: AtomicWriteHooks;
}

export interface SaveProjectOutcome {
  manifest: MfProjManifestV1;
  savedFileCount: number;
  totalContentBytes: number;
  zipSizeBytes: number;
  warnings: string[];
}

export interface OpenedProjectBundle {
  extractedRootDir: string;
  contentDir: string;
  manifest: MfProjManifestV1;
  activeComposition: ProjectCompositionRecord;
  archiveSha256: string;
  sourceDigestSha256: string;
}

function assertSafePosixRelative(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", `Missing string "${label}" in project manifest`);
  }
  const str = raw.trim();
  if (
    str.startsWith("/") ||
    str.startsWith("\\") ||
    str.includes("\\") ||
    str.includes(":") ||
    str.includes("\0") ||
    str.includes("//") ||
    /%(2e|2f|5c|25|00|3a)/i.test(str)
  ) {
    throw new ProjectArchiveError("PROJECT_UNSAFE_PATH", `Unsafe ${label} path in manifest: "${str}"`);
  }
  const segs = str.split("/");
  for (const seg of segs) {
    if (!seg || seg === "." || seg === ".." || /[. ]$/.test(seg) || RESERVED_WIN_RE.test(seg)) {
      throw new ProjectArchiveError("PROJECT_UNSAFE_PATH", `Unsafe ${label} segment in manifest: "${str}"`);
    }
  }
  return segs.join("/");
}

function assertNormalizedExportSettings(raw: unknown): ProjectExportSettings {
  if (!raw || typeof raw !== "object") {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Missing exportSettings in composition manifest");
  }
  const es = raw as Record<string, unknown>;
  const format = typeof es.format === "string" && ALLOWED_FORMATS.has(es.format) ? es.format : null;
  const quality = typeof es.quality === "string" && ALLOWED_QUALITIES.has(es.quality) ? es.quality : null;
  const fpsMode = typeof es.fpsMode === "string" && ALLOWED_FPS_MODES.has(es.fpsMode) ? es.fpsMode : null;
  if (!format || !quality || !fpsMode) {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Invalid format/quality/fpsMode in exportSettings");
  }

  let fps: ProjectExportSettings["fps"] = null;
  if (es.fps !== null && es.fps !== undefined) {
    if (typeof es.fps !== "object") {
      throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Invalid fps object in exportSettings");
    }
    const f = es.fps as Record<string, unknown>;
    if (
      typeof f.num !== "number" ||
      typeof f.den !== "number" ||
      !Number.isInteger(f.num) ||
      !Number.isInteger(f.den) ||
      f.num <= 0 ||
      f.den <= 0
    ) {
      throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Invalid rational fps integers in exportSettings");
    }
    fps = { num: f.num, den: f.den };
  }

  if (fpsMode === "explicit" && fps === null) {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Explicit export fpsMode requires valid fps");
  }
  if (fpsMode === "unset" && fps !== null) {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Unset export fpsMode cannot declare concrete fps");
  }

  let crf: number | null = null;
  if (es.crf !== null && es.crf !== undefined) {
    if (typeof es.crf !== "number" || !Number.isInteger(es.crf) || es.crf < 0 || es.crf > 51) {
      throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Invalid CRF value in exportSettings");
    }
    crf = es.crf;
  }

  return {
    format: format as ProjectExportSettings["format"],
    quality: quality as ProjectExportSettings["quality"],
    fpsMode: fpsMode as ProjectExportSettings["fpsMode"],
    fps,
    crf,
  };
}

/**
 * Validates and migrates raw parsed `mfproj.manifest.json` payloads to schemaVersion 1.
 * Rejects unknown future versions with `PROJECT_UNSUPPORTED_VERSION` and rejects unsafe paths
 * or malformed schemas before opening extracted content.
 */
export function migrateProjectManifest(raw: unknown): MfProjManifestV1 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Project manifest must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const ver = obj.schemaVersion;
  if (typeof ver !== "number" || !Number.isInteger(ver) || ver < 1) {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", `Invalid schemaVersion: ${String(ver)}`);
  }
  if (ver > MFPROJ_SCHEMA_VERSION) {
    throw new ProjectArchiveError(
      "PROJECT_UNSUPPORTED_VERSION",
      `Unsupported .mfproj schemaVersion ${ver}; this app supports schemaVersion <= ${MFPROJ_SCHEMA_VERSION}`
    );
  }

  if (typeof obj.appVersion !== "string" || !obj.appVersion.trim()) {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Missing appVersion in manifest");
  }
  if (typeof obj.projectTitle !== "string" || !obj.projectTitle.trim()) {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Missing projectTitle in manifest");
  }
  if (typeof obj.activeCompositionId !== "string" || !obj.activeCompositionId.trim()) {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Missing activeCompositionId in manifest");
  }
  if (typeof obj.createdAtIso !== "string" || typeof obj.updatedAtIso !== "string") {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Missing timestamps in manifest");
  }

  if (!Array.isArray(obj.compositions) || obj.compositions.length === 0) {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Manifest must declare at least 1 composition");
  }
  if (obj.compositions.length !== 1) {
    throw new ProjectArchiveError(
      "PROJECT_MULTIPLE_COMPOSITIONS_UNSUPPORTED",
      `Sprint 7 Studio supports 1 active composition per .mfproj; archive declares ${obj.compositions.length}`
    );
  }

  const parsedComps: ProjectCompositionRecord[] = obj.compositions.map((rawComp) => {
    if (!rawComp || typeof rawComp !== "object" || Array.isArray(rawComp)) {
      throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Invalid composition record in manifest");
    }
    const c = rawComp as Record<string, unknown>;
    if (typeof c.compositionId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(c.compositionId)) {
      throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Invalid compositionId in manifest");
    }
    if (typeof c.title !== "string" || !c.title.trim()) {
      throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Missing composition title in manifest");
    }
    if (typeof c.importKind !== "string" || !ALLOWED_IMPORT_KINDS.has(c.importKind)) {
      throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", `Invalid importKind: ${String(c.importKind)}`);
    }

    const contentRoot = assertSafePosixRelative(c.contentRoot, "contentRoot");
    if (!CONTENT_ROOT_RE.test(contentRoot)) {
      throw new ProjectArchiveError(
        "PROJECT_UNSAFE_PATH",
        `contentRoot must stay scoped under content/<id>: "${contentRoot}"`
      );
    }

    const entryFile = assertSafePosixRelative(c.entryFile, "entryFile");
    if (!/\.(?:html|htm)$/i.test(entryFile)) {
      throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", `Invalid HTML entryFile: "${entryFile}"`);
    }

    if (!c.fileSha256ByRelPath || typeof c.fileSha256ByRelPath !== "object" || Array.isArray(c.fileSha256ByRelPath)) {
      throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Missing fileSha256ByRelPath map");
    }

    const verifiedMap: Record<string, string> = {};
    const seenLower = new Set<string>();
    for (const [k, v] of Object.entries(c.fileSha256ByRelPath as Record<string, unknown>)) {
      const rel = assertSafePosixRelative(k, "fileSha256ByRelPath key");
      if (rel === MFPROJ_MANIFEST_FILENAME) {
        throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Manifest must not list itself in content hashes");
      }
      const low = rel.toLowerCase();
      if (seenLower.has(low)) {
        throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", `Duplicate case-insensitive content hash key: "${rel}"`);
      }
      seenLower.add(low);
      if (typeof v !== "string" || !/^[a-f0-9]{64}$/i.test(v)) {
        throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", `Invalid SHA-256 hex digest for "${rel}"`);
      }
      verifiedMap[rel] = v.toLowerCase();
    }

    if (!verifiedMap[entryFile]) {
      throw new ProjectArchiveError(
        "MISSING_LOCAL_ASSET",
        `Entry file "${entryFile}" is missing from manifest content hash table`
      );
    }

    return {
      compositionId: c.compositionId,
      title: c.title,
      importKind: c.importKind as ProjectCompositionRecord["importKind"],
      entryFile,
      contentRoot,
      workingCopyModified: Boolean(c.workingCopyModified),
      sourceDigestSha256:
        typeof c.sourceDigestSha256 === "string" && /^[a-f0-9]{64}$/i.test(c.sourceDigestSha256)
          ? c.sourceDigestSha256.toLowerCase()
          : null,
      fileSha256ByRelPath: verifiedMap,
      exportSettings: assertNormalizedExportSettings(c.exportSettings),
    };
  });

  if (!parsedComps.some((c) => c.compositionId === obj.activeCompositionId)) {
    throw new ProjectArchiveError(
      "PROJECT_INVALID_MANIFEST",
      `activeCompositionId "${String(obj.activeCompositionId)}" does not match any manifest composition`
    );
  }

  return {
    schemaVersion: 1,
    appVersion: obj.appVersion.trim(),
    createdAtIso: obj.createdAtIso,
    updatedAtIso: obj.updatedAtIso,
    projectTitle: obj.projectTitle.trim(),
    activeCompositionId: obj.activeCompositionId,
    compositions: parsedComps,
  };
}

function detectPotentialDynamicAssetHints(entryPath: string): string[] {
  const hints: string[] = [];
  try {
    const html = fs.readFileSync(entryPath, "utf8");
    const hasDomCreate =
      /document\.createElement\s*\(\s*["'](?:img|script|link|video|audio|source)["']\s*\)/i.test(html);
    const hasDynSrc = /\.\s*src\s*=\s*[^"'`\s;]*[+`$]/i.test(html) || /\bimport\s*\(/i.test(html);
    if (hasDomCreate || hasDynSrc) {
      hints.push(
        "Single-HTML Save packaged only statically referenced local assets; dynamically generated JS asset paths may not be portable. Use Import Folder or Import ZIP for projects with dynamic local assets."
      );
    }
  } catch {
    // Ignore read diagnostics if entry check fails separately
  }
  return hints;
}

/**
 * Collects files safely for `.mfproj` persistence:
 * - For `working_copy`, packs the isolated working copy directory recursively.
 * - For `original_file`, packs ONLY entryFile + preflight-verified local assets & stylesheets
 *   (NEVER copying unrelated files from the parent source folder on disk).
 */
export function collectCompositionContentForSave(params: {
  sourceMode: CompositionSourceMode;
  stageDir: string;
  entryFile: string;
  contentRoot: string;
  preflight: PreflightResult;
}): { files: CollectedSaveFile[]; warnings: string[] } {
  const normContentRoot = assertSafePosixRelative(params.contentRoot, "contentRoot");
  const rootLstat = fs.lstatSync(params.stageDir);
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new ProjectArchiveError("PROJECT_UNSAFE_PATH", "Stage root directory cannot be a symlink or non-directory");
  }
  const realRoot = fs.realpathSync(params.stageDir);

  let totalBytes = 0;
  const files: CollectedSaveFile[] = [];
  const seenLowerRel = new Set<string>();
  const warnings: string[] = [];

  const addContainedFile = (candidateAbsPath: string): void => {
    const lstat = fs.lstatSync(candidateAbsPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new ProjectArchiveError(
        "PROJECT_UNSAFE_PATH",
        `Refusing symbolic link or non-regular file during project save: "${candidateAbsPath}"`
      );
    }
    const realFile = fs.realpathSync(candidateAbsPath);
    const relNative = path.relative(realRoot, realFile);
    if (!relNative || relNative.startsWith("..") || path.isAbsolute(relNative)) {
      throw new ProjectArchiveError(
        "PROJECT_UNSAFE_PATH",
        `File resolves outside permitted composition root: "${candidateAbsPath}"`
      );
    }
    const relPosix = assertSafePosixRelative(relNative.replace(/\\/g, "/"), "content entry");
    const lowerRel = relPosix.toLowerCase();
    if (seenLowerRel.has(lowerRel)) {
      return;
    }
    seenLowerRel.add(lowerRel);

    if (files.length + 1 > MAX_PROJECT_FILES - 1) {
      throw new ProjectArchiveError(
        "PROJECT_CONTENT_LIMIT_EXCEEDED",
        `Composition exceeds maximum file budget (${MAX_PROJECT_FILES - 1} content files)`
      );
    }
    totalBytes += lstat.size;
    if (totalBytes > MAX_PROJECT_BYTES) {
      throw new ProjectArchiveError(
        "PROJECT_CONTENT_LIMIT_EXCEEDED",
        `Composition content exceeds maximum size budget (${MAX_PROJECT_BYTES} bytes)`
      );
    }

    const sha256 = computeFileSha256Sync(realFile);
    files.push({
      relInComp: relPosix,
      archiveRelPath: `${normContentRoot}/${relPosix}`,
      sourcePath: realFile,
      sizeBytes: lstat.size,
      sha256,
    });
  };

  if (params.sourceMode === "working_copy") {
    const walk = (dir: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isSymbolicLink()) {
          throw new ProjectArchiveError(
            "PROJECT_UNSAFE_PATH",
            `Symbolic link prohibited inside working copy: "${ent.name}"`
          );
        }
        if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile()) {
          addContainedFile(full);
        }
      }
    };
    walk(realRoot);
  } else {
    // original_file: NEVER copy unrelated files from parent host directory (e.g. Downloads/)
    const entryNorm = assertSafePosixRelative(params.entryFile, "entryFile");
    const entryAbs = path.resolve(realRoot, ...entryNorm.split("/"));
    if (!fs.existsSync(entryAbs)) {
      throw new ProjectArchiveError("MISSING_LOCAL_ASSET", `Entry HTML missing on disk: "${entryNorm}"`);
    }
    addContainedFile(entryAbs);

    for (const assetPath of params.preflight.checkedLocalAssets) {
      if (!fs.existsSync(assetPath)) {
        throw new ProjectArchiveError("MISSING_LOCAL_ASSET", `Verified local asset missing on disk: "${assetPath}"`);
      }
      addContainedFile(assetPath);
    }
    for (const sheetPath of params.preflight.checkedStylesheets) {
      if (!fs.existsSync(sheetPath)) {
        throw new ProjectArchiveError("MISSING_LOCAL_ASSET", `Verified stylesheet missing on disk: "${sheetPath}"`);
      }
      addContainedFile(sheetPath);
    }

    warnings.push(...detectPotentialDynamicAssetHints(entryAbs));
  }

  return { files, warnings };
}

/**
 * Saves the active session + export settings as an atomic, portable `.mfproj` archive
 * without modifying any original source files on disk.
 */
export async function saveProjectArchive(input: SaveProjectInput): Promise<SaveProjectOutcome> {
  const safeCompId = input.compositionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "comp_1";
  const contentRoot = `content/${safeCompId}`;
  const entryNorm = assertSafePosixRelative(input.entryFile, "entryFile");

  const collected = collectCompositionContentForSave({
    sourceMode: input.sourceMode,
    stageDir: input.stageDir,
    entryFile: entryNorm,
    contentRoot,
    preflight: input.preflight,
  });

  const fileSha256ByRelPath: Record<string, string> = {};
  for (const f of collected.files) {
    fileSha256ByRelPath[f.relInComp] = f.sha256;
  }

  if (!fileSha256ByRelPath[entryNorm]) {
    throw new ProjectArchiveError("MISSING_LOCAL_ASSET", `Entry HTML "${entryNorm}" missing from collected save payload`);
  }

  const nowIso = new Date().toISOString();
  const manifest: MfProjManifestV1 = {
    schemaVersion: 1,
    appVersion: input.appVersion,
    createdAtIso: input.createdAtIso ?? nowIso,
    updatedAtIso: nowIso,
    projectTitle: input.projectTitle.trim() || "MF Motion Project",
    activeCompositionId: safeCompId,
    compositions: [
      {
        compositionId: safeCompId,
        title: input.compositionTitle.trim() || input.projectTitle.trim() || entryNorm,
        importKind: input.importKind,
        entryFile: entryNorm,
        contentRoot,
        workingCopyModified: input.workingCopyModified,
        sourceDigestSha256: input.sourceDigestSha256,
        fileSha256ByRelPath,
        exportSettings: input.exportSettings,
      },
    ],
  };

  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  const zipEntries: ZipWriterSourceEntry[] = [
    { archiveRelPath: MFPROJ_MANIFEST_FILENAME, buffer: manifestBuf },
    ...collected.files.map((f) => ({
      archiveRelPath: f.archiveRelPath,
      sourcePath: f.sourcePath,
    })),
  ];

  const writeRes = await atomicWriteZipArchive(zipEntries, input.targetMfprojPath, input.atomicHooks);

  return {
    manifest,
    savedFileCount: collected.files.length,
    totalContentBytes: writeRes.totalUncompressedBytes,
    zipSizeBytes: writeRes.zipSizeBytes,
    warnings: collected.warnings,
  };
}

/**
 * Opens an untrusted `.mfproj` archive exclusively through `extractZipSecurely()`,
 * validates/migrates the manifest, enforces exact file-set equality + SHA-256 content
 * verification + realpath containment, and returns the isolated extracted workspace
 * ready for fresh preflight and static analysis.
 */
export async function openProjectArchive(
  mfprojPath: string,
  extractTargetDir: string
): Promise<OpenedProjectBundle> {
  const extracted = await extractZipSecurely(mfprojPath, extractTargetDir);

  try {
    const manifestPath = path.join(extracted.targetDir, MFPROJ_MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath)) {
      throw new ProjectArchiveError(
        "PROJECT_INVALID_MANIFEST",
        `Archive does not contain required "${MFPROJ_MANIFEST_FILENAME}" at root`
      );
    }

    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch {
      throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", `Corrupt JSON in "${MFPROJ_MANIFEST_FILENAME}"`);
    }

    const manifest = migrateProjectManifest(rawManifest);
    const activeComp = manifest.compositions[0];
    const expectedPrefix = `${activeComp.contentRoot}/`;

    // Build map of actual extracted content files (excluding manifest)
    const actualRelMap = new Map<string, string>();
    for (const [archiveRel, actualSha] of Object.entries(extracted.fileSha256ByRelPath)) {
      if (archiveRel === MFPROJ_MANIFEST_FILENAME) continue;
      if (!archiveRel.startsWith(expectedPrefix)) {
        throw new ProjectArchiveError(
          "PROJECT_INVALID_MANIFEST",
          `Unexpected file outside declared contentRoot "${activeComp.contentRoot}": "${archiveRel}"`
        );
      }
      const relInComp = archiveRel.slice(expectedPrefix.length);
      if (!relInComp) {
        throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", `Invalid empty path under "${activeComp.contentRoot}"`);
      }
      actualRelMap.set(relInComp, actualSha);
    }

    // Strict set equality + SHA-256 verification between manifest and extracted disk payload
    for (const [declaredRel, expectedSha] of Object.entries(activeComp.fileSha256ByRelPath)) {
      const actualSha = actualRelMap.get(declaredRel);
      if (!actualSha) {
        throw new ProjectArchiveError(
          "MISSING_LOCAL_ASSET",
          `Manifest declares content file missing from archive: "${declaredRel}"`
        );
      }
      if (actualSha !== expectedSha) {
        throw new ProjectArchiveError(
          "PROJECT_INTEGRITY_MISMATCH",
          `SHA-256 mismatch detected for "${declaredRel}" (content modified or corrupted relative to manifest)`
        );
      }
    }

    for (const actualRel of actualRelMap.keys()) {
      if (!activeComp.fileSha256ByRelPath[actualRel]) {
        throw new ProjectArchiveError(
          "PROJECT_INVALID_MANIFEST",
          `Unlisted file found inside archive content directory: "${actualRel}"`
        );
      }
    }

    const contentDirCandidate = path.join(extracted.targetDir, ...activeComp.contentRoot.split("/"));
    const lstatContent = fs.lstatSync(contentDirCandidate);
    if (lstatContent.isSymbolicLink() || !lstatContent.isDirectory()) {
      throw new ProjectArchiveError("PROJECT_UNSAFE_PATH", "Extracted contentRoot is not a valid non-symlink directory");
    }
    const realContentDir = fs.realpathSync(contentDirCandidate);
    const relContent = path.relative(extracted.targetDir, realContentDir);
    if (!relContent || relContent.startsWith("..") || path.isAbsolute(relContent)) {
      throw new ProjectArchiveError("PROJECT_UNSAFE_PATH", "Extracted contentRoot escapes session root");
    }

    // Compute clean digest of the extracted content tree
    const digestEntries: Array<[string, string]> = Object.entries(activeComp.fileSha256ByRelPath);
    const workingManifestDigest = computeManifestDigestSha256(digestEntries);

    return {
      extractedRootDir: extracted.targetDir,
      contentDir: realContentDir,
      manifest,
      activeComposition: activeComp,
      archiveSha256: extracted.zipSha256,
      sourceDigestSha256: activeComp.sourceDigestSha256 ?? workingManifestDigest,
    };
  } catch (err) {
    purgeSessionDirectorySync(extracted.targetDir);
    throw err;
  }
}
