import type {
  CompositionDependencyStatus,
  DependencyCandidateAction,
  DependencyUxState,
  RenderReadinessStatus,
  WebGlParityEvidenceRecord,
} from "../../shared/dependencyContracts.js";
import type { CompositionSourceMode } from "../../shared/previewContracts.js";
import { MAX_PROJECT_BYTES, MAX_PROJECT_FILES } from "../import/projectImporter.js";
import type { PreflightResult } from "../../shared/renderContracts.js";
import { scanCompositionDependencies } from "../validation/dependencyScanner.js";
import { CatalogService } from "./catalogService.js";
import { MainDependencyCache, readCompositionDepsLock } from "./mainDependencyCache.js";
import { OnDemandDependencyResolver } from "./onDemandResolver.js";
import { UI_STRINGS } from "../../shared/uiStrings.js";

/**
 * Evaluates full Dependency UX States (all 12 UI states), candidate actions,
 * quota headroom, and strict Render Readiness gate for a single composition.
 */
export function buildCompositionDependencyStatus(params: {
  compositionId: string;
  stageDir: string;
  entryFile: string;
  sourceMode: CompositionSourceMode;
  preflight: PreflightResult;
  catalog: CatalogService;
  cache: MainDependencyCache;
  resolver: OnDemandDependencyResolver;
  quotaFilesUsed: number;
  quotaBytesUsed: number;
  isRenderLocked: boolean;
  parityVerifiedWebGlOrPixi: boolean;
  parityEvidence?: WebGlParityEvidenceRecord | null;
  lastParityError?: string | null;
}): CompositionDependencyStatus {
  const scan = params.preflight.dependencyScan ?? scanCompositionDependencies(params.stageDir, { entryFile: params.entryFile });
  const lockFile = readCompositionDepsLock(params.stageDir);
  const candidateActions: DependencyCandidateAction[] = [];

  for (const f of scan.findings) {
    if (!f.isExternal) continue;

    if (f.classification === "deferred_gsap") {
      candidateActions.push({
        findingId: f.id,
        packageName: "gsap",
        requestedVersion: f.requestedVersion ?? null,
        resolvedVersion: null,
        targetSubpath: null,
        resolutionChannel: "user_package_only",
        rawReference: f.rawSpecifier,
        estimatedBytes: null,
        estimatedFileCount: null,
        requiresConsent: false,
        consentReason: "GSAP is deferred by PO policy; attach a local gsap.min.js file.",
      });
      continue;
    }

    if (f.classification === "external_remote_api" || f.classification === "external_media_or_font") {
      candidateActions.push({
        findingId: f.id,
        packageName: f.packageName ?? "external",
        requestedVersion: f.requestedVersion ?? null,
        resolvedVersion: null,
        targetSubpath: null,
        resolutionChannel: "blocked",
        rawReference: f.rawSpecifier,
        estimatedBytes: null,
        estimatedFileCount: null,
        requiresConsent: false,
        consentReason: f.message,
      });
      continue;
    }

    if (f.packageName && f.resolvedCatalogVersion) {
      const bundled = params.catalog.findBundledPackage(f.packageName, f.resolvedCatalogVersion);
      if (bundled && f.canResolveViaCatalog) {
        const subset = params.catalog.selectRuntimeSubset(
          bundled,
          f.sourceKind === "importmap" || f.sourceKind === "esm_import" || f.sourceKind === "dynamic_import"
            ? "esm"
            : "auto"
        );
        const estBytes = subset.files.reduce((s, x) => s + x.sizeBytes, 0);
        candidateActions.push({
          findingId: f.id,
          packageName: bundled.packageName,
          requestedVersion: f.requestedVersion ?? bundled.version,
          resolvedVersion: bundled.version,
          targetSubpath: subset.entryFile.targetRelPath,
          resolutionChannel: "bundled_catalog",
          rawReference: f.rawSpecifier,
          estimatedBytes: estBytes,
          estimatedFileCount: subset.files.length + (lockFile ? 0 : 1),
          requiresConsent: false,
        });
        continue;
      }

      const curated = params.resolver.describeAllowlistedCandidate(
        f.packageName,
        f.resolvedCatalogVersion,
        f.resolvedSubpath
      );
      if (curated) {
        const cached = params.cache.verifyAndReadCachedFiles(
          curated.packageName,
          curated.version,
          curated.files.map((x) => x.subpath)
        );
        const estBytes = curated.files.reduce((s, x) => s + x.expectedSizeBytes, 0);
        candidateActions.push({
          findingId: f.id,
          packageName: curated.packageName,
          requestedVersion: f.requestedVersion ?? curated.version,
          resolvedVersion: curated.version,
          targetSubpath: curated.entryRelPath,
          resolutionChannel: cached.ok ? "main_cache" : "on_demand_allowlist",
          rawReference: f.rawSpecifier,
          estimatedBytes: estBytes,
          estimatedFileCount: curated.files.length + (lockFile ? 0 : 1),
          requiresConsent: !cached.ok,
          consentHost: "cdn.jsdelivr.net / unpkg.com",
          consentReason: UI_STRINGS.mainMessages.downloadCuratedSummary(
            curated.packageName,
            curated.version,
            curated.entryRelPath
          ),
        });
        continue;
      }
    }

    candidateActions.push({
      findingId: f.id,
      packageName: f.packageName ?? "custom-package",
      requestedVersion: f.requestedVersion ?? null,
      resolvedVersion: null,
      targetSubpath: null,
      resolutionChannel: "user_package_only",
      rawReference: f.rawSpecifier,
      estimatedBytes: null,
      estimatedFileCount: null,
      requiresConsent: false,
      consentReason: f.message,
    });
  }

  const uxStates = new Set<DependencyUxState>();
  const hasAnyResolvable = candidateActions.some(
    (c) =>
      c.resolutionChannel === "bundled_catalog" ||
      c.resolutionChannel === "main_cache" ||
      c.resolutionChannel === "on_demand_allowlist" ||
      c.resolutionChannel === "user_package_only"
  );

  if (params.isRenderLocked) uxStates.add("active_render_queue_lock");
  if (params.sourceMode === "original_file" && hasAnyResolvable) {
    uxStates.add("original_file_resolve_requires_promotion");
  }
  if (candidateActions.some((c) => c.resolutionChannel === "bundled_catalog")) {
    uxStates.add("bundled_catalog_available");
  }
  if (candidateActions.some((c) => c.resolutionChannel === "main_cache")) {
    uxStates.add("cached_dependency_available");
  }
  if (candidateActions.some((c) => c.resolutionChannel === "on_demand_allowlist")) {
    uxStates.add("on_demand_download_requires_approval");
  }
  if (scan.gsapDeferredCount > 0) uxStates.add("gsap_deferred_by_policy");
  if (candidateActions.some((c) => c.resolutionChannel === "user_package_only" && c.packageName !== "gsap")) {
    uxStates.add("unknown_or_unlisted_dependency");
  }
  if (scan.localFetchTargets.length > 0 && params.preflight.ok) {
    uxStates.add("local_json_fetch_verified");
  }
  if (scan.cspHazardCount > 0 || scan.usesWebGlOrCanvasEngine || scan.unresolvedDynamicCount > 0 || scan.authorCspMetaDetected || scan.hasUnsupportedPixiEsm) {
    uxStates.add("csp_or_runtime_compatibility_warning");
  }
  if (
    params.quotaFilesUsed >= Math.floor((MAX_PROJECT_FILES - 1) * 0.85) ||
    params.quotaBytesUsed >= Math.floor(MAX_PROJECT_BYTES * 0.85)
  ) {
    uxStates.add("project_quota_warning");
  }
  if (lockFile && lockFile.dependencies.length > 0 && params.preflight.ok) {
    uxStates.add("portable_mfproj_verified");
  }
  if (params.preflight.ok && candidateActions.length === 0) {
    uxStates.add("pure_offline_ready");
  }

  let renderReadiness: RenderReadinessStatus = "render_ready";
  let parityNote: string = UI_STRINGS.deps.parityNotes.offlineVerified;

  if (!params.preflight.ok) {
    renderReadiness = "blocked";
    parityNote = params.preflight.blockers[0]?.message ?? UI_STRINGS.deps.parityNotes.blockedDefault;
  } else if (scan.hasUnsupportedPixiEsm) {
    renderReadiness = "unsupported_for_export";
    parityNote = UI_STRINGS.deps.parityNotes.pixiEsmUnsupported;
  } else if (scan.usesWebGlOrCanvasEngine && !params.parityVerifiedWebGlOrPixi) {
    renderReadiness = "preview_available_export_not_verified";
    parityNote = UI_STRINGS.deps.parityNotes.webglParityRequired;
  }

  const orderedStates = Array.from(uxStates);
  const primaryUxState: DependencyUxState = orderedStates[0] ?? "pure_offline_ready";

  return {
    compositionId: params.compositionId,
    uxStates: orderedStates,
    primaryUxState,
    renderReadiness,
    parityNote,
    scan,
    candidateActions,
    lockFile,
    quotaFilesUsed: params.quotaFilesUsed,
    quotaFilesMax: MAX_PROJECT_FILES - 1,
    quotaBytesUsed: params.quotaBytesUsed,
    quotaBytesMax: MAX_PROJECT_BYTES,
    isRenderLocked: params.isRenderLocked,
    hasPortableLock: Boolean(lockFile && lockFile.dependencies.length > 0),
    parityEvidence: params.parityEvidence ?? null,
    lastParityError: params.lastParityError ?? null,
  };
}
