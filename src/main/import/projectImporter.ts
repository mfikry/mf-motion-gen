import fs from "node:fs";
import path from "node:path";
import type { AssetTreeNode, AssetValidationState } from "../../shared/previewContracts.js";
import type { PreflightResult } from "../../shared/renderContracts.js";
import { PREVIEW_ASSET_MIME_MAP } from "../security/assetProtocolCore.js";
import {
  applyReadOnlyAttributeSync,
  computeFileSha256Sync,
  computeManifestDigestSha256,
  purgeSessionDirectorySync,
} from "./sessionFsUtils.js";

export const MAX_PROJECT_FILES = 1000;
export const MAX_PROJECT_BYTES = 500 * 1024 * 1024; // 500 MB

export class ProjectImportError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProjectImportError";
    this.code = code;
  }
}

export interface StagedProjectCopyResult {
  workingDir: string;
  importKind: "folder" | "zip";
  htmlCandidates: string[];
  fileCount: number;
  totalBytes: number;
  sourceSha256ByRelPath: Record<string, string>;
  manifestDigestSha256: string;
}

const RESERVED_WIN_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

function assertSafeRelativeSegments(segments: string[], originalRel: string): void {
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes(":") || /[. ]$/.test(seg)) {
      throw new ProjectImportError(
        "IMPORT_UNSAFE_PATH",
        `Unsafe relative path segment rejected during import: "${originalRel}"`
      );
    }
    if (RESERVED_WIN_RE.test(seg)) {
      throw new ProjectImportError(
        "IMPORT_WINDOWS_RESERVED_NAME",
        `Reserved Windows filename rejected: "${originalRel}"`
      );
    }
  }
}

export function discoverHtmlCandidates(rootDir: string): string[] {
  const candidates: string[] = [];
  const walk = (dir: string, prefixParts: string[]): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const relParts = [...prefixParts, ent.name];
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, relParts);
      } else if (ent.isFile() && /\.(?:html|htm)$/i.test(ent.name)) {
        candidates.push(relParts.join("/"));
      }
    }
  };
  walk(rootDir, []);

  // Prefer root-level index.html / index.htm first
  candidates.sort((a, b) => {
    const aIsRootIndex = /^index\.html?$/i.test(a) ? 0 : a.includes("/") ? 2 : 1;
    const bIsRootIndex = /^index\.html?$/i.test(b) ? 0 : b.includes("/") ? 2 : 1;
    if (aIsRootIndex !== bIsRootIndex) return aIsRootIndex - bIsRootIndex;
    return a.localeCompare(b);
  });
  return candidates;
}

/**
 * Copies a user-selected folder into an isolated working copy with best-effort read-only
 * file attributes (0o444; not an OS security ACL) without touching or writing anything into
 * the original source directory. Computes source SHA-256 hashes, enforces symlink/junction
 * rejection, case-insensitive uniqueness, and size/file limits. Zero-filesystem-access in
 * the untrusted Preview Renderer remains the primary security boundary.
 */
