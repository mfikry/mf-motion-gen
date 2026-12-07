import fs from "node:fs";
import path from "node:path";
import {
  MAX_EGRESS_SESSION_BYTES,
  SNAPSHOT_DIR_NAME,
  SNAPSHOT_LOCK_FILENAME,
  type CompositionSnapshotsLockFile,
  type ExternalDomainCandidateSummary,
  type ExternalSnapshotLockRecord,
  type ExternalSnapshotResourceType,
  type ProjectExternalAllowlistEntry,
} from "../../shared/egressContracts.js";
import { MAX_PROJECT_BYTES, MAX_PROJECT_FILES } from "../import/projectImporter.js";
import { computeBufferSha256 } from "../import/sessionFsUtils.js";
import {
  computeAllowlistDigestSha256,
  EgressPolicyError,
  evaluateUrlAgainstAllowlist,
  SessionQuotaLedger,
} from "../security/egressPolicyEngine.js";
import type { DnsLookupAllFn } from "../security/pinnedDnsResolver.js";
import { cleanRefPath } from "../validation/localPathContainment.js";
import { scanCompositionDependencies } from "../validation/dependencyScanner.js";
import {
  fetchExternalSnapshotAsset,
  type FetchExternalSnapshotOutcome,
} from "./snapshotFetcher.js";

