import * as acorn from "acorn";
import * as walk from "acorn-walk";
import fs from "node:fs";
import path from "node:path";
import type {
  DependencyClassification,
  DependencyScanReport,
  DependencySourceKind,
  ImportMapParseResult,
  ScannedDependencyFinding,
} from "../../shared/dependencyContracts.js";
import type { PreflightFinding } from "../../shared/renderContracts.js";
import {
  isValidWasmHeaderBytes,
  MAX_WASM_FILE_BYTES,
} from "../../shared/workerSecurityContracts.js";
import {
  cleanRefPath,
  EXTERNAL_URL_RE,
  FONT_EXT_RE,
  FONT_HOST_RE,
  resolveContainedLocalFile,
  SKIP_SCHEME_RE,
} from "./localPathContainment.js";

const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const WASM_PATH_RE = /\.wasm(?:[?#].*)?$/i;
const BLOB_OR_DATA_WASM_RE = /^(?:data:application\/wasm\b|(?:blob|data):.*\.wasm(?:[?#].*)?$)/i;

export interface ParsedCdnPackageRef {
  packageName: string;
  rawVersionSpec: string | null;
  exactVersion: string | null;
  subpath: string | null;
  host: string;
  isFontHost: boolean;
}

export interface PackagePolicyMatch {
  classification: DependencyClassification;
  packageName?: string;
  requestedVersion?: string | null;
  resolvedCatalogVersion?: string;
  resolvedSubpath?: string;
  isCspHazard?: boolean;
  isRenderParityGateRequired?: boolean;
  canResolveViaCatalog: boolean;
  canResolveViaOnDemand: boolean;
  requiresUserPackage: boolean;
  message: string;
}

function offsetToLineCol(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, Math.max(0, offset));
  const lines = before.split("\n");
  return {
    line: lines.length,
    column: (lines[lines.length - 1]?.length ?? 0) + 1,
  };
}

function maskHtmlCommentsPreserveLines(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function normalizeCdnPkgName(rawName: string): string {
  const lower = rawName.toLowerCase();
  if (lower === "three.js" || lower === "threejs") return "three";
  if (lower === "bodymovin" || lower === "lottie_web" || lower === "lottie") return "lottie-web";
  if (lower === "pixijs") return "pixi.js";
  return lower;
}

function splitPkgAndVersionFromSegment(spec: string): { pkg: string; rawVer: string | null } {
  if (spec.startsWith("@")) {
    const slashIdx = spec.indexOf("/");
    if (slashIdx === -1) return { pkg: spec, rawVer: null };
    const afterScope = spec.slice(slashIdx + 1);
    const atIdx = afterScope.indexOf("@");
    if (atIdx === -1) return { pkg: spec, rawVer: null };
    return {
      pkg: `${spec.slice(0, slashIdx)}/${afterScope.slice(0, atIdx)}`,
      rawVer: afterScope.slice(atIdx + 1) || null,
    };
  }
  const atIdx = spec.indexOf("@");
  if (atIdx === -1) return { pkg: spec, rawVer: null };
  return {
    pkg: spec.slice(0, atIdx),
    rawVer: spec.slice(atIdx + 1) || null,
  };
}

/**
 * Statically parses common CDN URLs (jsDelivr, unpkg, cdnjs, esm.sh, skypack)
 * into package name, version pin, and subpath without making any network request.
 */
export function parseCdnPackageReference(rawUrl: string): ParsedCdnPackageRef | null {
  const normalizedUrl = rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl;
  let u: URL;
  try {
    u = new URL(normalizedUrl);
  } catch {
    return null;
  }

  const host = u.hostname.toLowerCase();
  const isFontHost = FONT_HOST_RE.test(rawUrl);
  const parts = u.pathname.split("/").filter(Boolean);

  // jsDelivr: /npm/<pkg[@ver]>/<subpath...>
  if (host === "cdn.jsdelivr.net" && parts[0] === "npm" && parts[1]) {
    let idx = 1;
    let pkgSpec = parts[idx++];
    if (pkgSpec.startsWith("@") && parts[idx]) {
      pkgSpec = `${pkgSpec}/${parts[idx++]}`;
    }
    const { pkg, rawVer } = splitPkgAndVersionFromSegment(pkgSpec);
    const subpath = parts.slice(idx).join("/") || null;
    const exactVersion = rawVer && EXACT_SEMVER_RE.test(rawVer) ? rawVer : null;
    return { packageName: normalizeCdnPkgName(pkg), rawVersionSpec: rawVer, exactVersion, subpath, host, isFontHost };
  }

  // cdnjs: /ajax/libs/<lib>/<ver>/<subpath...>
  if (host === "cdnjs.cloudflare.com" && parts[0] === "ajax" && parts[1] === "libs" && parts[2] && parts[3]) {
    const pkg = normalizeCdnPkgName(parts[2]);
    const rawVer = parts[3];
    const subpath = parts.slice(4).join("/") || null;
    const exactVersion = EXACT_SEMVER_RE.test(rawVer) ? rawVer : null;
    return { packageName: pkg, rawVersionSpec: rawVer, exactVersion, subpath, host, isFontHost };
  }

  // unpkg.com or esm.sh or cdn.skypack.dev: /<pkg[@ver]>/<subpath...>
  if (host === "unpkg.com" || host === "esm.sh" || host === "cdn.skypack.dev") {
    let idx = 0;
    let pkgSpec = parts[idx++];
    if (!pkgSpec) return null;
    if (pkgSpec.startsWith("@") && parts[idx]) {
      pkgSpec = `${pkgSpec}/${parts[idx++]}`;
    }
    // Strip esm.sh query markers on package segment cleanly
    pkgSpec = pkgSpec.replace(/^[*/]+/, "");
    const { pkg, rawVer } = splitPkgAndVersionFromSegment(pkgSpec);
    const cleanVer = rawVer ? rawVer.replace(/^\^|~/, "") : null;
    const exactVersion = cleanVer && EXACT_SEMVER_RE.test(cleanVer) ? cleanVer : null;
    const subpath = parts.slice(idx).join("/") || null;
    return { packageName: normalizeCdnPkgName(pkg), rawVersionSpec: rawVer, exactVersion, subpath, host, isFontHost };
  }

  return {
    packageName: "",
    rawVersionSpec: null,
    exactVersion: null,
    subpath: u.pathname,
    host,
    isFontHost,
  };
}

function isOrbitControlsRef(text: string): boolean {
  return /OrbitControls(?:\.min)?\.m?js/i.test(text);
}

function isGltfLoaderRef(text: string): boolean {
  return /GLTFLoader(?:\.min)?\.m?js/i.test(text);
}

function isFullLottieBuildRef(subpathOrFilename: string): boolean {
  const base = subpathOrFilename.split("/").pop()?.toLowerCase() ?? "";
  return /^lottie(?:_svg|_canvas|_html)?(?:\.min)?\.js$/i.test(base);
}

/**
 * Classifies an external script / module / CDN URL against Sprint 9 final PO policies:
 * - Anime.js: bundled exact `3.2.2` and `4.5.0` (never silently substitute v3 <-> v4!)
 * - Three.js: bundled core `0.187.0`; GLTFLoader via curated resolver `0.187.0`; OrbitControls deferred
 * - Lottie-web: bundled `lottie_light` `5.13.0`; full build flags CSP eval warning
 * - PixiJS: bundled `8.23.0` (requires parity gate before Render Ready)
 * - GSAP: deferred by policy (local user-provided package only)
 */
export function classifyExternalPackageSpecifier(
  rawUrl: string,
  parsedCdn?: ParsedCdnPackageRef | null
): PackagePolicyMatch {
  const cdn = parsedCdn ?? parseCdnPackageReference(rawUrl);
  const pkg = cdn?.packageName ?? "";
  const exact = cdn?.exactVersion ?? null;
  const rawVer = cdn?.rawVersionSpec ?? null;
  const sub = cdn?.subpath ?? rawUrl;

  if (pkg === "gsap" || /(?:^|\/)gsap(?:\.min)?\.m?js/i.test(rawUrl)) {
    return {
      classification: "deferred_gsap",
      packageName: "gsap",
      requestedVersion: exact ?? rawVer,
      resolvedSubpath: sub || undefined,
      canResolveViaCatalog: false,
      canResolveViaOnDemand: false,
      requiresUserPackage: true,
      message:
        `GSAP CDN ("${rawUrl}") is deferred by PO policy. Provide your own local gsap.min.js via Attach Local Package.`,
    };
  }

  if (pkg === "animejs") {
    if (exact === "3.2.2" || exact === "4.5.0") {
      return {
        classification: "resolvable_bundled",
        packageName: "animejs",
        requestedVersion: exact,
        resolvedCatalogVersion: exact,
        resolvedSubpath: sub || (exact === "3.2.2" ? "lib/anime.min.js" : "dist/bundles/anime.umd.min.js"),
        canResolveViaCatalog: true,
        canResolveViaOnDemand: false,
        requiresUserPackage: false,
        message: `Anime.js v${exact} matches Bundled Catalog (v${exact}, exact version preserved).`,
      };
    }
    return {
      classification: "unlisted_cdn",
      packageName: "animejs",
      requestedVersion: exact ?? rawVer,
      resolvedSubpath: sub || undefined,
      canResolveViaCatalog: false,
      canResolveViaOnDemand: false,
      requiresUserPackage: true,
      message: `Anime.js reference ("${rawUrl}") uses ${rawVer ? `version "${rawVer}"` : "an unpinned version"} (Bundled Catalog pins 3.2.2 and 4.5.0 strictly without silent version substitution).`,
    };
  }

  if (pkg === "three") {
    if (isOrbitControlsRef(rawUrl) || (sub && isOrbitControlsRef(sub))) {
      return {
        classification: "unlisted_cdn",
        packageName: "three",
        requestedVersion: exact ?? rawVer,
        resolvedSubpath: sub || undefined,
        canResolveViaCatalog: false,
        canResolveViaOnDemand: false,
        requiresUserPackage: true,
        message: `Three.js OrbitControls ("${rawUrl}") is deferred out of Sprint 9 catalog scope.`,
      };
    }
    if (exact === "0.187.0") {
      if (isGltfLoaderRef(rawUrl) || (sub && isGltfLoaderRef(sub))) {
        return {
          classification: "resolvable_on_demand",
          packageName: "three",
          requestedVersion: "0.187.0",
          resolvedCatalogVersion: "0.187.0",
          resolvedSubpath: "examples/jsm/loaders/GLTFLoader.js",
          isRenderParityGateRequired: true,
          canResolveViaCatalog: false,
          canResolveViaOnDemand: true,
          requiresUserPackage: false,
          message: `Three.js GLTFLoader v0.187.0 is eligible via Curated Resolver Policy (requires explicit consent & GLB parity verification).`,
        };
      }
      if (/(?:^|\/)examples\/jsm(?:\/|$)/i.test(sub)) {
        return {
          classification: "unlisted_cdn",
          packageName: "three",
          requestedVersion: "0.187.0",
          resolvedSubpath: sub || "examples/jsm/",
          isRenderParityGateRequired: true,
          canResolveViaCatalog: false,
          canResolveViaOnDemand: false,
          requiresUserPackage: false,
          message: `Three.js addons importmap prefix ("${rawUrl}") will be updated cleanly once curated addon imports (e.g. GLTFLoader) are resolved.`,
        };
      }
      return {
        classification: "resolvable_bundled",
        packageName: "three",
        requestedVersion: "0.187.0",
        resolvedCatalogVersion: "0.187.0",
        resolvedSubpath: sub || "build/three.module.min.js",
        isRenderParityGateRequired: true,
        canResolveViaCatalog: true,
        canResolveViaOnDemand: false,
        requiresUserPackage: false,
        message: `Three.js core v0.187.0 matches Bundled Catalog (Preview/Export parity gate required for WebGL).`,
      };
    }
    return {
      classification: "unlisted_cdn",
      packageName: "three",
      requestedVersion: exact ?? rawVer,
      resolvedSubpath: sub || undefined,
      isRenderParityGateRequired: true,
      canResolveViaCatalog: false,
      canResolveViaOnDemand: false,
      requiresUserPackage: true,
      message: `Three.js reference ("${rawUrl}") does not pin exact supported catalog version 0.187.0.`,
    };
  }

  if (pkg === "lottie-web") {
    const fullBuildHazard = isFullLottieBuildRef(sub);
    if (exact === "5.13.0") {
      return {
        classification: "resolvable_bundled",
        packageName: "lottie-web",
        requestedVersion: exact,
        resolvedCatalogVersion: "5.13.0",
        resolvedSubpath: "build/player/lottie_light.min.js",
        isCspHazard: fullBuildHazard,
        canResolveViaCatalog: true,
        canResolveViaOnDemand: false,
        requiresUserPackage: false,
        message: fullBuildHazard
          ? `Full Lottie build ("${rawUrl}") contains AE expression eval/Function blocked by strict CSP without 'unsafe-eval'; Sprint 9 Bundled Catalog resolves to lottie_light.min.js v5.13.0.`
          : `Lottie-web (lottie_light) v5.13.0 matches Bundled Catalog.`,
      };
    }
    return {
      classification: "unlisted_cdn",
      packageName: "lottie-web",
      requestedVersion: exact ?? rawVer,
      resolvedSubpath: sub || undefined,
      isCspHazard: fullBuildHazard,
      canResolveViaCatalog: false,
      canResolveViaOnDemand: false,
      requiresUserPackage: true,
      message: fullBuildHazard
        ? `Lottie full build ("${rawUrl}") requires CSP warning (uses eval/new Function for expressions) and does not pin Bundled lottie-web@5.13.0.`
        : `Lottie-web reference ("${rawUrl}") does not pin exact Bundled version 5.13.0.`,
    };
  }

  if (pkg === "pixi.js") {
    const isEsmPath = Boolean(sub && /\.mjs(?:\?|#|$)/i.test(sub));
    if (isEsmPath) {
      return {
        classification: "unlisted_cdn",
        packageName: "pixi.js",
        requestedVersion: exact ?? rawVer,
        resolvedSubpath: sub || "dist/pixi.min.mjs",
        isCspHazard: true,
        isRenderParityGateRequired: true,
        canResolveViaCatalog: false,
        canResolveViaOnDemand: false,
        requiresUserPackage: false,
        message: `PixiJS ESM ("${rawUrl}") is unsupported in Sprint 9 strict-CSP runtime (no ESM unsafe-eval companion). Switch to UMD pixi.min.js for offline Preview/Export & Render Ready.`,
      };
    }
    if (exact === "8.23.0") {
      return {
        classification: "resolvable_bundled",
        packageName: "pixi.js",
        requestedVersion: exact,
        resolvedCatalogVersion: "8.23.0",
        resolvedSubpath: "dist/pixi.min.js",
        isRenderParityGateRequired: true,
        canResolveViaCatalog: true,
        canResolveViaOnDemand: false,
        requiresUserPackage: false,
        message: `PixiJS v8.23.0 (UMD) matches Bundled Catalog (Preview/Export parity gate required before Render Ready).`,
      };
    }
    return {
      classification: "unlisted_cdn",
      packageName: "pixi.js",
      requestedVersion: exact ?? rawVer,
      resolvedSubpath: sub || undefined,
      isRenderParityGateRequired: true,
      canResolveViaCatalog: false,
      canResolveViaOnDemand: false,
      requiresUserPackage: true,
      message: `PixiJS reference ("${rawUrl}") does not pin exact Bundled version 8.23.0.`,
    };
  }

  return {
    classification: "unlisted_cdn",
    packageName: pkg || undefined,
    requestedVersion: exact ?? rawVer,
    resolvedSubpath: sub || undefined,
    canResolveViaCatalog: false,
    canResolveViaOnDemand: false,
    requiresUserPackage: true,
    message: `External script/module URL ("${rawUrl}") is not in the Sprint 9 Bundled Catalog or allowlist.`,
  };
}

function getStaticStringFromAstNode(node: acorn.AnyNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0]?.value.cooked ?? node.quasis[0]?.value.raw ?? null;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = getStaticStringFromAstNode(node.left);
    const right = getStaticStringFromAstNode(node.right);
    if (left !== null && right !== null) {
      return left + right;
    }
  }
  return null;
}

function isWorkerModuleOptionsNode(argNode: acorn.AnyNode | null | undefined): boolean {
  if (!argNode || argNode.type !== "ObjectExpression") return false;
  for (const prop of argNode.properties) {
    if (prop.type !== "Property") continue;
    const keyName =
      !prop.computed && prop.key.type === "Identifier"
        ? prop.key.name
        : prop.key.type === "Literal"
          ? String(prop.key.value)
          : null;
    if (keyName === "type" && getStaticStringFromAstNode(prop.value) === "module") {
      return true;
    }
  }
  return false;
}

function isWebAssemblyMemorySharedNode(node: acorn.NewExpression): boolean {
  if (node.callee.type !== "MemberExpression") return false;
  const objOk = node.callee.object.type === "Identifier" && node.callee.object.name === "WebAssembly";
  const propName =
    !node.callee.computed && node.callee.property.type === "Identifier"
      ? node.callee.property.name
      : node.callee.computed
        ? getStaticStringFromAstNode(node.callee.property)
        : null;
  if (!objOk || propName !== "Memory") return false;
  const opt = node.arguments[0];
  if (!opt || opt.type !== "ObjectExpression") return false;
  for (const prop of opt.properties) {
    if (prop.type !== "Property") continue;
    const keyName =
      !prop.computed && prop.key.type === "Identifier"
        ? prop.key.name
        : prop.key.type === "Literal"
          ? String(prop.key.value)
          : null;
    if (keyName === "shared" && prop.value.type === "Literal" && prop.value.value === true) {
      return true;
    }
  }
  return false;
}

function resolveImportMapSpecifier(
  specifier: string,
  importMap: ImportMapParseResult
): string | null {
  if (importMap.imports[specifier]) {
    return importMap.imports[specifier];
  }
  // Exact prefix matching longest-first for trailing slash entries like "three/addons/"
  const prefixKeys = Object.keys(importMap.imports)
    .filter((k) => k.endsWith("/"))
    .sort((a, b) => b.length - a.length);
  for (const prefix of prefixKeys) {
    if (specifier.startsWith(prefix)) {
      const rest = specifier.slice(prefix.length);
      return `${importMap.imports[prefix]}${rest}`;
    }
  }
  return null;
}

function extractInlineStyleUrls(styleAttrValue: string): string[] {
  const cleaned = stripCssComments(styleAttrValue);
  const urls: string[] = [];
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(cleaned)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (val) urls.push(val);
  }
  return urls;
}

function extractCssBlockUrls(cssText: string): Array<{ raw: string; isFontContext: boolean; isStylesheet: boolean }> {
  const stripped = stripCssComments(cssText);
  const refs: Array<{ raw: string; isFontContext: boolean; isStylesheet: boolean }> = [];

  const fontFaceRanges: Array<{ start: number; end: number }> = [];
  const ffRegex = /@font-face\s*\{[\s\S]*?\}/gi;
  let ffMatch: RegExpExecArray | null;
  while ((ffMatch = ffRegex.exec(stripped)) !== null) {
    fontFaceRanges.push({ start: ffMatch.index, end: ffMatch.index + ffMatch[0].length });
  }
  const inFontFace = (idx: number): boolean =>
    fontFaceRanges.some((r) => idx >= r.start && idx <= r.end);

  const importRe = /@import\s+(?:url\(\s*["']?([^"')]+)["']?\s*\)|["']([^"']+)["'])\s*[^;]*;/gi;
  const cssWithoutImports = stripped.replace(importRe, (full, u1, u2) => {
    const val = String(u1 || u2 || "").trim();
    if (val) {
      refs.push({
        raw: val,
        isFontContext: FONT_HOST_RE.test(val) || FONT_EXT_RE.test(val),
        isStylesheet: true,
      });
    }
    return " ".repeat(full.length);
  });

  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi;
  let m: RegExpExecArray | null;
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

/**
 * Pure static AST + HTML/CSS + importmap dependency scanner.
 * NEVER executes user HTML or JavaScript.
 */
export function scanCompositionDependencies(
  stageDir: string,
  options: { entryFile?: string; rejectDynamicNetworkHints?: boolean } = {}
): DependencyScanReport {
  const entryFile = (options.entryFile ?? "index.html").replace(/\\/g, "/");
  const warnings: PreflightFinding[] = [];
  const blockers: PreflightFinding[] = [];
  const findings: ScannedDependencyFinding[] = [];
  const scannedFiles = new Set<string>();
  const localFetchTargets = new Set<string>();
  const localModuleDependencies = new Set<string>();
  const scannedJsRealPaths = new Set<string>();
  const emittedWorkerBlockerKeys = new Set<string>();
  const validatedWasmResolvedPaths = new Set<string>();

  const importMap: ImportMapParseResult = {
    present: false,
    valid: true,
    rawLine: null,
    imports: {},
    scopes: {},
  };

  let authorCspMetaDetected = false;
  let findingSeq = 0;

  const nextId = () => `dep-${++findingSeq}`;

  if (!stageDir || !fs.existsSync(stageDir)) {
    return {
      scannedAtIso: new Date().toISOString(),
      entryFile,
      scannedFiles: [],
      importMap,
      findings,
      localFetchTargets: [],
      localModuleDependencies: [],
      warnings,
      blockers,
      gsapDeferredCount: 0,
      remoteApiCount: 0,
      unresolvedDynamicCount: 0,
      cspHazardCount: 0,
      usesWebGlOrCanvasEngine: false,
      authorCspMetaDetected: false,
    };
  }

  const realStageDir = fs.realpathSync(stageDir);
  const entryResolved = resolveContainedLocalFile(realStageDir, realStageDir, entryFile);
  if (!entryResolved.ok) {
    return {
      scannedAtIso: new Date().toISOString(),
      entryFile,
      scannedFiles: [],
      importMap,
      findings,
      localFetchTargets: [],
      localModuleDependencies: [],
      warnings,
      blockers,
      gsapDeferredCount: 0,
      remoteApiCount: 0,
      unresolvedDynamicCount: 0,
      cspHazardCount: 0,
      usesWebGlOrCanvasEngine: false,
      authorCspMetaDetected: false,
    };
  }

  const entryPath = entryResolved.resolvedPath;
  const entryDir = path.dirname(entryPath);
  const entryHtml = fs.readFileSync(entryPath, "utf8");
  const maskedHtml = maskHtmlCommentsPreserveLines(entryHtml);
  scannedFiles.add(entryFile);

  const pendingJsQueue: Array<{
    absPath: string;
    relPosix: string;
    isModule: boolean;
    isWorkerContext: boolean;
  }> = [];
  const pendingCssQueue: Array<{
    absPath: string;
    relPosix: string;
  }> = [];
  const scannedCssRealPaths = new Set<string>();

  const pushWorkerPolicyBlocker = (params: {
    code:
      | "UNSUPPORTED_SHARED_WORKER"
      | "UNSUPPORTED_SERVICE_WORKER"
      | "UNSUPPORTED_BLOB_WORKER"
      | "UNRESOLVED_DYNAMIC_WORKER"
      | "UNSAFE_ASSET_PATH"
      | "EXTERNAL_NETWORK_DISALLOWED"
      | "WASM_SIZE_LIMIT_EXCEEDED"
      | "INVALID_WASM_BINARY"
      | "UNSUPPORTED_BLOB_WASM"
      | "UNSUPPORTED_WASM_SHARED_MEMORY";
    message: string;
    reference: string;
    fileRel: string;
    line: number;
    column: number;
    classification?: DependencyClassification;
    isExternal?: boolean;
    isCspHazard?: boolean;
  }): void => {
    const dedupKey = `${params.code}:${params.fileRel}:${params.line}:${params.column}:${params.reference}`;
    if (emittedWorkerBlockerKeys.has(dedupKey)) return;
    emittedWorkerBlockerKeys.add(dedupKey);
    blockers.push({
      code: params.code,
      severity: "error",
      message: params.message,
      reference: params.reference,
    });
    findings.push({
      id: nextId(),
      classification: params.classification ?? "external_remote_api",
      sourceKind: "worker",
      file: params.fileRel,
      line: params.line,
      column: params.column,
      rawSpecifier: params.reference,
      isExternal: Boolean(params.isExternal),
      isCspHazard: Boolean(params.isCspHazard),
      canResolveViaCatalog: false,
      canResolveViaOnDemand: false,
      requiresUserPackage: false,
      message: params.message,
    });
  };

  const handleWasmCheck = (
    raw: string,
    baseDir: string,
    fileRel: string,
    line: number,
    col: number,
    sourceKind: DependencySourceKind
  ): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (!WASM_PATH_RE.test(trimmed) && !BLOB_OR_DATA_WASM_RE.test(trimmed)) return false;

    if (/^mf-asset:/i.test(trimmed)) {
      return handleHardcodedMfAsset(trimmed, fileRel, line, col, sourceKind);
    }

    if (/^(?:blob:|data:)/i.test(trimmed)) {
      pushWorkerPolicyBlocker({
        code: "UNSUPPORTED_BLOB_WASM",
        message: `blob:/data: WebAssembly URL at ${fileRel}:${line} is disallowed in Phase 10C (use local .wasm file): "${raw}"`,
        reference: raw,
        fileRel,
        line,
        column: col,
        isCspHazard: true,
      });
      return true;
    }

    if (EXTERNAL_URL_RE.test(trimmed) || /^(?:wss?|ftp):/i.test(trimmed)) {
      pushWorkerPolicyBlocker({
        code: "EXTERNAL_NETWORK_DISALLOWED",
        message: `External WebAssembly (.wasm) URL is disallowed in offline runtime: "${raw}"`,
        reference: raw,
        fileRel,
        line,
        column: col,
        isExternal: true,
      });
      return true;
    }

    if (sourceKind === "worker") {
      pushWorkerPolicyBlocker({
        code: "UNSAFE_ASSET_PATH",
        message: `Dedicated Worker script must target a .js or .mjs file, not .wasm: "${raw}"`,
        reference: raw,
        fileRel,
        line,
        column: col,
      });
      return true;
    }

    const resolved = resolveContainedLocalFile(realStageDir, baseDir, trimmed);
    if (!resolved.ok) {
      if (
        !blockers.some(
          (b) => b.code === resolved.finding.code && b.reference === resolved.finding.reference
        )
      ) {
        blockers.push(resolved.finding);
      }
      return true;
    }

    const relPosix = path.relative(realStageDir, resolved.resolvedPath).replace(/\\/g, "/");
    if (validatedWasmResolvedPaths.has(resolved.resolvedPath)) {
      localFetchTargets.add(relPosix);
      return true;
    }
    validatedWasmResolvedPaths.add(resolved.resolvedPath);

    let statSize = 0;
    let headerValid = false;
    try {
      const st = fs.statSync(resolved.resolvedPath);
      statSize = st.size;
      if (statSize <= MAX_WASM_FILE_BYTES) {
        const fd = fs.openSync(resolved.resolvedPath, "r");
        try {
          const hdr = Buffer.alloc(8);
          const n = fs.readSync(fd, hdr, 0, 8, 0);
          headerValid = isValidWasmHeaderBytes(hdr.subarray(0, n));
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      headerValid = false;
    }

    if (statSize > MAX_WASM_FILE_BYTES) {
      pushWorkerPolicyBlocker({
        code: "WASM_SIZE_LIMIT_EXCEEDED",
        message: `WebAssembly binary "${relPosix}" (${statSize} bytes) exceeds Phase 10C 25 MB limit (${MAX_WASM_FILE_BYTES} bytes).`,
        reference: relPosix,
        fileRel,
        line,
        column: col,
      });
      return true;
    }

    if (!headerValid) {
      pushWorkerPolicyBlocker({
        code: "INVALID_WASM_BINARY",
        message: `WebAssembly binary "${relPosix}" failed 8-byte WASM magic/version header verification.`,
        reference: relPosix,
        fileRel,
        line,
        column: col,
        isCspHazard: true,
      });
      return true;
    }

    localFetchTargets.add(relPosix);
    findings.push({
      id: nextId(),
      classification: "local_fetch_asset",
      sourceKind,
      file: fileRel,
      line,
      column: col,
      rawSpecifier: raw,
      resolvedLocalRelPath: relPosix,
      isExternal: false,
      canResolveViaCatalog: false,
      canResolveViaOnDemand: false,
      requiresUserPackage: false,
      message: `Verified Phase 10C local single-threaded WASM binary "${relPosix}" (${statSize} bytes).`,
    });
    return true;
  };

  const handleHardcodedMfAsset = (raw: string, fileRel: string, line: number, col: number, sourceKind: DependencySourceKind): boolean => {
    if (!/^mf-asset:/i.test(raw)) return false;
    blockers.push({
      code: "HARDCODED_MF_ASSET_DISALLOWED",
      severity: "error",
      message: `Hardcoded mf-asset:// URL is prohibited in composition code (use relative paths): "${raw}"`,
      reference: raw,
    });
    findings.push({
      id: nextId(),
      classification: "external_remote_api",
      sourceKind,
      file: fileRel,
      line,
      column: col,
      rawSpecifier: raw,
      isExternal: true,
      canResolveViaCatalog: false,
      canResolveViaOnDemand: false,
      requiresUserPackage: false,
      message: `Hardcoded mf-asset:// URL is disallowed.`,
    });
    return true;
  };

  const classifyAndRecordUrlRef = (params: {
    raw: string;
    baseDir: string;
    fileRel: string;
    line: number;
    column: number;
    sourceKind: DependencySourceKind;
    isFontContext?: boolean;
    enqueueJsModule?: boolean;
    isModuleHint?: boolean;
    isWorkerContextTarget?: boolean;
    treatLocalAsFetchTarget?: boolean;
  }): void => {
    const raw = params.raw.trim();
    if (!raw) return;
    if (handleHardcodedMfAsset(raw, params.fileRel, params.line, params.column, params.sourceKind)) return;
    if (handleWasmCheck(raw, params.baseDir, params.fileRel, params.line, params.column, params.sourceKind)) return;
    if (SKIP_SCHEME_RE.test(raw)) return;

    if (EXTERNAL_URL_RE.test(raw)) {
      const isMediaOrFont =
        Boolean(params.isFontContext) ||
        FONT_HOST_RE.test(raw) ||
        FONT_EXT_RE.test(cleanRefPath(raw)) ||
        params.sourceKind === "html_media" ||
        params.sourceKind === "stylesheet" ||
        params.sourceKind === "resource_hint" ||
        params.sourceKind === "css_url" ||
        params.sourceKind === "inline_style_url";

      if (isMediaOrFont) {
        findings.push({
          id: nextId(),
          classification: "external_media_or_font",
          sourceKind: params.sourceKind,
          file: params.fileRel,
          line: params.line,
          column: params.column,
          rawSpecifier: raw,
          isExternal: true,
          canResolveViaCatalog: false,
          canResolveViaOnDemand: false,
          requiresUserPackage: false,
          message: `External font/media/stylesheet URL violates offline-first contract: "${raw}"`,
        });
        return;
      }

      if (params.sourceKind === "fetch" || params.sourceKind === "xhr" || params.sourceKind === "lottie_path") {
        const targetList = options.rejectDynamicNetworkHints ? blockers : warnings;
        targetList.push({
          code: options.rejectDynamicNetworkHints
            ? "EXTERNAL_NETWORK_DISALLOWED"
            : "DYNAMIC_NETWORK_API_WARNING",
          severity: options.rejectDynamicNetworkHints ? "error" : "warning",
          message: `External ${params.sourceKind} URL is blocked in Sprint 9 offline runtime: "${raw}"`,
          reference: raw,
        });
        findings.push({
          id: nextId(),
          classification: "external_remote_api",
          sourceKind: params.sourceKind,
          file: params.fileRel,
          line: params.line,
          column: params.column,
          rawSpecifier: raw,
          isExternal: true,
          canResolveViaCatalog: false,
          canResolveViaOnDemand: false,
          requiresUserPackage: false,
          message: `External remote API/data call ("${raw}") is blocked in Sprint 9 (planned for Sprint 10).`,
        });
        return;
      }

      const policy = classifyExternalPackageSpecifier(raw);
      const isPixiEsmContext =
        policy.packageName === "pixi.js" &&
        (params.sourceKind === "importmap" ||
          params.sourceKind === "esm_import" ||
          params.sourceKind === "dynamic_import" ||
          Boolean(params.isModuleHint) ||
          /\.mjs(?:\?|#|$)/i.test(raw));
      if (isPixiEsmContext && policy.canResolveViaCatalog) {
        policy.classification = "unlisted_cdn";
        policy.canResolveViaCatalog = false;
        policy.isCspHazard = true;
        policy.requiresUserPackage = false;
        policy.message = `PixiJS ESM ("${raw}") is unsupported in Sprint 9 strict-CSP runtime (no ESM unsafe-eval companion). Switch to UMD pixi.min.js for offline Preview/Export & Render Ready.`;
      }
      if (policy.isCspHazard) {
        warnings.push({
          code: "CSP_EVAL_DISALLOWED",
          severity: "warning",
          message: policy.message,
          reference: raw,
        });
      }
      findings.push({
        id: nextId(),
        classification: policy.classification,
        sourceKind: params.sourceKind,
        file: params.fileRel,
        line: params.line,
        column: params.column,
        rawSpecifier: raw,
        packageName: policy.packageName,
        requestedVersion: policy.requestedVersion,
        resolvedCatalogVersion: policy.resolvedCatalogVersion,
        resolvedSubpath: policy.resolvedSubpath,
        isExternal: true,
        isCspHazard: policy.isCspHazard,
        isRenderParityGateRequired: policy.isRenderParityGateRequired,
        canResolveViaCatalog: policy.canResolveViaCatalog,
        canResolveViaOnDemand: policy.canResolveViaOnDemand,
        requiresUserPackage: policy.requiresUserPackage,
        message: policy.message,
      });
      return;
    }

    // Bare ESM specifier when scanning JS module / importmap context (not starting with ./, ../, /, http)
    if (
      (params.sourceKind === "esm_import" || params.sourceKind === "dynamic_import") &&
      !/^(?:\.{0,2}\/|\/|file:)/i.test(raw)
    ) {
      const mapped = resolveImportMapSpecifier(raw, importMap);
      if (mapped) {
        classifyAndRecordUrlRef({
          ...params,
          raw: mapped,
          baseDir: entryDir, // importmap resolves relative to document URL
          sourceKind: params.sourceKind,
        });
        return;
      }

      // Unmapped bare specifier (e.g. import ... from 'three')
      const barePolicy = classifyExternalPackageSpecifier(raw, {
        packageName: normalizeCdnPkgName(raw.split("/")[0] ?? raw),
        rawVersionSpec: null,
        exactVersion: null,
        subpath: raw,
        host: "bare-specifier",
        isFontHost: false,
      });
      findings.push({
        id: nextId(),
        classification: barePolicy.classification === "deferred_gsap" ? "deferred_gsap" : "unresolved_dynamic",
        sourceKind: params.sourceKind,
        file: params.fileRel,
        line: params.line,
        column: params.column,
        rawSpecifier: raw,
        packageName: barePolicy.packageName,
        isExternal: false,
        canResolveViaCatalog: false,
        canResolveViaOnDemand: false,
        requiresUserPackage: true,
        message: `Bare module specifier "${raw}" has no <script type="importmap"> entry.`,
      });
      warnings.push({
        code: "UNRESOLVED_DYNAMIC_DEPENDENCY",
        severity: "warning",
        message: `Bare ES module specifier "${raw}" cannot resolve offline without a matching importmap.`,
        reference: raw,
      });
      return;
    }

    // Local relative file resolution with traversal / ADS / junction containment check
    const resolved = resolveContainedLocalFile(realStageDir, params.baseDir, raw);
    if (!resolved.ok) {
      if (params.treatLocalAsFetchTarget || params.enqueueJsModule) {
        blockers.push(resolved.finding);
      }
      return;
    }

    const relPosix = path.relative(realStageDir, resolved.resolvedPath).replace(/\\/g, "/");
    if (params.sourceKind === "stylesheet" && !scannedCssRealPaths.has(resolved.resolvedPath)) {
      scannedCssRealPaths.add(resolved.resolvedPath);
      pendingCssQueue.push({ absPath: resolved.resolvedPath, relPosix });
    }
    if (params.treatLocalAsFetchTarget) {
      localFetchTargets.add(relPosix);
      findings.push({
        id: nextId(),
        classification: "local_fetch_asset",
        sourceKind: params.sourceKind,
        file: params.fileRel,
        line: params.line,
        column: params.column,
        rawSpecifier: raw,
        resolvedLocalRelPath: relPosix,
        isExternal: false,
        canResolveViaCatalog: false,
        canResolveViaOnDemand: false,
        requiresUserPackage: false,
        message: `Verified local same-session fetch target "${relPosix}".`,
      });
      return;
    }

    if (params.enqueueJsModule) {
      localModuleDependencies.add(relPosix);
      const baseLower = path.basename(resolved.resolvedPath).toLowerCase();
      if (isFullLottieBuildRef(baseLower)) {
        warnings.push({
          code: "CSP_EVAL_DISALLOWED",
          severity: "warning",
          message: `Local full Lottie script "${relPosix}" includes AE expression evaluator (eval/new Function) which fails strict CSP without 'unsafe-eval'. Prefer lottie_light.min.js.`,
          reference: raw,
        });
        findings.push({
          id: nextId(),
          classification: "local_module_ref",
          sourceKind: params.sourceKind,
          file: params.fileRel,
          line: params.line,
          column: params.column,
          rawSpecifier: raw,
          resolvedLocalRelPath: relPosix,
          packageName: "lottie-web",
          isExternal: false,
          isCspHazard: true,
          canResolveViaCatalog: true,
          canResolveViaOnDemand: false,
          requiresUserPackage: false,
          message: `Local full Lottie build "${relPosix}" triggers CSP expression warning.`,
        });
      } else {
        const isWebGlHint = /(?:three|pixi)/i.test(baseLower);
        const isLocalPixiEsm =
          (/pixi(?:\.min)?\.mjs$/i.test(baseLower) ||
            (relPosix.toLowerCase().includes("pixi.js/") && baseLower.endsWith(".mjs"))) &&
          (Boolean(params.isModuleHint) ||
            params.sourceKind === "importmap" ||
            params.sourceKind === "esm_import" ||
            params.sourceKind === "dynamic_import" ||
            baseLower.endsWith(".mjs"));
        if (isLocalPixiEsm) {
          warnings.push({
            code: "CSP_EVAL_DISALLOWED",
            severity: "warning",
            message: `Local PixiJS ESM module "${relPosix}" is unsupported in Sprint 9 strict CSP (no ESM unsafe-eval companion); Render Ready is disabled. Use UMD pixi.min.js.`,
            reference: raw,
          });
        }
        findings.push({
          id: nextId(),
          classification: "local_module_ref",
          sourceKind: params.sourceKind,
          file: params.fileRel,
          line: params.line,
          column: params.column,
          rawSpecifier: raw,
          resolvedLocalRelPath: relPosix,
          packageName: isLocalPixiEsm ? "pixi.js" : undefined,
          resolvedSubpath: isLocalPixiEsm ? relPosix : undefined,
          isExternal: false,
          isCspHazard: isLocalPixiEsm,
          isRenderParityGateRequired: isWebGlHint,
          canResolveViaCatalog: false,
          canResolveViaOnDemand: false,
          requiresUserPackage: false,
          message: isLocalPixiEsm
            ? `PixiJS ESM module "${relPosix}" lacks strict-CSP companion in Sprint 9 (unsupported for Render Ready).`
            : `Verified local module/script "${relPosix}".`,
        });
      }

      const scanKey = `${resolved.resolvedPath}::${params.isWorkerContextTarget ? "worker" : "page"}`;
      if (!scannedJsRealPaths.has(scanKey) && /\.(?:mjs|js|cjs)$/i.test(resolved.resolvedPath)) {
        pendingJsQueue.push({
          absPath: resolved.resolvedPath,
          relPosix,
          isModule: Boolean(params.isModuleHint) || resolved.resolvedPath.toLowerCase().endsWith(".mjs"),
          isWorkerContext: Boolean(params.isWorkerContextTarget),
        });
      }
    }
  };

  const scanJsCodeWithAst = (
    code: string,
    baseDir: string,
    fileRel: string,
    lineOffset: number,
    isModule: boolean,
    isWorkerContext = false
  ): void => {
    let ast: acorn.Program;
    try {
      ast = acorn.parse(code, {
        ecmaVersion: "latest",
        sourceType: isModule ? "module" : "script",
        locations: true,
        allowHashBang: true,
      });
    } catch (err: unknown) {
      // If classic <script> fails only because of ESM import/export, inspect cleanly or report syntax warning
      let fallbackOk = false;
      if (!isModule) {
        try {
          ast = acorn.parse(code, {
            ecmaVersion: "latest",
            sourceType: "module",
            locations: true,
            allowHashBang: true,
          });
          fallbackOk = true;
        } catch {
          fallbackOk = false;
        }
      }
      if (!fallbackOk) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push({
          code: "UNRESOLVED_DYNAMIC_DEPENDENCY",
          severity: "warning",
          message: `Static AST parser could not parse JS in "${fileRel}" near line ${lineOffset}: ${msg}`,
          reference: fileRel,
        });
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      ast = ast!;
    }

    const absLine = (locLine?: number) => lineOffset + Math.max(0, (locLine ?? 1) - 1);
    const absCol = (locCol?: number) => (locCol ?? 0) + 1;
    const runtimeResolveBaseDir = isWorkerContext ? baseDir : entryDir;

    walk.ancestor(ast, {
      ImportDeclaration(node) {
        const spec = node.source?.value;
        if (typeof spec === "string") {
          classifyAndRecordUrlRef({
            raw: spec,
            baseDir,
            fileRel,
            line: absLine(node.loc?.start.line),
            column: absCol(node.loc?.start.column),
            sourceKind: "esm_import",
            enqueueJsModule: true,
            isModuleHint: true,
            isWorkerContextTarget: isWorkerContext,
          });
        }
      },
      ExportNamedDeclaration(node) {
        const spec = node.source?.value;
        if (typeof spec === "string") {
          classifyAndRecordUrlRef({
            raw: spec,
            baseDir,
            fileRel,
            line: absLine(node.loc?.start.line),
            column: absCol(node.loc?.start.column),
            sourceKind: "esm_import",
            enqueueJsModule: true,
            isModuleHint: true,
            isWorkerContextTarget: isWorkerContext,
          });
        }
      },
      ExportAllDeclaration(node) {
        const spec = node.source?.value;
        if (typeof spec === "string") {
          classifyAndRecordUrlRef({
            raw: spec,
            baseDir,
            fileRel,
            line: absLine(node.loc?.start.line),
            column: absCol(node.loc?.start.column),
            sourceKind: "esm_import",
            enqueueJsModule: true,
            isModuleHint: true,
            isWorkerContextTarget: isWorkerContext,
          });
        }
      },
      ImportExpression(node) {
        const line = absLine(node.loc?.start.line);
        const col = absCol(node.loc?.start.column);
        const staticSpec = getStaticStringFromAstNode(node.source);
        if (staticSpec !== null) {
          classifyAndRecordUrlRef({
            raw: staticSpec,
            baseDir,
            fileRel,
            line,
            column: col,
            sourceKind: "dynamic_import",
            enqueueJsModule: true,
            isModuleHint: true,
            isWorkerContextTarget: isWorkerContext,
          });
        } else {
          warnings.push({
            code: "UNRESOLVED_DYNAMIC_DEPENDENCY",
            severity: "warning",
            message: `Non-literal dynamic import() at ${fileRel}:${line} cannot be statically verified.`,
            reference: fileRel,
          });
          findings.push({
            id: nextId(),
            classification: "unresolved_dynamic",
            sourceKind: "dynamic_import",
            file: fileRel,
            line,
            column: col,
            rawSpecifier: "import(<dynamic>)",
            isExternal: false,
            canResolveViaCatalog: false,
            canResolveViaOnDemand: false,
            requiresUserPackage: false,
            message: `Dynamic import() expression cannot be statically proved offline.`,
          });
        }
      },
      CallExpression(node) {
        const line = absLine(node.loc?.start.line);
        const col = absCol(node.loc?.start.column);
        const callee = node.callee;

        // direct eval(...)
        if (callee.type === "Identifier" && callee.name === "eval") {
          warnings.push({
            code: "CSP_EVAL_DISALLOWED",
            severity: "warning",
            message: `Direct eval() call at ${fileRel}:${line} violates strict CSP (no 'unsafe-eval').`,
            reference: fileRel,
          });
          findings.push({
            id: nextId(),
            classification: "unresolved_dynamic",
            sourceKind: "runtime_hazard",
            file: fileRel,
            line,
            column: col,
            rawSpecifier: "eval(...)",
            isExternal: false,
            isCspHazard: true,
            canResolveViaCatalog: false,
            canResolveViaOnDemand: false,
            requiresUserPackage: false,
            message: `eval() is forbidden by CSP.`,
          });
          return;
        }

        // fetch(url, ...)
        if (callee.type === "Identifier" && callee.name === "fetch") {
          const urlArg = getStaticStringFromAstNode(node.arguments[0]);
          if (urlArg !== null) {
            classifyAndRecordUrlRef({
              raw: urlArg,
              baseDir: runtimeResolveBaseDir,
              fileRel,
              line,
              column: col,
              sourceKind: "fetch",
              treatLocalAsFetchTarget: true,
            });
          } else {
            const targetList = options.rejectDynamicNetworkHints ? blockers : warnings;
            targetList.push({
              code: "DYNAMIC_NETWORK_API_WARNING",
              severity: options.rejectDynamicNetworkHints ? "error" : "warning",
              message: `Dynamic fetch() target at ${fileRel}:${line} cannot be statically resolved offline.`,
              reference: fileRel,
            });
            findings.push({
              id: nextId(),
              classification: "unresolved_dynamic",
              sourceKind: "fetch",
              file: fileRel,
              line,
              column: col,
              rawSpecifier: "fetch(<dynamic>)",
              isExternal: false,
              canResolveViaCatalog: false,
              canResolveViaOnDemand: false,
              requiresUserPackage: false,
              message: `Dynamic fetch() URL cannot be statically verified.`,
            });
          }
          return;
        }

        // XMLHttpRequest / any <obj>.open(method, url)
        if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.property.type === "Identifier" &&
          callee.property.name === "open" &&
          node.arguments.length >= 2
        ) {
          const methodArg = getStaticStringFromAstNode(node.arguments[0]);
          if (methodArg === null || /^(GET|POST|PUT|DELETE|HEAD|PATCH|OPTIONS)$/i.test(methodArg.trim())) {
            const urlArg = getStaticStringFromAstNode(node.arguments[1]);
            if (urlArg !== null) {
              classifyAndRecordUrlRef({
                raw: urlArg,
                baseDir: runtimeResolveBaseDir,
                fileRel,
                line,
                column: col,
                sourceKind: "xhr",
                treatLocalAsFetchTarget: true,
              });
            } else {
              const targetList = options.rejectDynamicNetworkHints ? blockers : warnings;
              targetList.push({
                code: "DYNAMIC_NETWORK_API_WARNING",
                severity: options.rejectDynamicNetworkHints ? "error" : "warning",
                message: `Dynamic XMLHttpRequest.open() URL at ${fileRel}:${line} cannot be statically resolved.`,
                reference: fileRel,
              });
              findings.push({
                id: nextId(),
                classification: "unresolved_dynamic",
                sourceKind: "xhr",
                file: fileRel,
                line,
                column: col,
                rawSpecifier: "xhr.open(<dynamic>)",
                isExternal: false,
                canResolveViaCatalog: false,
                canResolveViaOnDemand: false,
                requiresUserPackage: false,
                message: `Dynamic XHR URL cannot be statically verified.`,
              });
            }
          }
          return;
        }

        // Lottie loadAnimation({ path: "..." })
        if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.property.type === "Identifier" &&
          callee.property.name === "loadAnimation" &&
          node.arguments[0]?.type === "ObjectExpression"
        ) {
          for (const prop of node.arguments[0].properties) {
            if (prop.type !== "Property") continue;
            const keyName =
              prop.key.type === "Identifier"
                ? prop.key.name
                : prop.key.type === "Literal"
                  ? String(prop.key.value)
                  : "";
            if (keyName === "path") {
              const lottiePath = getStaticStringFromAstNode(prop.value);
              if (lottiePath !== null) {
                classifyAndRecordUrlRef({
                  raw: lottiePath,
                  baseDir: entryDir,
                  fileRel,
                  line,
                  column: col,
                  sourceKind: "lottie_path",
                  treatLocalAsFetchTarget: true,
                });
              } else {
                warnings.push({
                  code: "DYNAMIC_NETWORK_API_WARNING",
                  severity: "warning",
                  message: `Dynamic Lottie animation path at ${fileRel}:${line} cannot be statically resolved.`,
                  reference: fileRel,
                });
                findings.push({
                  id: nextId(),
                  classification: "unresolved_dynamic",
                  sourceKind: "lottie_path",
                  file: fileRel,
                  line,
                  column: col,
                  rawSpecifier: "loadAnimation({ path: <dynamic> })",
                  isExternal: false,
                  canResolveViaCatalog: false,
                  canResolveViaOnDemand: false,
                  requiresUserPackage: false,
                  message: `Dynamic Lottie path cannot be statically verified.`,
                });
              }
            }
          }
          return;
        }

        // importScripts(...)
        if (callee.type === "Identifier" && callee.name === "importScripts") {
          for (const arg of node.arguments) {
            const s = getStaticStringFromAstNode(arg);
            if (s !== null) {
              const trimmed = s.trim();
              if (/^(?:blob:|data:)/i.test(trimmed)) {
                pushWorkerPolicyBlocker({
                  code: "UNSUPPORTED_BLOB_WORKER",
                  message: `blob:/data: importScripts() target at ${fileRel}:${line} is disallowed in Phase 10B: "${s}"`,
                  reference: s,
                  fileRel,
                  line,
                  column: col,
                  isCspHazard: true,
                });
                continue;
              }
              if (/^(?:wss?):/i.test(trimmed)) {
                pushWorkerPolicyBlocker({
                  code: "EXTERNAL_NETWORK_DISALLOWED",
                  message: `External importScripts() URL is disallowed in offline runtime: "${s}"`,
                  reference: s,
                  fileRel,
                  line,
                  column: col,
                  isExternal: true,
                });
                continue;
              }
              classifyAndRecordUrlRef({
                raw: s,
                baseDir,
                fileRel,
                line,
                column: col,
                sourceKind: "import_scripts",
                enqueueJsModule: true,
                isWorkerContextTarget: true,
              });
            } else if (isWorkerContext) {
              pushWorkerPolicyBlocker({
                code: "UNRESOLVED_DYNAMIC_WORKER",
                message: `Dynamic importScripts() argument inside worker at ${fileRel}:${line} cannot be statically verified.`,
                reference: `importScripts(<dynamic>)`,
                fileRel,
                line,
                column: col,
                classification: "unresolved_dynamic",
              });
            } else {
              warnings.push({
                code: "UNRESOLVED_DYNAMIC_DEPENDENCY",
                severity: "warning",
                message: `Dynamic importScripts() argument at ${fileRel}:${line} cannot be statically resolved.`,
                reference: fileRel,
              });
              findings.push({
                id: nextId(),
                classification: "unresolved_dynamic",
                sourceKind: "import_scripts",
                file: fileRel,
                line,
                column: col,
                rawSpecifier: "importScripts(<dynamic>)",
                isExternal: false,
                canResolveViaCatalog: false,
                canResolveViaOnDemand: false,
                requiresUserPackage: false,
                message: `Dynamic importScripts() cannot be statically verified.`,
              });
            }
          }
        }
      },
      MemberExpression(node) {
        const line = absLine(node.loc?.start.line);
        const col = absCol(node.loc?.start.column);
        const propName =
          !node.computed && node.property.type === "Identifier"
            ? node.property.name
            : node.computed
              ? getStaticStringFromAstNode(node.property)
              : null;

        if (propName === "SharedWorker") {
          pushWorkerPolicyBlocker({
            code: "UNSUPPORTED_SHARED_WORKER",
            message: `SharedWorker access at ${fileRel}:${line} is disabled in Phase 10B (Dedicated Local File Worker only).`,
            reference: "SharedWorker",
            fileRel,
            line,
            column: col,
            isCspHazard: true,
          });
        } else if (propName === "serviceWorker") {
          pushWorkerPolicyBlocker({
            code: "UNSUPPORTED_SERVICE_WORKER",
            message: `ServiceWorker access at ${fileRel}:${line} is disabled in Phase 10B (Dedicated Local File Worker only).`,
            reference: "navigator.serviceWorker",
            fileRel,
            line,
            column: col,
            isCspHazard: true,
          });
        } else if (propName === "SharedArrayBuffer" || propName === "Atomics") {
          pushWorkerPolicyBlocker({
            code: "UNSUPPORTED_WASM_SHARED_MEMORY",
            message: `${propName} access at ${fileRel}:${line} is disallowed in Phase 10C (single-threaded WASM only).`,
            reference: propName,
            fileRel,
            line,
            column: col,
            isCspHazard: true,
          });
        }
      },
      Identifier(node, _state, ancestors) {
        if (node.name !== "SharedWorker" && node.name !== "SharedArrayBuffer" && node.name !== "Atomics") {
          return;
        }
        const parent = ancestors[ancestors.length - 2];
        if (
          (parent?.type === "NewExpression" && parent.callee === node) ||
          (parent?.type === "MemberExpression" && !parent.computed && parent.property === node) ||
          (parent?.type === "Property" && !parent.computed && parent.key === node && !parent.shorthand)
        ) {
          return;
        }
        if (node.name === "SharedArrayBuffer" || node.name === "Atomics") {
          pushWorkerPolicyBlocker({
            code: "UNSUPPORTED_WASM_SHARED_MEMORY",
            message: `${node.name} reference at ${fileRel}:${absLine(node.loc?.start.line)} is disallowed in Phase 10C (single-threaded WASM only).`,
            reference: node.name,
            fileRel,
            line: absLine(node.loc?.start.line),
            column: absCol(node.loc?.start.column),
            isCspHazard: true,
          });
          return;
        }
        pushWorkerPolicyBlocker({
          code: "UNSUPPORTED_SHARED_WORKER",
          message: `SharedWorker reference at ${fileRel}:${absLine(node.loc?.start.line)} is disabled in Phase 10B.`,
          reference: "SharedWorker",
          fileRel,
          line: absLine(node.loc?.start.line),
          column: absCol(node.loc?.start.column),
          isCspHazard: true,
        });
      },
      NewExpression(node) {
        const line = absLine(node.loc?.start.line);
        const col = absCol(node.loc?.start.column);
        if (isWebAssemblyMemorySharedNode(node)) {
          pushWorkerPolicyBlocker({
            code: "UNSUPPORTED_WASM_SHARED_MEMORY",
            message: `Shared WebAssembly.Memory({ shared: true }) at ${fileRel}:${line} is disallowed in Phase 10C.`,
            reference: "WebAssembly.Memory({ shared: true })",
            fileRel,
            line,
            column: col,
            isCspHazard: true,
          });
          return;
        }
        if (node.callee.type !== "Identifier") return;
        const ctor = node.callee.name;

        if (ctor === "Function") {
          warnings.push({
            code: "CSP_EVAL_DISALLOWED",
            severity: "warning",
            message: `new Function() at ${fileRel}:${line} violates strict CSP (no 'unsafe-eval').`,
            reference: fileRel,
          });
          findings.push({
            id: nextId(),
            classification: "unresolved_dynamic",
            sourceKind: "runtime_hazard",
            file: fileRel,
            line,
            column: col,
            rawSpecifier: "new Function(...)",
            isExternal: false,
            isCspHazard: true,
            canResolveViaCatalog: false,
            canResolveViaOnDemand: false,
            requiresUserPackage: false,
            message: `new Function() violates strict CSP.`,
          });
          return;
        }

        if (ctor === "WebSocket" || ctor === "EventSource") {
          const rawUrl = getStaticStringFromAstNode(node.arguments[0]) ?? `${ctor}(<dynamic>)`;
          const targetList = options.rejectDynamicNetworkHints ? blockers : warnings;
          targetList.push({
            code: options.rejectDynamicNetworkHints
              ? "EXTERNAL_NETWORK_DISALLOWED"
              : "DYNAMIC_NETWORK_API_WARNING",
            severity: options.rejectDynamicNetworkHints ? "error" : "warning",
            message: `${ctor} connection is blocked in Sprint 9 offline runtime: "${rawUrl}"`,
            reference: rawUrl,
          });
          findings.push({
            id: nextId(),
            classification: "external_remote_api",
            sourceKind: "runtime_hazard",
            file: fileRel,
            line,
            column: col,
            rawSpecifier: rawUrl,
            isExternal: true,
            canResolveViaCatalog: false,
            canResolveViaOnDemand: false,
            requiresUserPackage: false,
            message: `${ctor} is blocked in Sprint 9 Offline Mode (deferred to Sprint 10).`,
          });
          return;
        }

        if (ctor === "SharedWorker") {
          const rawSharedUrl = getStaticStringFromAstNode(node.arguments[0]) ?? "new SharedWorker(<dynamic>)";
          pushWorkerPolicyBlocker({
            code: "UNSUPPORTED_SHARED_WORKER",
            message: `SharedWorker at ${fileRel}:${line} is disallowed in Phase 10B (Dedicated Local File Worker only): "${rawSharedUrl}"`,
            reference: rawSharedUrl,
            fileRel,
            line,
            column: col,
            isCspHazard: true,
          });
          return;
        }

        if (ctor === "Worker") {
          const workerUrl = getStaticStringFromAstNode(node.arguments[0]);
          if (isWorkerContext) {
            pushWorkerPolicyBlocker({
              code: "UNRESOLVED_DYNAMIC_WORKER",
              message: `Nested new Worker(...) inside worker "${fileRel}:${line}" is disallowed in Phase 10B (worker scripts enforce worker-src 'none').`,
              reference: workerUrl ?? "new Worker(<nested>)",
              fileRel,
              line,
              column: col,
              classification: "unresolved_dynamic",
              isCspHazard: true,
            });
            return;
          }

          if (workerUrl === null) {
            pushWorkerPolicyBlocker({
              code: "UNRESOLVED_DYNAMIC_WORKER",
              message: `Dynamic new Worker(...) URL at ${fileRel}:${line} cannot be statically verified.`,
              reference: "new Worker(<dynamic>)",
              fileRel,
              line,
              column: col,
              classification: "unresolved_dynamic",
            });
            return;
          }

          const trimmed = workerUrl.trim();
          if (/^(?:blob:|data:)/i.test(trimmed)) {
            pushWorkerPolicyBlocker({
              code: "UNSUPPORTED_BLOB_WORKER",
              message: `blob:/data: Worker URL at ${fileRel}:${line} is disallowed in Phase 10B: "${workerUrl}"`,
              reference: workerUrl,
              fileRel,
              line,
              column: col,
              isCspHazard: true,
            });
            return;
          }

          if (/^(?:https?|wss?):|^\/\//i.test(trimmed)) {
            pushWorkerPolicyBlocker({
              code: "EXTERNAL_NETWORK_DISALLOWED",
              message: `External Worker URL is disallowed in offline runtime: "${workerUrl}"`,
              reference: workerUrl,
              fileRel,
              line,
              column: col,
              isExternal: true,
            });
            return;
          }

          if (/^mf-asset:/i.test(trimmed)) {
            handleHardcodedMfAsset(trimmed, fileRel, line, col, "worker");
            return;
          }

          if (handleWasmCheck(trimmed, runtimeResolveBaseDir, fileRel, line, col, "worker")) {
            return;
          }

          const cleanedWorkerPath = cleanRefPath(trimmed);
          if (!/^file:/i.test(trimmed) && !/\.(?:js|mjs)$/i.test(cleanedWorkerPath)) {
            pushWorkerPolicyBlocker({
              code: "UNSAFE_ASSET_PATH",
              message: `Dedicated Worker script must target a local .js or .mjs file (unsupported extension): "${workerUrl}"`,
              reference: workerUrl,
              fileRel,
              line,
              column: col,
            });
            return;
          }

          const isModuleWorker =
            isWorkerModuleOptionsNode(node.arguments[1]) || /\.mjs$/i.test(cleanedWorkerPath);

          classifyAndRecordUrlRef({
            raw: workerUrl,
            baseDir: entryDir,
            fileRel,
            line,
            column: col,
            sourceKind: "worker",
            enqueueJsModule: true,
            isModuleHint: isModuleWorker,
            isWorkerContextTarget: true,
          });
        }
      },
      Literal(node, _state, ancestors) {
        const parent = ancestors.length >= 2 ? ancestors[ancestors.length - 2] : undefined;
        // Skip string fragments inside `+` concatenation (handled holistically by BinaryExpression below)
        // so dynamic URLs like `prefix + "/model.wasm"` are flagged as dynamic warnings, not UNSAFE_ASSET_PATH.
        if (parent && parent.type === "BinaryExpression" && parent.operator === "+") {
          return;
        }
        if (
          typeof node.value === "string" &&
          (WASM_PATH_RE.test(node.value) || BLOB_OR_DATA_WASM_RE.test(node.value))
        ) {
          handleWasmCheck(
            node.value,
            runtimeResolveBaseDir,
            fileRel,
            absLine(node.loc?.start.line),
            absCol(node.loc?.start.column),
            "runtime_hazard"
          );
        }
      },
      BinaryExpression(node, _state, ancestors) {
        if (node.operator !== "+") return;
        const parent = ancestors.length >= 2 ? ancestors[ancestors.length - 2] : undefined;
        if (parent && parent.type === "BinaryExpression" && parent.operator === "+") {
          return;
        }
        const resolved = getStaticStringFromAstNode(node);
        if (
          resolved !== null &&
          (WASM_PATH_RE.test(resolved) || BLOB_OR_DATA_WASM_RE.test(resolved))
        ) {
          handleWasmCheck(
            resolved,
            runtimeResolveBaseDir,
            fileRel,
            absLine(node.loc?.start.line),
            absCol(node.loc?.start.column),
            "runtime_hazard"
          );
        }
      },
      TemplateLiteral(node) {
        if (node.expressions.length > 0) return;
        const resolved = getStaticStringFromAstNode(node);
        if (
          resolved !== null &&
          (WASM_PATH_RE.test(resolved) || BLOB_OR_DATA_WASM_RE.test(resolved))
        ) {
          handleWasmCheck(
            resolved,
            runtimeResolveBaseDir,
            fileRel,
            absLine(node.loc?.start.line),
            absCol(node.loc?.start.column),
            "runtime_hazard"
          );
        }
      },
    });
  };

  // Detect author CSP meta tags cleanly and emit a visible preflight warning before app CSP enforcement overrides them
  const authorCspMetaRe = /<meta\b[^>]*http-equiv\s*=\s*(?:"Content-Security-Policy"|'Content-Security-Policy'|Content-Security-Policy)[^>]*>/i;
  const cspMetaMatch = authorCspMetaRe.exec(maskedHtml);
  if (cspMetaMatch) {
    authorCspMetaDetected = true;
    const pos = offsetToLineCol(entryHtml, cspMetaMatch.index);
    const weakensCsp = /unsafe-eval|\*|https?:|wss?:|data:/i.test(cspMetaMatch[0]);
    warnings.push({
      code: "AUTHOR_CSP_META_OVERRIDDEN",
      severity: "warning",
      message: weakensCsp
        ? `Conflicting or weakened author <meta http-equiv="Content-Security-Policy"> detected at ${entryFile}:${pos.line}:${pos.column}; stripped and replaced by strict MF Motion Gen Preview/Export CSP (no external network, no 'unsafe-eval').`
        : `Author <meta http-equiv="Content-Security-Policy"> detected at ${entryFile}:${pos.line}:${pos.column}; stripped and replaced by strict MF Motion Gen Preview/Export CSP.`,
      reference: cspMetaMatch[0].slice(0, 140),
    });
  }

  // Pass 1: Extract <script type="importmap"> first so module resolution has the map populated
  const scriptBlockRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const inlineJsScripts: Array<{ attrs: string; body: string; bodyOffset: number }> = [];
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = scriptBlockRe.exec(maskedHtml)) !== null) {
    const attrs = scriptMatch[1] ?? "";
    const body = scriptMatch[2] ?? "";
    const openEnd = scriptMatch.index + scriptMatch[0].indexOf(">") + 1;
    const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const scriptType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? "").trim().toLowerCase();
    const hasSrc = /\bsrc\s*=\s*/i.test(attrs);

    if (scriptType === "importmap" && !hasSrc) {
      importMap.present = true;
      const pos = offsetToLineCol(entryHtml, openEnd);
      importMap.rawLine = pos.line;
      try {
        const parsedJson = JSON.parse(body) as Record<string, unknown>;
        if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
          throw new Error("Import map JSON must be an object");
        }
        const rawImports = parsedJson.imports;
        if (rawImports && typeof rawImports === "object" && !Array.isArray(rawImports)) {
          for (const [specKey, targetVal] of Object.entries(rawImports)) {
            if (typeof targetVal === "string") {
              importMap.imports[specKey] = targetVal;
              // Trailing-slash directory prefixes (e.g. "three/addons/": "./.mf-deps/...") are
              // resolved per-import when modules import concrete files; only check external prefixes or file entries here.
              if (!specKey.endsWith("/") || EXTERNAL_URL_RE.test(targetVal)) {
                classifyAndRecordUrlRef({
                  raw: targetVal,
                  baseDir: entryDir,
                  fileRel: entryFile,
                  line: pos.line,
                  column: pos.column,
                  sourceKind: "importmap",
                  enqueueJsModule: true,
                  isModuleHint: true,
                });
              }
            }
          }
        }
        const rawScopes = parsedJson.scopes;
        if (rawScopes && typeof rawScopes === "object" && !Array.isArray(rawScopes)) {
          for (const [scopeKey, scopeVal] of Object.entries(rawScopes)) {
            if (scopeVal && typeof scopeVal === "object" && !Array.isArray(scopeVal)) {
              const scopeRec: Record<string, string> = {};
              for (const [k, v] of Object.entries(scopeVal)) {
                if (typeof v === "string") {
                  scopeRec[k] = v;
                  if (!k.endsWith("/") || EXTERNAL_URL_RE.test(v)) {
                    classifyAndRecordUrlRef({
                      raw: v,
                      baseDir: entryDir,
                      fileRel: entryFile,
                      line: pos.line,
                      column: pos.column,
                      sourceKind: "importmap",
                      enqueueJsModule: true,
                      isModuleHint: true,
                    });
                  }
                }
              }
              importMap.scopes[scopeKey] = scopeRec;
            }
          }
        }
      } catch (err: unknown) {
        importMap.valid = false;
        importMap.error = err instanceof Error ? err.message : String(err);
        blockers.push({
          code: "UNRESOLVED_DYNAMIC_DEPENDENCY",
          severity: "error",
          message: `Invalid JSON in <script type="importmap">: ${importMap.error}`,
        });
      }
    } else if (!hasSrc && body.trim() && scriptType !== "application/json" && scriptType !== "application/ld+json") {
      inlineJsScripts.push({ attrs, body, bodyOffset: openEnd });
    }
  }

  // Pass 2: Extract <script src="..."> and inline style="..." attributes + <link>/<img>/<video>/<audio>
  const tagRe = /<([a-zA-Z0-9-]+)\b([^>]*)>/g;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRe.exec(maskedHtml)) !== null) {
    const tagName = tagMatch[1].toLowerCase();
    const attrs = tagMatch[2] ?? "";
    const pos = offsetToLineCol(entryHtml, tagMatch.index);

    // Inspect inline style="..." on any element
    const inlineStyleMatch = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    if (inlineStyleMatch) {
      const styleText = inlineStyleMatch[1] ?? inlineStyleMatch[2] ?? "";
      for (const u of extractInlineStyleUrls(styleText)) {
        classifyAndRecordUrlRef({
          raw: u,
          baseDir: entryDir,
          fileRel: entryFile,
          line: pos.line,
          column: pos.column,
          sourceKind: "inline_style_url",
          isFontContext: FONT_HOST_RE.test(u) || FONT_EXT_RE.test(u),
        });
      }
    }

    if (tagName === "script") {
      const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
      const srcVal = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "").trim();
      if (srcVal) {
        const isMod = /\btype\s*=\s*["']?module["']?/i.test(attrs);
        classifyAndRecordUrlRef({
          raw: srcVal,
          baseDir: entryDir,
          fileRel: entryFile,
          line: pos.line,
          column: pos.column,
          sourceKind: "script_src",
          enqueueJsModule: true,
          isModuleHint: isMod,
        });
      }
    } else if (tagName === "link") {
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
      const hrefVal = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "").trim();
      if (hrefVal) {
        const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
        const relTokens = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? "")
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
        const isSheet = relTokens.includes("stylesheet");
        const isResourceHint =
          !isSheet &&
          (relTokens.includes("preconnect") || relTokens.includes("dns-prefetch")) &&
          !relTokens.includes("icon") &&
          !relTokens.includes("preload") &&
          !relTokens.includes("prefetch") &&
          !relTokens.includes("modulepreload");
        const isFontTag = /\bas\s*=\s*["']font["']/i.test(attrs) || FONT_HOST_RE.test(attrs);
        classifyAndRecordUrlRef({
          raw: hrefVal,
          baseDir: entryDir,
          fileRel: entryFile,
          line: pos.line,
          column: pos.column,
          sourceKind: isSheet ? "stylesheet" : isResourceHint ? "resource_hint" : "html_media",
          isFontContext: isFontTag || FONT_HOST_RE.test(hrefVal) || FONT_EXT_RE.test(hrefVal),
        });
      }
    } else if (
      tagName === "img" ||
      tagName === "video" ||
      tagName === "audio" ||
      tagName === "source" ||
      tagName === "track" ||
      tagName === "embed" ||
      tagName === "object"
    ) {
      const attrRe = /\b(src|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
      let am: RegExpExecArray | null;
        while ((am = attrRe.exec(attrs)) !== null) {
          const val = (am[2] ?? am[3] ?? am[4] ?? "").trim();
          if (val) {
            classifyAndRecordUrlRef({
              raw: val,
              baseDir: entryDir,
              fileRel: entryFile,
              line: pos.line,
              column: pos.column,
              sourceKind: "html_media",
            });
          }
        }
        const srcsetMatch = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        const srcsetRaw = (srcsetMatch?.[1] ?? srcsetMatch?.[2] ?? "").trim();
        if (srcsetRaw) {
          for (const candidate of srcsetRaw.split(",")) {
            const urlPart = candidate.trim().split(/\s+/)[0]?.trim() ?? "";
            if (urlPart) {
              classifyAndRecordUrlRef({
                raw: urlPart,
                baseDir: entryDir,
                fileRel: entryFile,
                line: pos.line,
                column: pos.column,
                sourceKind: "html_media",
              });
            }
          }
        }
    }
  }

  // Pass 3: <style> blocks
  const styleBlockRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let sbMatch: RegExpExecArray | null;
  while ((sbMatch = styleBlockRe.exec(maskedHtml)) !== null) {
    if (!sbMatch[1]) continue;
    const pos = offsetToLineCol(entryHtml, sbMatch.index);
    for (const ref of extractCssBlockUrls(sbMatch[1])) {
      classifyAndRecordUrlRef({
        raw: ref.raw,
        baseDir: entryDir,
        fileRel: entryFile,
        line: pos.line,
        column: pos.column,
        sourceKind: ref.isStylesheet ? "stylesheet" : "css_url",
        isFontContext: ref.isFontContext,
      });
    }
  }

  // Pass 4: Scan inline <script> blocks with Acorn AST
  for (const inlineScript of inlineJsScripts) {
    const pos = offsetToLineCol(entryHtml, inlineScript.bodyOffset);
    const isMod = /\btype\s*=\s*["']?module["']?/i.test(inlineScript.attrs);
    scanJsCodeWithAst(inlineScript.body, entryDir, entryFile, pos.line, isMod);
  }

  // Pass 5: Recursively scan linked local .js / .mjs / worker files (guarded by realpath)
  while (pendingJsQueue.length > 0) {
    const nextFile = pendingJsQueue.shift()!;
    const scanKey = `${nextFile.absPath}::${nextFile.isWorkerContext ? "worker" : "page"}`;
    if (scannedJsRealPaths.has(scanKey)) continue;
    scannedJsRealPaths.add(scanKey);
    scannedFiles.add(nextFile.relPosix);

    // Skip scanning known third-party vendor bundles inside .mf-deps/ or vendor names to avoid false positive eval/xhr inside library internals,
    // EXCEPT still record Lottie full build CSP hazard handled in enqueue above!
    const baseLower = path.basename(nextFile.absPath).toLowerCase();
    const isUnderMfDeps = nextFile.relPosix.startsWith(".mf-deps/") || nextFile.relPosix.includes("/.mf-deps/");
    if (
      !nextFile.isWorkerContext &&
      (isUnderMfDeps ||
        /^(?:gsap|scrolltrigger|motionpathplugin|drawsvgplugin|splittext|flip|anime|lottie(?:_light|_svg)?|three(?:\.module|\.core)?|pixi)(?:\.min)?\.m?js$/i.test(
          baseLower
        ))
    ) {
      continue;
    }

    const code = fs.readFileSync(nextFile.absPath, "utf8");
    scanJsCodeWithAst(
      code,
      path.dirname(nextFile.absPath),
      nextFile.relPosix,
      1,
      nextFile.isModule,
      nextFile.isWorkerContext
    );
  }

  // Pass 6: Recursively scan linked local .css files for nested @import / url() external assets
  while (pendingCssQueue.length > 0) {
    const nextCss = pendingCssQueue.shift()!;
    scannedFiles.add(nextCss.relPosix);
    const cssText = fs.readFileSync(nextCss.absPath, "utf8");
    const cssDir = path.dirname(nextCss.absPath);
    for (const ref of extractCssBlockUrls(cssText)) {
      classifyAndRecordUrlRef({
        raw: ref.raw,
        baseDir: cssDir,
        fileRel: nextCss.relPosix,
        line: 1,
        column: 1,
        sourceKind: ref.isStylesheet ? "stylesheet" : "css_url",
        isFontContext: ref.isFontContext,
      });
    }
  }

  let gsapDeferredCount = 0;
  let remoteApiCount = 0;
  let unresolvedDynamicCount = 0;
  let cspHazardCount = 0;
  let usesWebGlOrCanvasEngine = false;
  let hasUnsupportedPixiEsm = false;

  for (const f of findings) {
    if (f.classification === "deferred_gsap") gsapDeferredCount += 1;
    if (f.classification === "external_remote_api") remoteApiCount += 1;
    if (f.classification === "unresolved_dynamic") unresolvedDynamicCount += 1;
    if (f.isCspHazard) cspHazardCount += 1;
    if (f.isRenderParityGateRequired || f.packageName === "three" || f.packageName === "pixi.js") {
      usesWebGlOrCanvasEngine = true;
    }
    if (
      f.packageName === "pixi.js" &&
      ((f.resolvedSubpath && f.resolvedSubpath.toLowerCase().endsWith(".mjs")) ||
        /pixi(?:\.min)?\.mjs/i.test(f.rawSpecifier) ||
        f.sourceKind === "importmap" ||
        f.sourceKind === "esm_import" ||
        f.sourceKind === "dynamic_import")
    ) {
      hasUnsupportedPixiEsm = true;
    }
  }

  return {
    scannedAtIso: new Date().toISOString(),
    entryFile,
    scannedFiles: Array.from(scannedFiles),
    importMap,
    findings,
    localFetchTargets: Array.from(localFetchTargets),
    localModuleDependencies: Array.from(localModuleDependencies),
    warnings,
    blockers,
    gsapDeferredCount,
    remoteApiCount,
    unresolvedDynamicCount,
    cspHazardCount,
    usesWebGlOrCanvasEngine,
    authorCspMetaDetected,
    hasUnsupportedPixiEsm,
  };
}
