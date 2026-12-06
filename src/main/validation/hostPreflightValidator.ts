import fs from "node:fs";
import path from "node:path";
import type {
  AssetProcessingMetrics,
  PreflightFinding,
  PreflightOptions,
  PreflightResult,
} from "../../shared/renderContracts.js";
import { scanCompositionDependencies } from "./dependencyScanner.js";
import {
  EXTERNAL_URL_RE,
  FONT_EXT_RE,
  FONT_HOST_RE,
  resolveContainedLocalFile,
  SKIP_SCHEME_RE,
} from "./localPathContainment.js";

function stripCommentsFromHtml(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, "");
}

function stripCommentsFromCss(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function resolveContainedFile(
  realStageDir: string,
  baseDir: string,
  rawRef: string
): { ok: true; resolvedPath: string } | { ok: false; finding: PreflightFinding } {
  return resolveContainedLocalFile(realStageDir, baseDir, rawRef);
}

interface ExtractedRef {
  raw: string;
  isFontContext: boolean;
  isStylesheet: boolean;
}

function extractCssRefs(cssText: string): ExtractedRef[] {
  const stripped = stripCommentsFromCss(cssText);
  const refs: ExtractedRef[] = [];

  // Track @font-face blocks to distinguish font vs image url() failures accurately
  const fontFaceRanges: Array<{ start: number; end: number }> = [];
  const ffRegex = /@font-face\s*\{[\s\S]*?\}/gi;
  let ffMatch: RegExpExecArray | null;
  while ((ffMatch = ffRegex.exec(stripped)) !== null) {
    fontFaceRanges.push({ start: ffMatch.index, end: ffMatch.index + ffMatch[0].length });
  }
  const inFontFace = (idx: number): boolean =>
    fontFaceRanges.some((r) => idx >= r.start && idx <= r.end);

  const importRe = /@import\s+(?:url\(\s*["']?([^"')]+)["']?\s*\)|["']([^"']+)["'])\s*[^;]*;/gi;
  let m: RegExpExecArray | null;
  const cssWithoutImports = stripped.replace(importRe, (_full, u1, u2) => {
    const val = String(u1 || u2 || "").trim();
    if (val) {
      refs.push({
        raw: val,
        isFontContext: FONT_HOST_RE.test(val) || FONT_EXT_RE.test(val),
        isStylesheet: true,
      });
    }
    return "";
  });

  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi;
  while ((m = urlRe.exec(cssWithoutImports)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (val) {
      refs.push({
        raw: val,
        isFontContext: inFontFace(m.index) || FONT_HOST_RE.test(val) || FONT_EXT_RE.test(val),
        isStylesheet: false,
      });
    }
  }

  return refs;
}

function extractHtmlRefs(htmlText: string): { refs: ExtractedRef[]; styleBlocks: string[] } {
  const stripped = stripCommentsFromHtml(htmlText);
  const refs: ExtractedRef[] = [];
  const styleBlocks: string[] = [];

  const tagAttrRe =
    /<(script|img|video|audio|source|track|link|embed|object|iframe|div|section)\b([^>]*)>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagAttrRe.exec(stripped)) !== null) {
    const tagName = tagMatch[1].toLowerCase();
    const attrs = tagMatch[2];
    const isStylesheet =
      tagName === "link" && /\brel\s*=\s*["'][^"']*stylesheet/i.test(attrs);
    const isFontTag =
      tagName === "link" &&
      (/\bas\s*=\s*["']font["']/i.test(attrs) || FONT_HOST_RE.test(attrs));

    const attrRe = /\b(src|href|poster|data|data-composition-src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRe.exec(attrs)) !== null) {
      const val = (attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "").trim();
      if (!val) continue;
      refs.push({
        raw: val,
        isFontContext: isFontTag || FONT_HOST_RE.test(val) || FONT_EXT_RE.test(val),
        isStylesheet,
      });
    }

    const srcsetMatch = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const srcsetRaw = (srcsetMatch?.[1] ?? srcsetMatch?.[2] ?? "").trim();
    if (srcsetRaw) {
      for (const candidate of srcsetRaw.split(",")) {
        const urlPart = candidate.trim().split(/\s+/)[0]?.trim() ?? "";
        if (urlPart) {
          refs.push({
            raw: urlPart,
            isFontContext: false,
            isStylesheet: false,
          });
        }
      }
    }
  }

  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let styleMatch: RegExpExecArray | null;
  while ((styleMatch = styleRe.exec(stripped)) !== null) {
    if (styleMatch[1]) styleBlocks.push(styleMatch[1]);
  }

  return { refs, styleBlocks };
}

/**
 * Host-side static preflight validator executed BEFORE launching Worker/Chromium.
 * Enforces offline-first assets/fonts, path containment, Windows ADS rejection,
 * and catches missing local files before Producer enters Chromium capture.
 */
export function validateCompositionPreflight(
  stageDir: string,
  options: PreflightOptions = {}
): PreflightResult {
  const t0 = Date.now();
  const entryFile = options.entryFile ?? "index.html";
  const blockers: PreflightFinding[] = [];
  const warnings: PreflightFinding[] = [];
  const checkedLocalAssets = new Set<string>();
  const checkedStylesheets = new Set<string>();
  const externalReferences = new Set<string>();

  if (!stageDir || !fs.existsSync(stageDir)) {
    blockers.push({
      code: "STAGE_DIR_INVALID",
      severity: "error",
      message: `Stage directory does not exist: "${stageDir}"`,
      resolvedPath: stageDir,
    });
    return {
      ok: false,
      stageDir,
      entryPath: null,
      blockers,
      warnings,
      checkedLocalAssets: [],
      checkedStylesheets: [],
      externalReferences: [],
      elapsedMs: Date.now() - t0,
    };
  }

  const realStageDir = fs.realpathSync(stageDir);
  if (!fs.statSync(realStageDir).isDirectory()) {
    blockers.push({
      code: "STAGE_DIR_INVALID",
      severity: "error",
      message: `Stage path is not a directory: "${realStageDir}"`,
      resolvedPath: realStageDir,
    });
    return {
      ok: false,
      stageDir: realStageDir,
      entryPath: null,
      blockers,
      warnings,
      checkedLocalAssets: [],
      checkedStylesheets: [],
      externalReferences: [],
      elapsedMs: Date.now() - t0,
    };
  }

  const entryCheck = resolveContainedFile(realStageDir, realStageDir, entryFile);
  if (!entryCheck.ok) {
    const code =
      entryCheck.finding.code === "MISSING_LOCAL_ASSET"
        ? "ENTRY_FILE_MISSING"
        : entryCheck.finding.code === "WINDOWS_ADS_REJECTED"
          ? "WINDOWS_ADS_REJECTED"
          : "ENTRY_FILE_UNSAFE";
    blockers.push({ ...entryCheck.finding, code });
    return {
      ok: false,
      stageDir: realStageDir,
      entryPath: null,
      blockers,
      warnings,
      checkedLocalAssets: [],
      checkedStylesheets: [],
      externalReferences: [],
      elapsedMs: Date.now() - t0,
    };
  }

  const entryPath = entryCheck.resolvedPath;
  const entryHtml = fs.readFileSync(entryPath, "utf8");
  const { refs, styleBlocks } = extractHtmlRefs(entryHtml);

  const visitedCssFiles = new Set<string>();

  function processRef(ref: ExtractedRef, baseDir: string): void {
    const raw = ref.raw;
    if (!raw || SKIP_SCHEME_RE.test(raw)) return;

    if (EXTERNAL_URL_RE.test(raw)) {
      externalReferences.add(raw);
      if (ref.isFontContext || FONT_HOST_RE.test(raw) || FONT_EXT_RE.test(raw)) {
        blockers.push({
          code: "EXTERNAL_FONT_DISALLOWED",
          severity: "error",
          message: `External font URL violates offline-first contract: "${raw}"`,
          reference: raw,
        });
      } else {
        blockers.push({
          code: "EXTERNAL_NETWORK_DISALLOWED",
          severity: "error",
          message: `External network asset URL violates offline-first contract: "${raw}"`,
          reference: raw,
        });
      }
      return;
    }

    const res = resolveContainedFile(realStageDir, baseDir, raw);
    if (!res.ok) {
      blockers.push(res.finding);
      return;
    }

    checkedLocalAssets.add(res.resolvedPath);
    if (ref.isStylesheet && !visitedCssFiles.has(res.resolvedPath)) {
      visitedCssFiles.add(res.resolvedPath);
      checkedStylesheets.add(res.resolvedPath);
      const cssContent = fs.readFileSync(res.resolvedPath, "utf8");
      const cssDir = path.dirname(res.resolvedPath);
      for (const nested of extractCssRefs(cssContent)) {
        processRef(nested, cssDir);
      }
    }
  }

  const entryDir = path.dirname(entryPath);
  for (const r of refs) {
    processRef(r, entryDir);
  }
  for (const styleCss of styleBlocks) {
    for (const cssRef of extractCssRefs(styleCss)) {
      processRef(cssRef, entryDir);
    }
  }

  // Run AST/importmap/CSS/module static dependency scan (never executes user JS)
  const dependencyScan = scanCompositionDependencies(realStageDir, {
    entryFile,
    rejectDynamicNetworkHints: options.rejectDynamicNetworkHints,
  });

  // Include local fetch targets and transitive local module dependencies inside verified assets
  for (const relFetch of dependencyScan.localFetchTargets) {
    const absFetch = path.resolve(realStageDir, ...relFetch.split("/"));
    if (fs.existsSync(absFetch)) {
      checkedLocalAssets.add(fs.realpathSync(absFetch));
    }
  }
  for (const relMod of dependencyScan.localModuleDependencies) {
    const absMod = path.resolve(realStageDir, ...relMod.split("/"));
    if (fs.existsSync(absMod)) {
      checkedLocalAssets.add(fs.realpathSync(absMod));
    }
  }

  // Surface AST-discovered external script/importmap/inline-style/WASM/fetch findings cleanly without duplicating HTML attribute blockers
  const existingExternalSet = new Set(Array.from(externalReferences));
  for (const finding of dependencyScan.findings) {
    if (
      finding.isExternal &&
      !existingExternalSet.has(finding.rawSpecifier) &&
      (finding.sourceKind === "importmap" ||
        finding.sourceKind === "esm_import" ||
        finding.sourceKind === "dynamic_import" ||
        finding.sourceKind === "worker" ||
        finding.sourceKind === "import_scripts" ||
        finding.sourceKind === "inline_style_url")
    ) {
      externalReferences.add(finding.rawSpecifier);
      existingExternalSet.add(finding.rawSpecifier);
      blockers.push({
        code:
          finding.classification === "external_media_or_font" &&
          (FONT_HOST_RE.test(finding.rawSpecifier) || FONT_EXT_RE.test(finding.rawSpecifier))
            ? "EXTERNAL_FONT_DISALLOWED"
            : "EXTERNAL_NETWORK_DISALLOWED",
        severity: "error",
        message: finding.message,
        reference: finding.rawSpecifier,
      });
    }
  }

  for (const b of dependencyScan.blockers) {
    if (!blockers.some((existing) => existing.code === b.code && existing.reference === b.reference)) {
      blockers.push(b);
    }
  }
  for (const w of dependencyScan.warnings) {
    if (!warnings.some((existing) => existing.code === w.code && existing.message === w.message)) {
      warnings.push(w);
    }
  }

  // Phase 10D: warn transparently if materialized offline snapshots lacked upstream ACAO headers and composition uses Canvas/WebGL
  const snapshotsLockPath = path.join(realStageDir, ".mf-snapshots", "snapshots.lock.json");
  if (fs.existsSync(snapshotsLockPath)) {
    try {
      const lockRaw = JSON.parse(fs.readFileSync(snapshotsLockPath, "utf8")) as {
        records?: Array<{ sourceUrl?: string; corsStatus?: string }>;
      };
      const missingAcaoRecords = (lockRaw?.records ?? []).filter((r) => r.corsStatus === "missing_acao");
      const usesCanvasOrWebGl =
        dependencyScan.usesWebGlOrCanvasEngine || /<canvas\b|getContext\s*\(|texImage2D/i.test(entryHtml);
      if (missingAcaoRecords.length > 0 && usesCanvasOrWebGl) {
        warnings.push({
          code: "EXTERNAL_CORS_TAINT_WARNING",
          severity: "warning",
          message: `${missingAcaoRecords.length} snapshot aset eksternal tidak menyertakan header Access-Control-Allow-Origin (missing_acao) sementara komposisi menggunakan Canvas/WebGL.`,
          reference: missingAcaoRecords[0]?.sourceUrl,
        });
      }
    } catch {
      // Ignore malformed optional snapshot lock warning check
    }
  }

  const hasSeekContractHint =
    /window\.__timelines|window\.__hf|window\.timeline|renderFrame\s*\(/.test(entryHtml);
  if (!hasSeekContractHint) {
    warnings.push({
      code: "TIMELINE_CONTRACT_MISSING",
      severity: "warning",
      message:
        "No obvious window.__timelines, window.__hf, or renderFrame registration found in entry HTML.",
    });
  }

  const scanElapsedMs = Date.now() - t0;
  const assetList = Array.from(checkedLocalAssets);
  const stylesheetList = Array.from(checkedStylesheets);
  const referencedUnique = new Set<string>([entryPath, ...assetList, ...stylesheetList]);
  let largestBytes = 0;
  let largestRel: string | null = null;
  for (const abs of referencedUnique) {
    try {
      const sz = fs.statSync(abs).size;
      if (sz >= largestBytes) {
        largestBytes = sz;
        largestRel = path.relative(realStageDir, abs).replace(/\\/g, "/");
      }
    } catch {
      // Ignore stat failures
    }
  }

  const assetMetrics: AssetProcessingMetrics = {
    sourceDirSizeBytesEstimate: null,
    discoveredFileCount: referencedUnique.size,
    referencedAssetCount: assetList.length,
    scannedFileCount: referencedUnique.size,
    hashedFileCount: 0,
    stagedFileCount: 0,
    totalStagedBytes: 0,
    ignoredDirectoryCount: 0,
    ignoredFileCount: 0,
    scanDurationMs: scanElapsedMs,
    hashDurationMs: 0,
    stagingDurationMs: 0,
    largestProcessedAssetBytes: largestBytes,
    largestProcessedAssetRelPath: largestRel,
    lastCompletedStage: "preflight",
  };

  return {
    ok: blockers.length === 0,
    stageDir: realStageDir,
    entryPath,
    blockers,
    warnings,
    checkedLocalAssets: assetList,
    checkedStylesheets: stylesheetList,
    externalReferences: Array.from(externalReferences),
    dependencyScan,
    assetMetrics,
    elapsedMs: scanElapsedMs,
  };
}

/**
 * Returns deduplicated, POSIX-relative paths of ONLY the composition-owned files
 * required to preview/render/archive safely: entry HTML, preflight-verified assets,
 * stylesheets, local fetch/JS module dependencies, and any resolved `.mf-deps/` bundle.
 * Never traverses or sweeps unrelated files from parent source folders.
 */
export function collectReferencedRelativePaths(
  stageDir: string,
  entryFile: string,
  preflight: PreflightResult
): string[] {
  const realRoot = fs.realpathSync(stageDir);
  const relSet = new Set<string>();
  const seenLower = new Set<string>();

  const addRel = (relPosix: string): void => {
    const clean = relPosix.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean || clean.startsWith("..")) return;
    const low = clean.toLowerCase();
    if (seenLower.has(low)) return;
    seenLower.add(low);
    relSet.add(clean);
  };

  const addAbsIfContained = (absPath: string): void => {
    try {
      const lstat = fs.lstatSync(absPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) return;
      const realFile = fs.realpathSync(absPath);
      const rel = path.relative(realRoot, realFile).replace(/\\/g, "/");
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
      addRel(rel);
    } catch {
      // Missing/invalid file handled by preflight
    }
  };

  addRel(entryFile);
  for (const a of preflight.checkedLocalAssets) addAbsIfContained(a);
  for (const s of preflight.checkedStylesheets) addAbsIfContained(s);
  if (preflight.dependencyScan) {
    for (const f of preflight.dependencyScan.localFetchTargets) {
      addAbsIfContained(path.resolve(realRoot, ...f.split("/")));
    }
    for (const m of preflight.dependencyScan.localModuleDependencies) {
      addAbsIfContained(path.resolve(realRoot, ...m.split("/")));
    }
  }

  // Always include materialized `.mf-deps/` and `.mf-snapshots/` directories if present
  for (const folderName of [".mf-deps", ".mf-snapshots"]) {
    const specialRoot = path.join(realRoot, folderName);
    if (!fs.existsSync(specialRoot)) continue;
    try {
      if (!fs.lstatSync(specialRoot).isSymbolicLink() && fs.statSync(specialRoot).isDirectory()) {
        const walkSpecial = (dir: string): void => {
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.isSymbolicLink()) continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) walkSpecial(full);
            else if (ent.isFile()) addAbsIfContained(full);
          }
        };
        walkSpecial(specialRoot);
      }
    } catch {
      // Ignore invalid metadata directories
    }
  }

  return Array.from(relSet);
}
