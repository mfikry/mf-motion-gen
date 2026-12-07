import type { PreflightFinding } from "./renderContracts.js";

export type DependencyClassification =
  | "resolvable_bundled"
  | "resolvable_cache"
  | "resolvable_on_demand"
  | "deferred_gsap"
  | "unlisted_cdn"
  | "local_fetch_asset"
  | "local_module_ref"
  | "external_remote_api"
  | "external_media_or_font"
  | "unresolved_dynamic";

export type DependencySourceKind =
  | "script_src"
  | "importmap"
  | "esm_import"
  | "dynamic_import"
  | "fetch"
  | "xhr"
  | "lottie_path"
  | "worker"
  | "import_scripts"
  | "stylesheet"
  | "css_url"
  | "inline_style_url"
  | "html_media"
  | "resource_hint"
  | "runtime_hazard";

export type DependencyUxState =
  | "pure_offline_ready"
  | "original_file_resolve_requires_promotion"
  | "bundled_catalog_available"
  | "cached_dependency_available"
  | "on_demand_download_requires_approval"
  | "gsap_deferred_by_policy"
  | "unknown_or_unlisted_dependency"
  | "local_json_fetch_verified"
  | "csp_or_runtime_compatibility_warning"
  | "active_render_queue_lock"
  | "project_quota_warning"
  | "portable_mfproj_verified";

export type RenderReadinessStatus =
  | "render_ready"
  | "preview_available_export_not_verified"
  | "unsupported_for_export"
  | "blocked";

export interface WebGlParitySampleSummary {
  label: "first" | "middle" | "last";
  frameIndex: number;
  timeSec: number;
  maePerChannel: number;
  rmsePerChannel: number;
  pctWithinTol2: number;
  pctWithinTol5: number;
  ssimAll: number;
  psnrDb: number | null;
  psnrInfinite: boolean;
}

export interface WebGlParityEvidenceRecord {
  evidenceId: string;
  verifiedAtIso: string;
  projectId: string;
  compositionId: string;
  sourceContentSha256: string;
  depsLockSha256: string;
  runtimeProfileFingerprint: string;
  thresholdProfileId: string;
  gateStatus: "PASS";
  sampleCount: number;
  minSsim: number;
  minPsnrDb: number | null;
  maxMaePerChannel: number;
  samples: WebGlParitySampleSummary[];
}

export interface ScannedDependencyFinding {
  id: string;
  classification: DependencyClassification;
  sourceKind: DependencySourceKind;
  file: string;
  line: number;
  column: number;
  rawSpecifier: string;
  resolvedLocalRelPath?: string;
  packageName?: string;
  requestedVersion?: string | null;
  resolvedCatalogVersion?: string;
  resolvedSubpath?: string;
  isExternal: boolean;
  isCspHazard?: boolean;
  isRenderParityGateRequired?: boolean;
  canResolveViaCatalog: boolean;
  canResolveViaCache?: boolean;
  canResolveViaOnDemand: boolean;
  requiresUserPackage: boolean;
  message: string;
}

export interface ImportMapParseResult {
  present: boolean;
  valid: boolean;
  rawLine: number | null;
  imports: Record<string, string>;
  scopes: Record<string, Record<string, string>>;
  error?: string;
}

export interface DependencyScanReport {
  scannedAtIso: string;
  entryFile: string;
  scannedFiles: string[];
  importMap: ImportMapParseResult;
  findings: ScannedDependencyFinding[];
  localFetchTargets: string[];
  localModuleDependencies: string[];
  warnings: PreflightFinding[];
  blockers: PreflightFinding[];
  gsapDeferredCount: number;
  remoteApiCount: number;
  unresolvedDynamicCount: number;
  cspHazardCount: number;
  usesWebGlOrCanvasEngine: boolean;
  authorCspMetaDetected: boolean;
  hasUnsupportedPixiEsm?: boolean;
}

export interface DependencyLockFileEntry {
  relPath: string;
  sha256: string;
  sizeBytes: number;
}

export interface DependencyLockRecord {
  packageName: string;
  version: string;
  sourceKind: "bundled_catalog" | "main_cache" | "on_demand_resolver" | "user_package";
  sourceOrigin: string;
  license: string;
  originalReferences: string[];
  entryRelPath: string;
  files: DependencyLockFileEntry[];
}

export interface CompositionDepsLockFile {
  lockVersion: 1;
  generatedAtIso: string;
  dependencies: DependencyLockRecord[];
}

export interface CatalogArtifactFileSpec {
  /** Path inside catalog package directory (relative POSIX). */
  sourceRelPath: string;
  /** Target path relative to `.mf-deps/<package>/<version>/`. */
  targetRelPath: string;
  sha256: string;
  sizeBytes: number;
  role: "umd" | "esm" | "core" | "addon" | "license" | "notice";
}

export interface CatalogPackageEntry {
  id: string;
  packageName: string;
  version: string;
  displayName: string;
  license: string;
  transitiveLicenses: string[];
  distributionMode: "bundled" | "curated_on_demand";
  parityStatus: "verified" | "requires_parity_gate";
  defaultEntrySubpath: string;
  esmEntrySubpath?: string;
  umdEntrySubpath?: string;
  files: CatalogArtifactFileSpec[];
  sourceUrl?: string;
  sha256Summary?: string;
}

export interface CatalogManifest {
  manifestVersion: 1;
  generatedAtIso: string;
  packages: CatalogPackageEntry[];
}

export interface DependencyConsentRequest {
  findingId: string;
  packageName: string;
  version: string;
  subpath: string;
  sourceHost: string;
  totalBytes: number;
  fileCount: number;
  license: string;
  reason: string;
}

export interface DependencyCandidateAction {
  findingId: string;
  packageName: string;
  requestedVersion: string | null;
  resolvedVersion: string | null;
  targetSubpath: string | null;
  resolutionChannel: "bundled_catalog" | "main_cache" | "on_demand_allowlist" | "user_package_only" | "blocked";
  rawReference: string;
  estimatedBytes: number | null;
  estimatedFileCount: number | null;
  requiresConsent: boolean;
  consentHost?: string;
  consentReason?: string;
}

export interface CompositionDependencyStatus {
  compositionId: string;
  uxStates: DependencyUxState[];
  primaryUxState: DependencyUxState;
  renderReadiness: RenderReadinessStatus;
  parityNote: string;
  scan: DependencyScanReport;
  candidateActions: DependencyCandidateAction[];
  lockFile: CompositionDepsLockFile | null;
  quotaFilesUsed: number;
  quotaFilesMax: number;
  quotaBytesUsed: number;
  quotaBytesMax: number;
  isRenderLocked: boolean;
  hasPortableLock: boolean;
  parityEvidence?: WebGlParityEvidenceRecord | null;
  lastParityError?: string | null;
}