export function stageIsolatedFolderCopy(
  sourceFolderDir: string,
  targetWorkingDir: string
): StagedProjectCopyResult {
  if (!sourceFolderDir || !fs.existsSync(sourceFolderDir)) {
    throw new ProjectImportError("IMPORT_SOURCE_MISSING", `Selected folder does not exist: "${sourceFolderDir}"`);
  }

  const rootLstat = fs.lstatSync(sourceFolderDir);
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new ProjectImportError("IMPORT_SYMLINK_FORBIDDEN", "Root import folder cannot be a symlink or non-directory");
  }
  const canonicalSourceRoot = fs.realpathSync(sourceFolderDir);

  let fileCount = 0;
  let totalBytes = 0;
  const seenLower = new Set<string>();
  const sourceSha256ByRelPath: Record<string, string> = {};

  fs.mkdirSync(targetWorkingDir, { recursive: true });
  const canonicalTarget = fs.realpathSync(targetWorkingDir);

  try {
    const walkAndCopy = (currentSourceDir: string, relParts: string[]): void => {
      const entries = fs.readdirSync(currentSourceDir, { withFileTypes: true });
      for (const ent of entries) {
        const nextParts = [...relParts, ent.name];
        const relPosix = nextParts.join("/");
        assertSafeRelativeSegments(nextParts, relPosix);

        const lowerRel = relPosix.toLowerCase();
        if (seenLower.has(lowerRel)) {
          throw new ProjectImportError(
            "IMPORT_DUPLICATE_CASE_INSENSITIVE",
            `Duplicate case-insensitive path rejected: "${relPosix}"`
          );
        }
        seenLower.add(lowerRel);

        const srcPath = path.join(currentSourceDir, ent.name);
        const lstat = fs.lstatSync(srcPath);
        if (lstat.isSymbolicLink()) {
          throw new ProjectImportError(
            "IMPORT_SYMLINK_FORBIDDEN",
            `Symbolic links and NTFS junctions are prohibited in imported project: "${relPosix}"`
          );
        }

        const realPath = fs.realpathSync(srcPath);
        const relFromSource = path.relative(canonicalSourceRoot, realPath);
        if (!relFromSource || relFromSource.startsWith("..") || path.isAbsolute(relFromSource)) {
          throw new ProjectImportError(
            "IMPORT_CONTAINMENT_BREACH",
            `Source entry resolves outside selected folder: "${relPosix}"`
          );
        }

        const destPath = path.join(canonicalTarget, ...nextParts);

        if (lstat.isDirectory()) {
          fs.mkdirSync(destPath, { recursive: true });
          walkAndCopy(srcPath, nextParts);
        } else if (lstat.isFile()) {
          fileCount += 1;
          if (fileCount > MAX_PROJECT_FILES) {
            throw new ProjectImportError(
              "IMPORT_MAX_FILES_EXCEEDED",
              `Project exceeds maximum limit of ${MAX_PROJECT_FILES} files`
            );
          }
          totalBytes += lstat.size;
          if (totalBytes > MAX_PROJECT_BYTES) {
            throw new ProjectImportError(
              "IMPORT_MAX_BYTES_EXCEEDED",
              `Project exceeds maximum uncompressed size of ${MAX_PROJECT_BYTES} bytes`
            );
          }

          const srcSha = computeFileSha256Sync(srcPath);
          fs.copyFileSync(srcPath, destPath);
          const dstSha = computeFileSha256Sync(destPath);
          if (srcSha !== dstSha) {
            throw new ProjectImportError(
              "IMPORT_COPY_INTEGRITY_MISMATCH",
              `Integrity check failed after staging "${relPosix}"`
            );
          }
          sourceSha256ByRelPath[relPosix] = srcSha;
        }
      }
    };

    walkAndCopy(canonicalSourceRoot, []);
    const htmlCandidates = discoverHtmlCandidates(canonicalTarget);
    if (htmlCandidates.length === 0) {
      throw new ProjectImportError("IMPORT_NO_HTML_ENTRY", "No .html or .htm entry file found in selected folder");
    }

    applyReadOnlyAttributeSync(canonicalTarget);
    const manifestDigestSha256 = computeManifestDigestSha256(Object.entries(sourceSha256ByRelPath));

    return {
      workingDir: canonicalTarget,
      importKind: "folder",
      htmlCandidates,
      fileCount,
      totalBytes,
      sourceSha256ByRelPath,
      manifestDigestSha256,
    };
  } catch (err) {
    purgeSessionDirectorySync(canonicalTarget);
    throw err;
  }
}

export const DEFAULT_EXCLUDED_ASSET_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  ".cache",
  "export-stage",
  ".mf-temp",
  "dist",
  "build",
  "__pycache__",
  "$recycle.bin",
  "system volume information",
  ".vs",
  ".idea",
]);