const FONT_EXT_RE = /\.(?:woff2?|ttf|otf)(?:[?#].*)?$/i;
const FONT_HOST_RE = /(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net|fonts\.bunny\.net)/i;
const MEDIA_EXT_RE = /\.(?:mp4|webm|ogg|mp3|wav|m4a|mov)(?:[?#].*)?$/i;

export interface DiscoveredExternalPassiveRef {
  rawUrl: string;
  normalizedUrl: string;
  hostname: string;
  resourceType: ExternalSnapshotResourceType;
  sourceKind: string;
}

export function inferExternalResourceType(
  rawUrl: string,
  sourceKind: string
): ExternalSnapshotResourceType {
  const lowUrl = cleanRefPath(rawUrl).toLowerCase();
  if (sourceKind === "stylesheet") return "stylesheet";
  if (FONT_EXT_RE.test(lowUrl) || (FONT_HOST_RE.test(rawUrl) && sourceKind !== "stylesheet")) {
    return "font";
  }
  if (MEDIA_EXT_RE.test(lowUrl)) return "media";
  return "image";
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length));
}

/**
 * Extracts `@import` and `url(...)` references from CSS text and resolves them
 * cleanly against a base URL (`https://...` or local dir context).
 */
export function extractExternalCssRefs(
  cssText: string,
  baseHttpUrl: string
): Array<{ rawMatch: string; resolvedUrl: string; resourceType: ExternalSnapshotResourceType }> {
  const cleaned = stripCssComments(cssText);
  const refs: Array<{ rawMatch: string; resolvedUrl: string; resourceType: ExternalSnapshotResourceType }> = [];

  const ffRanges: Array<{ start: number; end: number }> = [];
  const ffRe = /@font-face\s*\{[\s\S]*?\}/gi;
  let ff: RegExpExecArray | null;
  while ((ff = ffRe.exec(cleaned)) !== null) {
    ffRanges.push({ start: ff.index, end: ff.index + ff[0].length });
  }
  const inFontFace = (idx: number): boolean => ffRanges.some((r) => idx >= r.start && idx <= r.end);

  const importRe = /@import\s+(?:url\(\s*["']?([^"')]+)["']?\s*\)|["']([^"']+)["'])\s*[^;]*;/gi;
  const withoutImports = cleaned.replace(importRe, (full, u1, u2) => {
    const rawMatch = String(u1 || u2 || "").trim();
    if (rawMatch && !/^(?:data:|blob:|#)/i.test(rawMatch)) {
      try {
        const resolved = new URL(rawMatch, baseHttpUrl);
        if (resolved.protocol === "https:" || resolved.protocol === "http:") {
          refs.push({
            rawMatch,
            resolvedUrl: resolved.href,
            resourceType: "stylesheet",
          });
        }
      } catch {
        // Ignore malformed CSS reference
      }
    }
    return " ".repeat(full.length);
  });

  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi;
  let um: RegExpExecArray | null;
  while ((um = urlRe.exec(withoutImports)) !== null) {
    const rawMatch = (um[1] ?? um[2] ?? um[3] ?? "").trim();
    if (!rawMatch || /^(?:data:|blob:|#)/i.test(rawMatch)) continue;
    try {
      const resolved = new URL(rawMatch, baseHttpUrl);
      if (resolved.protocol === "https:" || resolved.protocol === "http:") {
        const rt: ExternalSnapshotResourceType =
          inFontFace(um.index) || FONT_EXT_RE.test(resolved.pathname) || FONT_HOST_RE.test(resolved.href)
            ? "font"
            : MEDIA_EXT_RE.test(resolved.pathname)
              ? "media"
              : "image";
        refs.push({
          rawMatch,
          resolvedUrl: resolved.href,
          resourceType: rt,
        });
      }
    } catch {
      // Ignore invalid relative URL
    }
  }

  return refs;
}

/**
 * Discovers all external passive resource references (`stylesheet`, `font`, `image`, `media`)
 * across HTML + local CSS stylesheets without executing JS.
 */
export function discoverExternalPassiveRefs(
  stageDir: string,
  entryFile: string,
  currentAllowlist: ReadonlyArray<ProjectExternalAllowlistEntry> = []
): {
  refs: DiscoveredExternalPassiveRef[];
  candidates: ExternalDomainCandidateSummary[];
} {
  const scan = scanCompositionDependencies(stageDir, { entryFile });
  const refs: DiscoveredExternalPassiveRef[] = [];
  const seenKeys = new Set<string>();

  for (const f of scan.findings) {
    if (f.classification !== "external_media_or_font" || !f.isExternal) continue;
    if (f.sourceKind === "resource_hint") continue;
    let parsed: URL;
    try {
      parsed = new URL(f.rawSpecifier);
    } catch {
      continue;
    }
    parsed.hash = "";
    const resourceType = inferExternalResourceType(f.rawSpecifier, f.sourceKind);
    const key = `${resourceType}::${parsed.href}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    refs.push({
      rawUrl: f.rawSpecifier,
      normalizedUrl: parsed.href,
      hostname: parsed.hostname.toLowerCase(),
      resourceType,
      sourceKind: f.sourceKind,
    });
  }

  const byHost = new Map<
    string,
    {
      resourceTypes: Set<ExternalSnapshotResourceType>;
      urls: Set<string>;
      sourceKinds: Set<string>;
    }
  >();

  for (const r of refs) {
    let bucket = byHost.get(r.hostname);
    if (!bucket) {
      bucket = {
        resourceTypes: new Set(),
        urls: new Set(),
        sourceKinds: new Set(),
      };
      byHost.set(r.hostname, bucket);
    }
    bucket.resourceTypes.add(r.resourceType);
    bucket.urls.add(r.normalizedUrl);
    bucket.sourceKinds.add(r.sourceKind);
  }

  // Opsi B UX: Google Fonts stylesheets (`fonts.googleapis.com`) always serve binary font files
  // from `fonts.gstatic.com`. Surfacing the known companion host explicitly lets the user
  // approve both hosts in 1 click without hidden egress bypass.
  const googleFontsBucket = byHost.get("fonts.googleapis.com");
  if (googleFontsBucket?.resourceTypes.has("stylesheet")) {
    let gstaticBucket = byHost.get("fonts.gstatic.com");
    if (!gstaticBucket) {
      gstaticBucket = {
        resourceTypes: new Set(),
        urls: new Set(),
        sourceKinds: new Set(),
      };
      byHost.set("fonts.gstatic.com", gstaticBucket);
    }
    gstaticBucket.resourceTypes.add("font");
    gstaticBucket.sourceKinds.add("css_font_companion");
  }

  const candidates: ExternalDomainCandidateSummary[] = [...byHost.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([hostname, bucket]) => {
      const types = [...bucket.resourceTypes].sort();
      const matchedAllow = currentAllowlist.find(
        (e) => e.hostname.trim().toLowerCase() === hostname
      );
      const alreadyAllowlisted =
        Boolean(matchedAllow) &&
        types.every((t) => matchedAllow!.allowedResourceTypes.includes(t));
      return {
        hostname,
        resourceTypes: types,
        urls: [...bucket.urls],
        sourceKinds: [...bucket.sourceKinds].sort(),
        alreadyAllowlisted,
      };
    });

  return { refs, candidates };
}

function sanitizeSnapshotFilename(urlStr: string, sha256: string, ext: string): string {
  const hashPrefix = sha256.slice(0, 12);
  let stem = "asset";
  try {
    const u = new URL(urlStr);
    const base = path.posix.basename(u.pathname) || "asset";
    const stripped = base.replace(/\.[a-z0-9]+$/i, "");
    const safe = stripped.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
    if (safe) stem = safe;
  } catch {
    // fallback stem
  }
  return `${hashPrefix}-${stem}${ext}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripExternalResourceHintLinks(htmlText: string): string {
  return htmlText.replace(/<link\b([^>]*)>\s*/gi, (full, attrs: string) => {
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const relTokens = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const isHintOnly =
      !relTokens.includes("stylesheet") &&
      !relTokens.includes("icon") &&
      !relTokens.includes("preload") &&
      !relTokens.includes("prefetch") &&
      !relTokens.includes("modulepreload") &&
      (relTokens.includes("preconnect") || relTokens.includes("dns-prefetch"));
    if (!isHintOnly) return full;

    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const hrefVal = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "").trim();
    if (/^(?:https?:)?\/\//i.test(hrefVal)) {
      return "";
    }
    return full;
  });
}

function writeFileAtomicSync(targetPath: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, targetPath);
}

function readExistingSnapshotDirUsage(snapshotDir: string): { files: number; bytes: number } {
  if (!fs.existsSync(snapshotDir)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  for (const ent of fs.readdirSync(snapshotDir, { withFileTypes: true })) {
    if (!ent.isFile() || ent.isSymbolicLink()) continue;
    const st = fs.statSync(path.join(snapshotDir, ent.name));
    files += 1;
    bytes += st.size;
  }
  return { files, bytes };
}

function computeDirectoryTotals(rootDir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        files += 1;
        bytes += fs.statSync(full).size;
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return { files, bytes };
}

export interface MaterializeExternalSnapshotsParams {
  stageDir: string;
  entryFile: string;
  allowlist: ReadonlyArray<ProjectExternalAllowlistEntry>;
  strictCors?: boolean;
  maxCssDepth?: number;
  maxSessionBytes?: number;
  allowLocalHttpForTest?: boolean;
  dnsLookupAll?: DnsLookupAllFn;
  caForTest?: string | Buffer | Array<string | Buffer>;
  sharedAssetCache?: Map<string, FetchExternalSnapshotOutcome>;
  sharedQuotaLedger?: SessionQuotaLedger;
}

export interface MaterializeExternalSnapshotsOutcome {
  ok: true;
  lockFile: CompositionSnapshotsLockFile;
  rewrittenFiles: string[];
  missingAcaoUrls: string[];
  totalBytes: number;
}

/**
 * Fetches allowlisted external passive resources (`stylesheet`, `font`, `image`, `media`)
 * from HTML and nested CSS into `<stageDir>/.mf-snapshots/`, then deterministically rewrites
 * HTML and local CSS working-copy files to reference those local snapshot paths so Preview
 * and Export execute strictly offline against identical bytes.
 */
export async function materializeExternalSnapshots(
  params: MaterializeExternalSnapshotsParams
): Promise<MaterializeExternalSnapshotsOutcome> {
  const realRoot = fs.realpathSync(params.stageDir);
  const entryFilePosix = params.entryFile.replace(/\\/g, "/");
  const entryAbs = path.resolve(realRoot, ...entryFilePosix.split("/"));
  const entryHtmlDirRel = path.posix.dirname(entryFilePosix);
  const snapshotDirAbs = path.join(realRoot, SNAPSHOT_DIR_NAME);

  const { refs } = discoverExternalPassiveRefs(realRoot, entryFilePosix, params.allowlist);
  const quotaLedger =
    params.sharedQuotaLedger ?? new SessionQuotaLedger(params.maxSessionBytes ?? MAX_EGRESS_SESSION_BYTES);
  const maxCssDepth = params.maxCssDepth ?? 4;

  const existingTotals = computeDirectoryTotals(realRoot);
  const existingSnapshotUsage = readExistingSnapshotDirUsage(snapshotDirAbs);
  const baseNonSnapshotFiles = Math.max(0, existingTotals.files - existingSnapshotUsage.files);
  const baseNonSnapshotBytes = Math.max(0, existingTotals.bytes - existingSnapshotUsage.bytes);

  const fetchedByUrl = new Map<
    string,
    {
      record: ExternalSnapshotLockRecord;
      fileName: string;
      rawTextIfCss?: string;
    }
  >();

  // Map raw URL forms seen in HTML/CSS -> materialized filename inside .mf-snapshots/
  const rawRefToFileName = new Map<string, string>();
  const pendingCssTransform: Array<{ fileName: string; baseUrl: string; cssText: string }> = [];

  const ensureFetched = async (
    rawUrl: string,
    resourceType: ExternalSnapshotResourceType,
    cssDepth: number
  ): Promise<string> => {
    const parsedKey = new URL(rawUrl.trim());
    parsedKey.hash = "";
    const key = `${resourceType}::${parsedKey.href}`;
    const existing = fetchedByUrl.get(key);
    if (existing) {
      rawRefToFileName.set(rawUrl, existing.fileName);
      rawRefToFileName.set(parsedKey.href, existing.fileName);
      return existing.fileName;
    }

    let res: FetchExternalSnapshotOutcome | undefined;
    if (params.sharedAssetCache) {
      const cached = params.sharedAssetCache.get(key);
      if (cached) {
        evaluateUrlAgainstAllowlist({
          rawUrl: parsedKey.href,
          resourceType,
          allowlist: params.allowlist,
          allowLocalHttpForTest: params.allowLocalHttpForTest,
        });
        if (cached.finalUrl && cached.finalUrl !== parsedKey.href) {
          evaluateUrlAgainstAllowlist({
            rawUrl: cached.finalUrl,
            resourceType,
            allowlist: params.allowlist,
            allowLocalHttpForTest: params.allowLocalHttpForTest,
          });
        }
        if (params.strictCors && cached.corsStatus !== "acao_allowed") {
          throw new EgressPolicyError(
            "ERR_EGRESS_CORS_REQUIRED",
            `External snapshot requires CORS Access-Control-Allow-Origin header at "${parsedKey.href}".`
          );
        }
        res = cached;
      }
    }
    if (!res) {
      res = await fetchExternalSnapshotAsset({
        rawUrl: parsedKey.href,
        resourceType,
        allowlist: params.allowlist,
        quotaLedger,
        strictCors: params.strictCors,
        allowLocalHttpForTest: params.allowLocalHttpForTest,
        dnsLookupAll: params.dnsLookupAll,
        caForTest: params.caForTest,
      });
      params.sharedAssetCache?.set(key, res);
    }

    const fileName = sanitizeSnapshotFilename(res.finalUrl, res.sha256, res.suggestedExt);
    const relPath = `${SNAPSHOT_DIR_NAME}/${fileName}`;
    const record: ExternalSnapshotLockRecord = {
      sourceUrl: rawUrl,
      finalUrl: res.finalUrl,
      resolvedRelPath: relPath,
      sha256: res.sha256,
      sizeBytes: res.wireBytes,
      decompressedBytes: res.decompressedBytes,
      mimeType: res.mimeType,
      resourceType: res.resourceType,
      corsStatus: res.corsStatus,
      fetchedAtIso: new Date().toISOString(),
    };

    const rawTextIfCss = resourceType === "stylesheet" ? res.data.toString("utf8") : undefined;
    fetchedByUrl.set(key, { record, fileName, rawTextIfCss });
    rawRefToFileName.set(rawUrl, fileName);
    rawRefToFileName.set(parsedKey.href, fileName);

    if (resourceType === "stylesheet" && rawTextIfCss !== undefined) {
      if (cssDepth > maxCssDepth) {
        throw new EgressPolicyError(
          "ERR_EGRESS_REDIRECT_BLOCKED",
          `Nested CSS @import recursion exceeded max depth (${maxCssDepth}) at "${res.finalUrl}".`
        );
      }
      const nestedRefs = extractExternalCssRefs(rawTextIfCss, res.finalUrl);
      for (const nr of nestedRefs) {
        const nestedFileName = await ensureFetched(nr.resolvedUrl, nr.resourceType, cssDepth + 1);
        rawRefToFileName.set(nr.rawMatch, nestedFileName);
      }
      pendingCssTransform.push({
        fileName,
        baseUrl: res.finalUrl,
        cssText: rawTextIfCss,
      });
    } else {
      // Binary asset written immediately once checked against project file/byte limits
      const projectedCount = baseNonSnapshotFiles + fetchedByUrl.size + 1;
      const projectedBytes = baseNonSnapshotBytes + quotaLedger.getConsumedBytes();
      if (projectedCount > MAX_PROJECT_FILES || projectedBytes > MAX_PROJECT_BYTES) {
        throw new EgressPolicyError(
          "ERR_EGRESS_SESSION_QUOTA_EXCEEDED",
          `Project limits (max ${MAX_PROJECT_FILES} files / ${MAX_PROJECT_BYTES} bytes) exceeded during snapshot materialization.`
        );
      }
      writeFileAtomicSync(path.join(snapshotDirAbs, fileName), res.data);
    }

    return fileName;
  };

  // Fetch all discovered external references sequentially (predictable allowlist & quota enforcement)
  for (const r of refs) {
    await ensureFetched(r.normalizedUrl, r.resourceType, 0);
    if (r.rawUrl !== r.normalizedUrl) {
      const f = rawRefToFileName.get(r.normalizedUrl);
      if (f) rawRefToFileName.set(r.rawUrl, f);
    }
  }

  // Rewrite CSS snapshots cleanly so nested @import/url() point to sibling `./<fileName>`
  const finalRecords = new Map<string, ExternalSnapshotLockRecord>();
  for (const [, entry] of fetchedByUrl) {
    finalRecords.set(entry.fileName, entry.record);
  }

  for (const cssItem of pendingCssTransform) {
    let rewrittenCss = cssItem.cssText;
    const nested = extractExternalCssRefs(cssItem.cssText, cssItem.baseUrl);
    // Replace longer raw substrings first to avoid prefix clobbering
    const uniqueRaw = [...new Set(nested.map((n) => n.rawMatch))].sort((a, b) => b.length - a.length);
    for (const rawMatch of uniqueRaw) {
      const targetFile = rawRefToFileName.get(rawMatch) ??
        rawRefToFileName.get(new URL(rawMatch, cssItem.baseUrl).href);
      if (!targetFile) continue;
      rewrittenCss = rewrittenCss.replace(new RegExp(escapeRegExp(rawMatch), "g"), `./${targetFile}`);
    }
    const buf = Buffer.from(rewrittenCss, "utf8");
    writeFileAtomicSync(path.join(snapshotDirAbs, cssItem.fileName), buf);
    const rec = finalRecords.get(cssItem.fileName);
    if (rec) {
      rec.sha256 = computeBufferSha256(buf);
      rec.decompressedBytes = buf.length;
    }
  }

  // Write snapshots.lock.json inside .mf-snapshots/
  const allowlistDigestSha256 = computeAllowlistDigestSha256(params.allowlist);
  const lockFile: CompositionSnapshotsLockFile = {
    lockVersion: 1,
    updatedAtIso: new Date().toISOString(),
    allowlistDigestSha256,
    records: [...finalRecords.values()],
  };
  writeFileAtomicSync(
    path.join(snapshotDirAbs, SNAPSHOT_LOCK_FILENAME),
    JSON.stringify(lockFile, null, 2)
  );

  // Rewrite entry HTML and any local CSS stylesheets inside working copy
  const rewrittenFiles: string[] = [];
  const rewriteFileRefs = (absFilePath: string, relFilePosix: string): void => {
    const dirRel = path.posix.dirname(relFilePosix);
    const relPrefix =
      dirRel === "." || dirRel === ""
        ? `./${SNAPSHOT_DIR_NAME}`
        : `${path.posix.relative(dirRel, SNAPSHOT_DIR_NAME) || "."}`;

    const before = fs.readFileSync(absFilePath, "utf8");
    let after = before;
    const sortedEntries = [...rawRefToFileName.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [rawRef, snapFile] of sortedEntries) {
      if (!rawRef) continue;
      const localPath = `${relPrefix}/${snapFile}`.replace(/\\/g, "/");
      after = after.replace(new RegExp(escapeRegExp(rawRef), "g"), localPath);
    }
    if (/\.html?$/i.test(relFilePosix)) {
      after = stripExternalResourceHintLinks(after);
    }
    if (after !== before) {
      writeFileAtomicSync(absFilePath, after);
      rewrittenFiles.push(relFilePosix);
    }
  };

  rewriteFileRefs(entryAbs, entryFilePosix);

  // Also rewrite any local CSS files referenced in entry HTML directory scan
  const scan = scanCompositionDependencies(realRoot, { entryFile: entryFilePosix });
  for (const scannedRel of scan.scannedFiles) {
    if (scannedRel === entryFilePosix) continue;
    if (!scannedRel.toLowerCase().endsWith(".css")) continue;
    if (scannedRel.startsWith(`${SNAPSHOT_DIR_NAME}/`)) continue;
    const cssAbs = path.resolve(realRoot, ...scannedRel.split("/"));
    if (fs.existsSync(cssAbs)) {
      rewriteFileRefs(cssAbs, scannedRel);
    }
  }
  void entryHtmlDirRel;

  const missingAcaoUrls = lockFile.records
    .filter((r) => r.corsStatus === "missing_acao")
    .map((r) => r.sourceUrl);

  return {
    ok: true,
    lockFile,
    rewrittenFiles,
    missingAcaoUrls,
    totalBytes: quotaLedger.getConsumedBytes(),
  };
}

export function readCompositionSnapshotsLock(stageDir: string): CompositionSnapshotsLockFile | null {
  const lockPath = path.join(stageDir, SNAPSHOT_DIR_NAME, SNAPSHOT_LOCK_FILENAME);
  if (!fs.existsSync(lockPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as CompositionSnapshotsLockFile;
    if (!parsed || parsed.lockVersion !== 1 || !Array.isArray(parsed.records)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