export interface LocalAssetTreeOptions {
  maxDepth?: number;
  maxEntries?: number;
  sourceMode?: "original_file" | "working_copy";
  excludedDirNames?: ReadonlySet<string>;
}

export interface LocalAssetTreeMetrics {
  discoveredFileCount: number;
  ignoredDirectoryCount: number;
  ignoredFileCount: number;
  truncatedByLimit: boolean;
  scanDurationMs: number;
}

export function buildLocalAssetTreeWithMetrics(
  stageDir: string,
  entryFile: string,
  preflight: PreflightResult,
  hashesByRelPath?: Record<string, string>,
  options: LocalAssetTreeOptions = {}
): { nodes: AssetTreeNode[]; metrics: LocalAssetTreeMetrics } {
  const t0 = Date.now();
  const realRoot = fs.realpathSync(stageDir);
  const normEntry = entryFile.replace(/\\/g, "/");
  const verifiedSet = new Set(
    preflight.checkedLocalAssets.map((abs) => path.relative(realRoot, abs).replace(/\\/g, "/"))
  );
  const stylesheetSet = new Set(
    preflight.checkedStylesheets.map((abs) => path.relative(realRoot, abs).replace(/\\/g, "/"))
  );

  // Build required paths + ancestor prefixes so valid referenced assets are NEVER dropped by depth/exclusion bounds.
  const requiredRelSet = new Set<string>([normEntry, ...verifiedSet, ...stylesheetSet]);
  const requiredAncestorDirs = new Set<string>();
  for (const rel of requiredRelSet) {
    const segs = rel.split("/").filter(Boolean);
    for (let i = 1; i < segs.length; i++) {
      requiredAncestorDirs.add(segs.slice(0, i).join("/"));
    }
  }

  const maxDepth = options.maxDepth ?? 6;
  const maxEntries =
    options.maxEntries ?? (options.sourceMode === "working_copy" ? 1500 : 250);
  const excludedDirs = options.excludedDirNames ?? DEFAULT_EXCLUDED_ASSET_DIRS;

  let discoveredFileCount = 0;
  let ignoredDirectoryCount = 0;
  let ignoredFileCount = 0;
  let truncatedByLimit = false;
  let visitedEntries = 0;

  const walk = (dir: string, parts: string[], depth: number, referencedOnlySubtree: boolean): AssetTreeNode[] => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    } catch {
      return [];
    }

    const nodes: AssetTreeNode[] = [];
    for (const ent of entries) {
      const nextParts = [...parts, ent.name];
      const relPosix = nextParts.join("/");
      const full = path.join(dir, ent.name);
      const isRequiredFile = requiredRelSet.has(relPosix);
      const isRequiredAncestor = requiredAncestorDirs.has(relPosix);

      if (ent.isSymbolicLink()) {
        if (isRequiredFile || !referencedOnlySubtree) {
          nodes.push({
            name: ent.name,
            relativePath: relPosix,
            kind: "file",
            validationStatus: "blocked",
            diagnosticMessage: "Symbolic link / junction prohibited",
          });
        }
        continue;
      }

      if (ent.isDirectory()) {
        const dirLower = ent.name.toLowerCase();
        const isExcluded = excludedDirs.has(dirLower);
        const overDepth = depth >= maxDepth;
        const overCap = visitedEntries >= maxEntries;

        if (isExcluded || overDepth || overCap || referencedOnlySubtree) {
          if (isRequiredAncestor) {
            // Always traverse strictly along required asset ancestor paths even inside excluded/deep folders.
            if (isExcluded || overDepth || overCap) {
              ignoredDirectoryCount += 1;
            }
            const children = walk(full, nextParts, depth + 1, true);
            if (children.length > 0) {
              nodes.push({
                name: ent.name,
                relativePath: relPosix,
                kind: "directory",
                children,
              });
            }
          } else {
            ignoredDirectoryCount += 1;
            if (overCap) truncatedByLimit = true;
          }
          continue;
        }

        visitedEntries += 1;
        nodes.push({
          name: ent.name,
          relativePath: relPosix,
          kind: "directory",
          children: walk(full, nextParts, depth + 1, false),
        });
      } else if (ent.isFile()) {
        const overCap = visitedEntries >= maxEntries;
        if (!isRequiredFile && (referencedOnlySubtree || overCap)) {
          ignoredFileCount += 1;
          if (overCap) truncatedByLimit = true;
          continue;
        }

        visitedEntries += 1;
        discoveredFileCount += 1;
        let sizeBytes = 0;
        try {
          sizeBytes = fs.statSync(full).size;
        } catch {
          sizeBytes = 0;
        }
        const ext = path.extname(ent.name).toLowerCase();
        const mimeType = PREVIEW_ASSET_MIME_MAP[ext] ?? null;

        let validationStatus: AssetValidationState;
        let diagnosticMessage: string | undefined;

        if (relPosix === normEntry) {
          validationStatus = "entry";
        } else if (!mimeType) {
          validationStatus = "unsupported";
          diagnosticMessage = `Unsupported extension "${ext || "(none)"}" rejected by mf-asset://`;
        } else if (verifiedSet.has(relPosix) || stylesheetSet.has(relPosix)) {
          validationStatus = "verified";
        } else {
          validationStatus = "unused";
        }

        nodes.push({
          name: ent.name,
          relativePath: relPosix,
          kind: "file",
          extension: ext,
          mimeType,
          sizeBytes,
          validationStatus,
          diagnosticMessage,
          sha256: hashesByRelPath?.[relPosix],
        });
      }
    }
    return nodes;
  };

  const treeNodes = walk(realRoot, [], 0, false);

  if (ignoredDirectoryCount > 0 || ignoredFileCount > 0 || truncatedByLimit) {
    treeNodes.push({
      name: "Item non-referensi diabaikan",
      relativePath: "__mf_ignored_summary__",
      kind: "file",
      validationStatus: "ignored",
      diagnosticMessage:
        `Sebagian folder cache/sistem atau file yang tidak direferensikan HTML dilewati ` +
        `(${ignoredDirectoryCount} folder, ${ignoredFileCount} file${truncatedByLimit ? "; batas tampilan tercapai" : ""}). Aset HTML valid tetap dimuat.`,
    });
  }

  // Append synthetic diagnostic items for preflight-missing or blocked references so UI surfaces them cleanly
  for (const blocker of preflight.blockers) {
    const isMissing = blocker.code === "MISSING_LOCAL_ASSET" || blocker.code === "MISSING_CSS_FONT";
    treeNodes.push({
      name: blocker.reference ?? blocker.code,
      relativePath: blocker.reference ?? blocker.code,
      kind: "file",
      validationStatus: isMissing ? "missing" : "blocked",
      diagnosticMessage: `[${blocker.code}] ${blocker.message}`,
    });
  }

  return {
    nodes: treeNodes,
    metrics: {
      discoveredFileCount,
      ignoredDirectoryCount,
      ignoredFileCount,
      truncatedByLimit,
      scanDurationMs: Date.now() - t0,
    },
  };
}

/**
 * Builds a hierarchical Local Asset Tree for LeftPanel diagnostics:
 * shows directories/files, size, MIME/ext, entry indicator, verified/unused status,
 * unsupported extensions, ignored non-referenced folders, and missing/blocked preflight diagnostics.
 */
export function buildLocalAssetTree(
  stageDir: string,
  entryFile: string,
  preflight: PreflightResult,
  hashesByRelPath?: Record<string, string>,
  options?: LocalAssetTreeOptions
): AssetTreeNode[] {
  return buildLocalAssetTreeWithMetrics(stageDir, entryFile, preflight, hashesByRelPath, options).nodes;
}
