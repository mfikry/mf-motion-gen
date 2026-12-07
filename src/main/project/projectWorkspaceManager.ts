import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { computeTotalFrames } from "../../shared/frameMath.js";
import { UI_STRINGS } from "../../shared/uiStrings.js";
import type {
  ApplyDiagnosticFixResult,
  ApplyDependencyResolveResult,
  ApproveAndSnapshotAllExternalResult,
  ApproveAndSnapshotExternalResult,
  AssetTreeNode,
  CompositionAnalysisReport,
  CompositionSourceMode,
  DiagnosticCodeDiffPreview,
  ExternalSnapshotBatchProgressEvent,
  ExternalSnapshotTestOverrideOpts,
  PreviewDependencyResolveResult,
  PreviewSessionInfo,
} from "../../shared/previewContracts.js";
import type {
  CompositionDependencyStatus,
  DependencyConsentRequest,
  WebGlParityEvidenceRecord,
} from "../../shared/dependencyContracts.js";
import {
  MAX_EGRESS_SESSION_BYTES,
  normalizeAllowlistHostname,
  type ExternalConsentState,
  type ExternalDomainCandidateSummary,
  type ExternalSnapshotResourceType,
  type ProjectExternalAllowlistEntry,
} from "../../shared/egressContracts.js";
import { ConsentLedgerService } from "../security/consentLedgerService.js";
import {
  computeAllowlistDigestSha256,
  EgressPolicyError,
  SessionQuotaLedger,
} from "../security/egressPolicyEngine.js";
import type { FetchExternalSnapshotOutcome } from "../snapshots/snapshotFetcher.js";
import {
  discoverExternalPassiveRefs,
  materializeExternalSnapshots,
  readCompositionSnapshotsLock,
} from "../snapshots/snapshotMaterializer.js";
import type { RenderCoordinator } from "../render/renderCoordinator.js";
import {
  computeCompositionParityBinding,
  isWebGlParityEvidenceValid,
  runAutomatedCompositionParityVerification,
  type CompositionParityBinding,
} from "../verification/compositionParityVerifier.js";
import { CatalogService } from "../dependencies/catalogService.js";
import { buildCompositionDependencyStatus } from "../dependencies/dependencyCoordinator.js";
import {
  buildDependencyRewritePlan,
  type DependencyHtmlRewritePlan,
} from "../dependencies/dependencyRewriter.js";
import {
  MainDependencyCache,
  type MaterializeInputFile,
} from "../dependencies/mainDependencyCache.js";
import {
  OnDemandDependencyResolver,
  type OnDemandDownloadRequest,
} from "../dependencies/onDemandResolver.js";
import {
  prepareUserProvidedPackage,
  type PreparedUserPackage,
} from "../dependencies/userPackageIngestor.js";
import { scanCompositionDependencies } from "../validation/dependencyScanner.js";
import {
  MAX_COMPOSITIONS_PER_PROJECT,
  MFPROJ_SCHEMA_VERSION,
  type BatchImportItemResult,
  type CompositionRenderStatus,
  type CompositionWorkspaceSummary,
  type HtmlCandidateEntry,
  type ProjectExportSettings,
  type ProjectSessionSummary,
  type ProjectWorkspaceSnapshot,
} from "../../shared/projectContracts.js";
import type {
  BatchRenderStateSnapshot,
  FpsFraction,
  PreflightResult,
  RenderJobResult,
  RenderQueueItemSnapshot,
  RenderQueueSnapshot,
} from "../../shared/renderContracts.js";
import { applyFixProposalToWorkingCopy, type ServerFixProposalRecord } from "../analysis/codeDiffEngine.js";
import { analyzeComposition } from "../analysis/compositionAnalyzer.js";
import {
  buildLocalAssetTree,
  buildLocalAssetTreeWithMetrics,
  discoverHtmlCandidates,
  MAX_PROJECT_BYTES,
  MAX_PROJECT_FILES,
  stageIsolatedFolderCopy,
} from "../import/projectImporter.js";
import { extractZipSecurely } from "../import/secureZipExtractor.js";
import {
  applyReadOnlyAttributeSync,
  computeFileSha256Sync,
  computeManifestDigestSha256,
  purgeSessionDirectoryAsync,
  purgeSessionDirectorySync,
} from "../import/sessionFsUtils.js";
import type { PreviewContainerManager } from "../preview/previewContainerManager.js";
import { parseCompositionMetadata } from "../validation/compositionMetadata.js";
import { validateCompositionPreflight } from "../validation/hostPreflightValidator.js";
import {
  collectCompositionContentForSave,
  openProjectArchive,
  saveProjectArchive,
  type SaveCompositionInputItem,
} from "./projectArchiveService.js";
import type { AtomicWriteHooks } from "./projectZipWriter.js";

export interface WorkspaceCompositionRecord {
  projectId: string;
  compositionId: string;
  title: string;
  sourceHint: string;
  stageDir: string;
  ownedWorkingDir: string | null;
  entryFile: string;
  importKind: "html" | "paste" | "folder" | "zip";
  sourceMode: CompositionSourceMode;
  sourceDigestSha256: string | null;
  sourceFileCount: number;
  hashesByRelPath?: Record<string, string>;
  preflight: PreflightResult;
  assetTree: AssetTreeNode[];
  analysis: CompositionAnalysisReport;
  fixProposals: Map<string, ServerFixProposalRecord>;
  pendingDiff: DiagnosticCodeDiffPreview | null;
  workingCopyModified: boolean;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fps: FpsFraction | null;
  totalFrames: number | null;
  markersSec: number[];
  exportSettings: ProjectExportSettings;
  isDirty: boolean;
  activeJobIds: string[];
  queuedJobIds: string[];
  waitingJobIds: string[];
  lastTerminalRenderStatus: "ready" | "rendered" | "failed" | "cancelled";
  renderStatus: CompositionRenderStatus;
  handledTerminalJobIds: Set<string>;
  parityEvidence: WebGlParityEvidenceRecord | null;
  lastParityError: string | null;
  cachedFileCount: number;
  cachedTotalBytes: number;
  cachedDependencySummary?: NonNullable<CompositionWorkspaceSummary["dependencySummary"]>;
}

interface PendingDependencyResolutionOp {
  proposalId: string;
  compositionId: string;
  kind: "catalog_or_on_demand" | "user_package";
  packageName: string;
  version: string;
  sourceKind: "bundled_catalog" | "main_cache" | "on_demand_resolver" | "user_package";
  sourceOrigin: string;
  license: string;
  originalReferences: string[];
  entrySubpath: string;
  files: MaterializeInputFile[];
  rewritePlan: DependencyHtmlRewritePlan;
}

export interface PendingCandidateBatch {
  pendingImportId: string;
  workingDir: string;
  importKind: "folder" | "zip";
  title: string;
  sourceLabel: string;
  candidates: string[];
  candidateDetails: HtmlCandidateEntry[];
  manifestDigestSha256: string;
  fileCount: number;
  hashesByRelPath: Record<string, string>;
  isAddToProject: boolean;
}

interface WorkspaceState {
  projectId: string;
  projectTempRoot: string;
  projectTitle: string;
  targetMfprojPath: string | null;
  createdAtIso: string;
  updatedAtIso: string | null;
  saveWarnings: string[];
  isDirty: boolean;
  activeCompositionId: string | null;
  compositions: Map<string, WorkspaceCompositionRecord>;
  nextCompSeq: number;
  externalAllowlist: ProjectExternalAllowlistEntry[];
  externalConsentGranted: boolean;
}

function makeTreeWritableSync(rootDir: string): void {
  if (!fs.existsSync(rootDir)) return;
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        try {
          fs.chmodSync(full, 0o755);
        } catch {
          // Best-effort
        }
        walk(full);
      } else if (ent.isFile()) {
        try {
          fs.chmodSync(full, 0o666);
        } catch {
          // Best-effort
        }
      }
    }
  };
  walk(rootDir);
}

function hasHardSafetyBlocker(preflight: PreflightResult): boolean {
  return preflight.blockers.some(
    (b) =>
      b.code === "STAGE_DIR_INVALID" ||
      b.code === "ENTRY_FILE_MISSING" ||
      b.code === "ENTRY_FILE_UNSAFE" ||
      b.code === "UNSAFE_ASSET_PATH" ||
      b.code === "WINDOWS_ADS_REJECTED" ||
      b.code === "ASSET_SYMLINK_ESCAPE" ||
      b.code === "UNSUPPORTED_WASM_SPRINT9" ||
      b.code === "HARDCODED_MF_ASSET_DISALLOWED" ||
      b.code === "UNSUPPORTED_SHARED_WORKER" ||
      b.code === "UNSUPPORTED_SERVICE_WORKER" ||
      b.code === "UNSUPPORTED_BLOB_WORKER" ||
      b.code === "UNRESOLVED_DYNAMIC_WORKER" ||
      b.code === "WASM_SIZE_LIMIT_EXCEEDED" ||
      b.code === "INVALID_WASM_BINARY" ||
      b.code === "UNSUPPORTED_BLOB_WASM" ||
      b.code === "UNSUPPORTED_WASM_SHARED_MEMORY"
  );
}

function hasResolvableExternalFindings(preflight: PreflightResult): boolean {
  const scanFindings = preflight.dependencyScan?.findings ?? [];
  return scanFindings.some(
    (f) =>
      f.isExternal &&
      (f.classification === "resolvable_bundled" ||
        f.classification === "resolvable_on_demand" ||
        f.classification === "deferred_gsap" ||
        f.classification === "unlisted_cdn" ||
        f.classification === "external_media_or_font")
  );
}

function canAllowBlockedExternalDependencyRecord(preflight: PreflightResult): boolean {
  if (!preflight.entryPath) return false;
  if (hasHardSafetyBlocker(preflight)) return false;
  if (
    preflight.blockers.some(
      (b) => b.code === "MISSING_LOCAL_ASSET" || b.code === "MISSING_CSS_FONT"
    )
  ) {
    return false;
  }
  return hasResolvableExternalFindings(preflight);
}

function defaultExportSettingsForFps(fps: FpsFraction | null): ProjectExportSettings {
  return {
    format: "mp4",
    quality: "standard",
    fpsMode: fps ? "source" : "unset",
    fps: fps ? { ...fps } : null,
    crf: null,
  };
}

function computeDirStats(dirPath: string): { fileCount: number; totalBytes: number; hashesByRelPath: Record<string, string> } {
  const realRoot = fs.realpathSync(dirPath);
  let fileCount = 0;
  let totalBytes = 0;
  const hashesByRelPath: Record<string, string> = {};

  const walk = (dir: string, prefix: string[]): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      const relParts = [...prefix, ent.name];
      if (ent.isDirectory()) {
        walk(full, relParts);
      } else if (ent.isFile()) {
        const stat = fs.statSync(full);
        fileCount += 1;
        totalBytes += stat.size;
        hashesByRelPath[relParts.join("/")] = computeFileSha256Sync(full);
      }
    }
  };
  walk(realRoot, []);
  return { fileCount, totalBytes, hashesByRelPath };
}

/**
 * Conservative static classifier inspecting HTML structure, metadata attributes,
 * timeline registration hints, and preflight status WITHOUT executing any user JS.
 */
export function classifyHtmlCandidates(stageDir: string, candidates: string[]): HtmlCandidateEntry[] {
  const realStage = fs.realpathSync(stageDir);
  return candidates.map((relPath) => {
    const abs = path.join(realStage, ...relPath.split("/"));
    const html = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
    const meta = parseCompositionMetadata(html);
    const preflight = validateCompositionPreflight(realStage, { entryFile: relPath });

    const hasDocStructure = /<html\b|<body\b|<!doctype\s+html/i.test(html);
    const hasExplicitCompAttrs =
      /\bdata-composition-id\s*=/i.test(html) ||
      (/\bdata-duration\s*=/i.test(html) && /\bdata-width\s*=/i.test(html));
    const hasTimelineHint =
      /window\.__timelines|window\.__hf|gsap\.timeline|renderFrame\s*\(/.test(html);
    const looksLikePartialFolder =
      /(?:^|\/)(?:components?|partials?|snippets?|fragments?|templates?|partials)\//i.test(relPath) &&
      !/^index\.html?$/i.test(path.basename(relPath));

    let classification: HtmlCandidateEntry["classification"] = "standalone";
    let reason: string | null = null;
    const needsDependencyResolution = !preflight.ok && canAllowBlockedExternalDependencyRecord(preflight);

    if (!preflight.ok) {
      classification = "partial_review";
      if (needsDependencyResolution) {
        reason = `Perlu Resolve Offline / Snapshot (${preflight.blockers[0]?.code ?? "EXTERNAL_ASSET"})`;
      } else {
        reason = preflight.blockers[0]
          ? `Preflight blocked (${preflight.blockers[0].code})`
          : "Preflight validation failed";
      }
    } else if (!hasDocStructure) {
      classification = "partial_review";
      reason = "Fragment without full <html>/<body> document wrapper; review before import";
    } else if (looksLikePartialFolder && !hasExplicitCompAttrs && !hasTimelineHint) {
      classification = "partial_review";
      reason = "Located under partial/component directory without seekable composition metadata";
    } else if (!hasExplicitCompAttrs && !hasTimelineHint) {
      classification = "partial_review";
      reason = "Missing data-composition-id/data-duration and timeline contract; review if helper page";
    }

    const parentName = path.dirname(relPath);
    const proposedTitle =
      parentName && parentName !== "."
        ? `${path.basename(relPath)} (${parentName})`
        : path.basename(relPath);

    return {
      relPath,
      proposedTitle,
      classification,
      defaultSelected: classification === "standalone" && preflight.ok,
      preflightOk: preflight.ok,
      needsDependencyResolution,
      reason,
      blockerCodes: preflight.blockers.map((b) => b.code),
      width: meta.width,
      height: meta.height,
      durationSec: meta.durationSec,
      fps: meta.fps,
    };
  });
}

/**
 * Main Process owner of Project Workspaces, Composition Records, isolated per-composition
 * working copies, static analyzer/diff states, export settings, and scoped cleanup.
 * PreviewContainerManager only mounts 1 active WebContentsView from records managed here.
 */
export class ProjectWorkspaceManager {
  private readonly projectsBaseDir: string;
  readonly catalogService: CatalogService;
  readonly dependencyCache: MainDependencyCache;
  readonly onDemandResolver: OnDemandDependencyResolver;
  readonly consentLedger: ConsentLedgerService;
  private workspace: WorkspaceState | null = null;
  private readonly pendingDependencyOps = new Map<string, PendingDependencyResolutionOp>();

  constructor(
    projectsBaseDir: string,
    options: { catalogDir?: string; dependencyCacheDir?: string; consentLedgerDir?: string } = {}
  ) {
    this.projectsBaseDir = projectsBaseDir;
    fs.mkdirSync(this.projectsBaseDir, { recursive: true });
    this.catalogService = new CatalogService(options.catalogDir);
    this.dependencyCache = new MainDependencyCache(options.dependencyCacheDir);
    this.onDemandResolver = new OnDemandDependencyResolver(this.catalogService, this.dependencyCache);
    this.consentLedger = new ConsentLedgerService({ ledgerDir: options.consentLedgerDir });
  }

  getActiveWorkspace(): WorkspaceState | null {
    return this.workspace;
  }

  getActiveProjectId(): string | null {
    return this.workspace?.projectId ?? null;
  }

  getComposition(compositionId: string): WorkspaceCompositionRecord | null {
    return this.workspace?.compositions.get(compositionId) ?? null;
  }

  getActiveComposition(): WorkspaceCompositionRecord | null {
    if (!this.workspace?.activeCompositionId) return null;
    return this.workspace.compositions.get(this.workspace.activeCompositionId) ?? null;
  }

  isCompositionValid(projectId: string, compositionId: string, boundStageDir: string): boolean {
    const ws = this.workspace;
    if (!ws || ws.projectId !== projectId) return false;
    const comp = ws.compositions.get(compositionId);
    if (!comp || !comp.preflight.ok) return false;
    try {
      return fs.realpathSync(comp.stageDir) === boundStageDir;
    } catch {
      return false;
    }
  }

  getCumulativeQuotaUsage(): { compositionCount: number; fileCount: number; totalBytes: number } {
    if (!this.workspace) {
      return { compositionCount: 0, fileCount: 0, totalBytes: 0 };
    }
    let fileCount = 0;
    let totalBytes = 0;
    for (const comp of this.workspace.compositions.values()) {
      fileCount += comp.cachedFileCount;
      totalBytes += comp.cachedTotalBytes;
    }
    return {
      compositionCount: this.workspace.compositions.size,
      fileCount,
      totalBytes,
    };
  }

  private assertQuotaHeadroom(addComps: number, addFiles: number, addBytes: number): void {
    const usage = this.getCumulativeQuotaUsage();
    if (usage.compositionCount + addComps > MAX_COMPOSITIONS_PER_PROJECT) {
      throw new Error(
        `Project composition limit exceeded (${usage.compositionCount + addComps}/${MAX_COMPOSITIONS_PER_PROJECT} maximum compositions)`
      );
    }
    if (usage.fileCount + addFiles > MAX_PROJECT_FILES - 1) {
      throw new Error(
        `Project cumulative archive entry limit exceeded (${usage.fileCount + addFiles}/${MAX_PROJECT_FILES - 1} content files max)`
      );
    }
    if (usage.totalBytes + addBytes > MAX_PROJECT_BYTES) {
      throw new Error(
        `Project cumulative uncompressed size exceeded (${usage.totalBytes + addBytes}/${MAX_PROJECT_BYTES} bytes max)`
      );
    }
  }

  private allocateCompositionId(ws: WorkspaceState): string {
    let candidate: string;
    do {
      ws.nextCompSeq += 1;
      candidate = `comp-${ws.nextCompSeq}`;
    } while (ws.compositions.has(candidate));
    return candidate;
  }

  adoptUnmanagedPreviewSession(session: {
    stageDir: string;
    entryFile: string;
    title: string;
    sourceMode: CompositionSourceMode;
    importKind: "html" | "paste" | "folder" | "zip";
    sourceDigestSha256: string | null;
    hashesByRelPath?: Record<string, string>;
    workingCopyModified: boolean;
    ownedTempDir: string | null;
  }): WorkspaceCompositionRecord {
    const tempWs = this.createEphemeralWorkspaceHolder(session.title);
    const built = this.buildCompositionRecord({
      ws: tempWs,
      compositionId: "comp-1",
      title: session.title,
      sourceHint: session.title,
      stageDir: session.stageDir,
      ownedWorkingDir: session.ownedTempDir,
      entryFile: session.entryFile,
      importKind: session.importKind,
      sourceMode: session.sourceMode,
      sourceDigestSha256: session.sourceDigestSha256,
      hashesByRelPath: session.hashesByRelPath,
      workingCopyModified: session.workingCopyModified,
    });
    if (!built.ok) {
      purgeSessionDirectorySync(tempWs.projectTempRoot);
      throw new Error(
        `Session failed offline preflight: ${built.preflight.blockers.map((b) => b.message).join("; ")}`
      );
    }
    this.workspace = tempWs;
    tempWs.nextCompSeq = 1;
    tempWs.compositions.set("comp-1", built.record);
    tempWs.activeCompositionId = "comp-1";
    return built.record;
  }

  private recomputeRecordContentSize(comp: WorkspaceCompositionRecord): { fileCount: number; totalBytes: number } {
    if (comp.sourceMode === "original_file") {
      const collected = collectCompositionContentForSave({
        sourceMode: "original_file",
        stageDir: comp.stageDir,
        entryFile: comp.entryFile,
        contentRoot: `content/${comp.compositionId}`,
        preflight: comp.preflight,
      });
      const totalBytes = collected.files.reduce((sum, f) => sum + f.sizeBytes, 0);
      return { fileCount: collected.files.length, totalBytes };
    }
    const st = computeDirStats(comp.stageDir);
    return { fileCount: st.fileCount, totalBytes: st.totalBytes };
  }

  private buildCompositionRecord(params: {
    ws: WorkspaceState;
    compositionId: string;
    title: string;
    sourceHint: string;
    stageDir: string;
    ownedWorkingDir: string | null;
    entryFile: string;
    importKind: "html" | "paste" | "folder" | "zip";
    sourceMode: CompositionSourceMode;
    sourceDigestSha256: string | null;
    hashesByRelPath?: Record<string, string>;
    workingCopyModified?: boolean;
    exportSettings?: ProjectExportSettings;
    allowBlockedExternalDependencyRecord?: boolean;
  }): { ok: true; record: WorkspaceCompositionRecord } | { ok: false; preflight: PreflightResult; assetTree?: AssetTreeNode[]; analysis?: CompositionAnalysisReport } {
    const preflight = validateCompositionPreflight(params.stageDir, { entryFile: params.entryFile });
    if ((!preflight.ok && !params.allowBlockedExternalDependencyRecord) || !preflight.entryPath) {
      let failedTree: AssetTreeNode[] | undefined;
      let failedAnalysis: CompositionAnalysisReport | undefined;
      if (fs.existsSync(params.stageDir)) {
        try {
          failedTree = buildLocalAssetTree(params.stageDir, params.entryFile, preflight, params.hashesByRelPath, {
            sourceMode: params.sourceMode,
          });
        } catch {
          failedTree = undefined;
        }
        try {
          failedAnalysis = analyzeComposition(params.stageDir, { entryFile: params.entryFile, preflight }).report;
        } catch {
          failedAnalysis = undefined;
        }
      }
      return { ok: false, preflight, assetTree: failedTree, analysis: failedAnalysis };
    }

    const entryHtml = fs.readFileSync(preflight.entryPath, "utf8");
    const meta = parseCompositionMetadata(entryHtml);
    const treeResult = buildLocalAssetTreeWithMetrics(
      preflight.stageDir,
      params.entryFile,
      preflight,
      params.hashesByRelPath,
      { sourceMode: params.sourceMode }
    );
    const assetTree = treeResult.nodes;
    if (preflight.assetMetrics) {
      preflight.assetMetrics.discoveredFileCount = treeResult.metrics.discoveredFileCount;
      preflight.assetMetrics.ignoredDirectoryCount = treeResult.metrics.ignoredDirectoryCount;
      preflight.assetMetrics.ignoredFileCount = treeResult.metrics.ignoredFileCount;
    }
    const analyzed = analyzeComposition(preflight.stageDir, {
      entryFile: params.entryFile,
      sessionId: params.compositionId,
      preflight,
    });

    const record: WorkspaceCompositionRecord = {
      projectId: params.ws.projectId,
      compositionId: params.compositionId,
      title: params.title,
      sourceHint: params.sourceHint,
      stageDir: preflight.stageDir,
      ownedWorkingDir: params.ownedWorkingDir,
      entryFile: params.entryFile,
      importKind: params.importKind,
      sourceMode: params.sourceMode,
      sourceDigestSha256: params.sourceDigestSha256,
      sourceFileCount: preflight.checkedLocalAssets.length + 1,
      hashesByRelPath: params.hashesByRelPath,
      preflight,
      assetTree,
      analysis: analyzed.report,
      fixProposals: analyzed.proposalsByDiagnosticId,
      pendingDiff: null,
      workingCopyModified: Boolean(params.workingCopyModified),
      width: meta.width,
      height: meta.height,
      durationSec: meta.durationSec,
      fps: meta.fps,
      totalFrames: computeTotalFrames(meta.durationSec, meta.fps),
      markersSec: [],
      exportSettings: params.exportSettings
        ? { ...params.exportSettings, fps: params.exportSettings.fps ? { ...params.exportSettings.fps } : null }
        : defaultExportSettingsForFps(meta.fps),
      isDirty: false,
      activeJobIds: [],
      queuedJobIds: [],
      waitingJobIds: [],
      lastTerminalRenderStatus: "ready",
      renderStatus: "ready",
      handledTerminalJobIds: new Set<string>(),
      parityEvidence: null,
      lastParityError: null,
      cachedFileCount: 0,
      cachedTotalBytes: 0,
    };

    const stats = this.recomputeRecordContentSize(record);
    record.cachedFileCount = stats.fileCount;
    record.cachedTotalBytes = stats.totalBytes;
    record.cachedDependencySummary = this.computeLightweightDepSummary(record);

    return { ok: true, record };
  }

  private computeCompositionBindingForRecord(
    comp: WorkspaceCompositionRecord
  ): CompositionParityBinding {
    const ws = this.workspace;
    const allowDigest =
      ws && ws.projectId === comp.projectId && ws.externalAllowlist.length > 0
        ? computeAllowlistDigestSha256(ws.externalAllowlist)
        : null;
    return computeCompositionParityBinding({
      projectId: comp.projectId,
      compositionId: comp.compositionId,
      stageDir: comp.stageDir,
      sourceMode: comp.sourceMode,
      entryFile: comp.entryFile,
      preflight: comp.preflight,
      width: comp.width,
      height: comp.height,
      exportSettings: comp.exportSettings,
      allowlistDigestSha256: allowDigest,
    });
  }

  private evaluateAndSyncParityEvidence(comp: WorkspaceCompositionRecord): boolean {
    if (!comp.parityEvidence) return false;
    const binding = this.computeCompositionBindingForRecord(comp);
    const valid = isWebGlParityEvidenceValid(
      comp.parityEvidence,
      binding,
      comp.exportSettings.format
    );
    if (!valid) {
      comp.parityEvidence = null;
      return false;
    }
    return true;
  }

  private computeLightweightDepSummary(
    comp: WorkspaceCompositionRecord
  ): NonNullable<CompositionWorkspaceSummary["dependencySummary"]> {
    const lock = comp.hashesByRelPath?.[".mf-deps/deps.lock.json"]
      ? true
      : fs.existsSync(path.join(comp.stageDir, ".mf-deps", "deps.lock.json"));
    const parityValid = this.evaluateAndSyncParityEvidence(comp);
    const depStatus = buildCompositionDependencyStatus({
      compositionId: comp.compositionId,
      stageDir: comp.stageDir,
      entryFile: comp.entryFile,
      sourceMode: comp.sourceMode,
      preflight: comp.preflight,
      catalog: this.catalogService,
      cache: this.dependencyCache,
      resolver: this.onDemandResolver,
      quotaFilesUsed: comp.cachedFileCount,
      quotaBytesUsed: comp.cachedTotalBytes,
      isRenderLocked: comp.activeJobIds.length > 0 || comp.queuedJobIds.length > 0,
      parityVerifiedWebGlOrPixi: parityValid,
      parityEvidence: comp.parityEvidence,
    });
    return {
      primaryUxState: depStatus.primaryUxState,
      renderReadiness: depStatus.renderReadiness,
      hasPortableLock: depStatus.hasPortableLock || lock,
      unresolvedCount: depStatus.candidateActions.length,
    };
  }

  private stageAndBuildSelectiveComposition(params: {
    ws: WorkspaceState;
    compositionId: string;
    sourceDir: string;
    entryRel: string;
    sourceLabel: string;
    importKind: "html" | "folder" | "zip";
    baseTitle: string;
    sourceHint: string;
    existingRecords: WorkspaceCompositionRecord[];
    prevUsage: { compositionCount: number; fileCount: number; totalBytes: number };
    addedFilesAcc: number;
    addedBytesAcc: number;
  }):
    | { ok: true; record: WorkspaceCompositionRecord }
    | { ok: false; reportItem: BatchImportItemResult } {
    if (params.prevUsage.compositionCount + 1 > MAX_COMPOSITIONS_PER_PROJECT) {
      return {
        ok: false,
        reportItem: {
          sourceLabel: params.sourceLabel,
          candidateRelPath: params.entryRel,
          status: "quota_exceeded",
          ok: false,
          errorCode: "PROJECT_TOO_MANY_COMPOSITIONS",
          errorMessage: `Composition limit (${MAX_COMPOSITIONS_PER_PROJECT}) reached`,
        },
      };
    }

    const compDir = path.join(params.ws.projectTempRoot, "comps", params.compositionId);
    try {
      const preflight = validateCompositionPreflight(params.sourceDir, { entryFile: params.entryRel });
      const allowBlockedDeps = !preflight.ok && canAllowBlockedExternalDependencyRecord(preflight);
      if ((!preflight.ok && !allowBlockedDeps) || !preflight.entryPath) {
        const isMissing = preflight.blockers.some(
          (b) => b.code === "MISSING_LOCAL_ASSET" || b.code === "MISSING_CSS_FONT"
        );
        return {
          ok: false,
          reportItem: {
            sourceLabel: params.sourceLabel,
            candidateRelPath: params.entryRel,
            status: isMissing ? "missing_asset" : "preflight_blocked",
            ok: false,
            errorCode: preflight.blockers[0]?.code,
            errorMessage: preflight.blockers.map((b) => `[${b.code}] ${b.message}`).join("; "),
          },
        };
      }

      const collected = collectCompositionContentForSave({
        sourceMode: "original_file",
        stageDir: preflight.stageDir,
        entryFile: params.entryRel,
        contentRoot: `content/${params.compositionId}`,
        preflight,
      });
      const itemBytes = collected.files.reduce((sum, f) => sum + f.sizeBytes, 0);

      if (params.prevUsage.fileCount + params.addedFilesAcc + collected.files.length > MAX_PROJECT_FILES - 1) {
        return {
          ok: false,
          reportItem: {
            sourceLabel: params.sourceLabel,
            candidateRelPath: params.entryRel,
            status: "quota_exceeded",
            ok: false,
            errorCode: "PROJECT_CONTENT_LIMIT_EXCEEDED",
            errorMessage: `Cumulative file quota (${MAX_PROJECT_FILES - 1}) exceeded`,
          },
        };
      }
      if (params.prevUsage.totalBytes + params.addedBytesAcc + itemBytes > MAX_PROJECT_BYTES) {
        return {
          ok: false,
          reportItem: {
            sourceLabel: params.sourceLabel,
            candidateRelPath: params.entryRel,
            status: "quota_exceeded",
            ok: false,
            errorCode: "PROJECT_CONTENT_LIMIT_EXCEEDED",
            errorMessage: `Cumulative project size quota (${MAX_PROJECT_BYTES} bytes) exceeded`,
          },
        };
      }

      fs.mkdirSync(compDir, { recursive: true });
      const realDest = fs.realpathSync(compDir);
      const hashesByRelPath: Record<string, string> = {};
      for (const f of collected.files) {
        const dst = path.join(realDest, ...f.relInComp.split("/"));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(f.sourcePath, dst);
        hashesByRelPath[f.relInComp] = computeFileSha256Sync(dst);
      }
      applyReadOnlyAttributeSync(realDest);

      const title = this.allocateUniqueTitleInSet(
        params.baseTitle,
        params.sourceHint,
        params.existingRecords
      );
      const built = this.buildCompositionRecord({
        ws: params.ws,
        compositionId: params.compositionId,
        title,
        sourceHint: params.sourceHint,
        stageDir: realDest,
        ownedWorkingDir: realDest,
        entryFile: params.entryRel,
        importKind: params.importKind,
        sourceMode: "working_copy",
        sourceDigestSha256: computeManifestDigestSha256(Object.entries(hashesByRelPath)),
        hashesByRelPath,
        allowBlockedExternalDependencyRecord: allowBlockedDeps,
      });

      if (!built.ok) {
        purgeSessionDirectorySync(realDest);
        return {
          ok: false,
          reportItem: {
            sourceLabel: params.sourceLabel,
            candidateRelPath: params.entryRel,
            status: built.preflight.blockers.some(
              (b) => b.code === "MISSING_LOCAL_ASSET" || b.code === "MISSING_CSS_FONT"
            )
              ? "missing_asset"
              : "preflight_blocked",
            ok: false,
            errorCode: built.preflight.blockers[0]?.code,
            errorMessage: built.preflight.blockers.map((b) => `[${b.code}] ${b.message}`).join("; "),
          },
        };
      }

      return { ok: true, record: built.record };
    } catch (err: unknown) {
      purgeSessionDirectorySync(compDir);
      return {
        ok: false,
        reportItem: {
          sourceLabel: params.sourceLabel,
          candidateRelPath: params.entryRel,
          status: "security_error",
          ok: false,
          errorMessage: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  async replaceWithSingleOriginalHtml(
    chosenFilePath: string,
    previewManager: PreviewContainerManager,
    invalidateProjectFn: (projectId: string) => Promise<void>
  ): Promise<
    | { ok: true; session: PreviewSessionInfo; workspace: ProjectWorkspaceSnapshot }
    | {
        ok: false;
        needsDependencyResolution?: boolean;
        preflight: PreflightResult;
        assetTree?: AssetTreeNode[];
        analysis?: CompositionAnalysisReport;
        workspace?: ProjectWorkspaceSnapshot;
        dependencyStatus?: CompositionDependencyStatus;
      }
  > {
    const stageDir = path.dirname(chosenFilePath);
    const entryFile = path.basename(chosenFilePath);
    // Validate BEFORE destroying previous workspace
    const tempWs = this.createEphemeralWorkspaceHolder("Single HTML");
    const built = this.buildCompositionRecord({
      ws: tempWs,
      compositionId: "comp-1",
      title: entryFile,
      sourceHint: chosenFilePath,
      stageDir,
      ownedWorkingDir: null,
      entryFile,
      importKind: "html",
      sourceMode: "original_file",
      sourceDigestSha256: null,
    });
    if (!built.ok) {
      if (canAllowBlockedExternalDependencyRecord(built.preflight)) {
        const blockedBuilt = this.buildCompositionRecord({
          ws: tempWs,
          compositionId: "comp-1",
          title: entryFile,
          sourceHint: chosenFilePath,
          stageDir,
          ownedWorkingDir: null,
          entryFile,
          importKind: "html",
          sourceMode: "original_file",
          sourceDigestSha256: null,
          allowBlockedExternalDependencyRecord: true,
        });
        if (blockedBuilt.ok) {
          await this.closeWorkspace(invalidateProjectFn, previewManager);
          this.workspace = tempWs;
          tempWs.nextCompSeq = 1;
          tempWs.projectTitle = entryFile;
          tempWs.compositions.set("comp-1", blockedBuilt.record);
          tempWs.activeCompositionId = "comp-1";
          const dependencyStatus = this.getCompositionDependencyStatus("comp-1", false) ?? undefined;
          return {
            ok: false,
            needsDependencyResolution: true,
            preflight: built.preflight,
            assetTree: built.assetTree,
            analysis: built.analysis,
            workspace: this.getSnapshot()!,
            dependencyStatus,
          };
        }
      }
      purgeSessionDirectorySync(tempWs.projectTempRoot);
      return built;
    }

    await this.closeWorkspace(invalidateProjectFn, previewManager);
    this.workspace = tempWs;
    tempWs.nextCompSeq = 1;
    tempWs.projectTitle = entryFile;
    tempWs.compositions.set(built.record.compositionId, built.record);
    tempWs.activeCompositionId = built.record.compositionId;

    const session = await this.mountCompositionInPreview(built.record.compositionId, previewManager);
    return {
      ok: true,
      session,
      workspace: this.getSnapshot()!,
    };
  }

  private createEphemeralWorkspaceHolder(projectTitle: string): WorkspaceState {
    const projectId = `proj_${crypto.randomUUID().slice(0, 12)}`;
    const projectTempRoot = path.join(this.projectsBaseDir, projectId);
    fs.mkdirSync(path.join(projectTempRoot, "comps"), { recursive: true });
    return {
      projectId,
      projectTempRoot,
      projectTitle,
      targetMfprojPath: null,
      createdAtIso: new Date().toISOString(),
      updatedAtIso: null,
      saveWarnings: [],
      isDirty: false,
      activeCompositionId: null,
      compositions: new Map<string, WorkspaceCompositionRecord>(),
      nextCompSeq: 0,
      externalAllowlist: [],
      externalConsentGranted: false,
    };
  }

  async createOrReplacePastedHtml(
    html: string,
    title: string | undefined,
    previewManager: PreviewContainerManager,
    invalidateProjectFn: (projectId: string) => Promise<void>
  ): Promise<
    | { ok: true; session: PreviewSessionInfo; workspace: ProjectWorkspaceSnapshot }
    | {
        ok: false;
        needsDependencyResolution?: boolean;
        preflight: PreflightResult;
        assetTree?: AssetTreeNode[];
        analysis?: CompositionAnalysisReport;
        workspace?: ProjectWorkspaceSnapshot;
        dependencyStatus?: CompositionDependencyStatus;
      }
  > {
    const tempWs = this.createEphemeralWorkspaceHolder(title ?? "Pasted Composition");
    const compId = "comp-1";
    const compDir = path.join(tempWs.projectTempRoot, "comps", compId);
    fs.mkdirSync(compDir, { recursive: true });
    fs.writeFileSync(path.join(compDir, "index.html"), html, "utf8");
    const hashes = { "index.html": computeFileSha256Sync(path.join(compDir, "index.html")) };

    const built = this.buildCompositionRecord({
      ws: tempWs,
      compositionId: compId,
      title: title ?? "Pasted Composition",
      sourceHint: "pasted/index.html",
      stageDir: compDir,
      ownedWorkingDir: compDir,
      entryFile: "index.html",
      importKind: "paste",
      sourceMode: "working_copy",
      sourceDigestSha256: computeManifestDigestSha256(Object.entries(hashes)),
      hashesByRelPath: hashes,
    });
    if (!built.ok) {
      if (canAllowBlockedExternalDependencyRecord(built.preflight)) {
        const blockedBuilt = this.buildCompositionRecord({
          ws: tempWs,
          compositionId: compId,
          title: title ?? "Pasted Composition",
          sourceHint: "pasted/index.html",
          stageDir: compDir,
          ownedWorkingDir: compDir,
          entryFile: "index.html",
          importKind: "paste",
          sourceMode: "working_copy",
          sourceDigestSha256: computeManifestDigestSha256(Object.entries(hashes)),
          hashesByRelPath: hashes,
          allowBlockedExternalDependencyRecord: true,
        });
        if (blockedBuilt.ok) {
          await this.closeWorkspace(invalidateProjectFn, previewManager);
          this.workspace = tempWs;
          tempWs.nextCompSeq = 1;
          tempWs.compositions.set(compId, blockedBuilt.record);
          tempWs.activeCompositionId = compId;
          const dependencyStatus = this.getCompositionDependencyStatus(compId, false) ?? undefined;
          return {
            ok: false,
            needsDependencyResolution: true,
            preflight: built.preflight,
            assetTree: built.assetTree,
            analysis: built.analysis,
            workspace: this.getSnapshot()!,
            dependencyStatus,
          };
        }
      }
      purgeSessionDirectorySync(tempWs.projectTempRoot);
      return built;
    }

    await this.closeWorkspace(invalidateProjectFn, previewManager);
    this.workspace = tempWs;
    tempWs.nextCompSeq = 1;
    tempWs.compositions.set(compId, built.record);
    tempWs.activeCompositionId = compId;

    const session = await this.mountCompositionInPreview(compId, previewManager);
    return { ok: true, session, workspace: this.getSnapshot()! };
  }

  private async finalizeMultiOrAddedWorkspaceImport(params: {
    targetWs: WorkspaceState;
    isReplacing: boolean;
    newlyAddedRecords: WorkspaceCompositionRecord[];
    report: BatchImportItemResult[];
    previewManager: PreviewContainerManager;
    invalidateProjectFn: (projectId: string) => Promise<void>;
  }): Promise<{
    ok: boolean;
    needsDependencyResolution?: boolean;
    session?: PreviewSessionInfo | null;
    preflight?: PreflightResult;
    assetTree?: AssetTreeNode[];
    analysis?: CompositionAnalysisReport;
    workspace?: ProjectWorkspaceSnapshot | null;
    dependencyStatus?: CompositionDependencyStatus;
    batchReport: BatchImportItemResult[];
    error?: string;
  }> {
    if (params.isReplacing) {
      await this.closeWorkspace(params.invalidateProjectFn, params.previewManager);
      this.workspace = params.targetWs;
    }

    for (const rec of params.newlyAddedRecords) {
      params.targetWs.compositions.set(rec.compositionId, rec);
      if (!params.isReplacing) {
        rec.isDirty = true;
        params.targetWs.isDirty = true;
      }
    }

    const firstReady = params.newlyAddedRecords.find((r) => r.preflight.ok) ?? null;
    if (params.isReplacing || !params.targetWs.activeCompositionId) {
      if (firstReady) {
        params.targetWs.activeCompositionId = firstReady.compositionId;
        const session = await this.mountCompositionInPreview(
          firstReady.compositionId,
          params.previewManager
        );
        return {
          ok: true,
          session,
          workspace: this.getSnapshot(),
          batchReport: params.report,
        };
      }
      const activeRec = params.newlyAddedRecords[0];
      params.targetWs.activeCompositionId = activeRec.compositionId;
      await params.previewManager.disposeActiveSession({ preserveWorkingCopy: true });
      return {
        ok: false,
        needsDependencyResolution: true,
        session: null,
        preflight: activeRec.preflight,
        assetTree: activeRec.assetTree,
        analysis: activeRec.analysis,
        workspace: this.getSnapshot(),
        dependencyStatus: this.getCompositionDependencyStatus(activeRec.compositionId, false) ?? undefined,
        batchReport: params.report,
      };
    }

    // Add-to-project keeps active Preview untouched when an active composition already exists
    const activeSess = params.previewManager.getActiveSession();
    if (!activeSess && firstReady) {
      const mounted = await this.mountCompositionInPreview(firstReady.compositionId, params.previewManager);
      return {
        ok: true,
        session: mounted,
        workspace: this.getSnapshot(),
        batchReport: params.report,
      };
    }
    return {
      ok: true,
      session: undefined,
      workspace: this.getSnapshot(),
      batchReport: params.report,
    };
  }

  async importBatchHtmlFiles(
    filePaths: string[],
    options: {
      addToCurrent: boolean;
      previewManager: PreviewContainerManager;
      invalidateProjectFn: (projectId: string) => Promise<void>;
      onProgress?: (done: number, total: number, label: string) => void;
    }
  ): Promise<{
    ok: boolean;
    needsDependencyResolution?: boolean;
    session?: PreviewSessionInfo | null;
    preflight?: PreflightResult;
    assetTree?: AssetTreeNode[];
    analysis?: CompositionAnalysisReport;
    workspace?: ProjectWorkspaceSnapshot | null;
    dependencyStatus?: CompositionDependencyStatus;
    batchReport: BatchImportItemResult[];
    error?: string;
  }> {
    if (filePaths.length === 0) {
      return { ok: false, batchReport: [], error: UI_STRINGS.leftPanel.entryPickerMustSelect };
    }

    if (!options.addToCurrent && filePaths.length === 1) {
      const single = await this.replaceWithSingleOriginalHtml(
        filePaths[0],
        options.previewManager,
        options.invalidateProjectFn
      );
      if (single.ok) {
        options.onProgress?.(1, 1, path.basename(filePaths[0]));
        return {
          ok: true,
          session: single.session,
          workspace: single.workspace,
          batchReport: [
            {
              sourceLabel: filePaths[0],
              candidateRelPath: path.basename(filePaths[0]),
              status: "imported",
              ok: true,
              compositionId: single.workspace.activeCompositionId ?? undefined,
              title: path.basename(filePaths[0]),
            },
          ],
        };
      }
      if (single.needsDependencyResolution && single.workspace) {
        return {
          ok: false,
          needsDependencyResolution: true,
          session: null,
          preflight: single.preflight,
          assetTree: single.assetTree,
          analysis: single.analysis,
          workspace: single.workspace,
          dependencyStatus: single.dependencyStatus,
          batchReport: [
            {
              sourceLabel: filePaths[0],
              candidateRelPath: path.basename(filePaths[0]),
              status: "imported",
              ok: true,
              compositionId: single.workspace.activeCompositionId ?? undefined,
              title: path.basename(filePaths[0]),
            },
          ],
        };
      }
      return {
        ok: false,
        preflight: single.preflight,
        assetTree: single.assetTree,
        analysis: single.analysis,
        batchReport: [
          {
            sourceLabel: filePaths[0],
            candidateRelPath: path.basename(filePaths[0]),
            status: single.preflight.blockers.some((b) => b.code === "MISSING_LOCAL_ASSET" || b.code === "MISSING_CSS_FONT")
              ? "missing_asset"
              : "preflight_blocked",
            ok: false,
            errorCode: single.preflight.blockers[0]?.code,
            errorMessage: single.preflight.blockers.map((b) => `[${b.code}] ${b.message}`).join("; "),
          },
        ],
        error: single.preflight.blockers.map((b) => `[${b.code}] ${b.message}`).join("; "),
      };
    }

    // Multi-file batch OR Add-to-project flow -> stage into an isolated working workspace
    let targetWs: WorkspaceState;
    const isReplacing = !options.addToCurrent || !this.workspace;
    if (isReplacing) {
      targetWs = this.createEphemeralWorkspaceHolder(`Batch Project (${filePaths.length} HTML)`);
    } else {
      targetWs = this.workspace!;
    }

    const report: BatchImportItemResult[] = [];
    const newlyAddedRecords: WorkspaceCompositionRecord[] = [];
    const prevCompCount = isReplacing ? 0 : targetWs.compositions.size;
    const prevUsage = isReplacing
      ? { compositionCount: 0, fileCount: 0, totalBytes: 0 }
      : this.getCumulativeQuotaUsage();

    let addedFilesAcc = 0;
    let addedBytesAcc = 0;

    for (let i = 0; i < filePaths.length; i++) {
      const filePath = filePaths[i];
      const base = path.basename(filePath);
      options.onProgress?.(i, filePaths.length, base);

      const compId = this.allocateCompositionId(targetWs);
      const outcome = this.stageAndBuildSelectiveComposition({
        ws: targetWs,
        compositionId: compId,
        sourceDir: path.dirname(filePath),
        entryRel: base,
        sourceLabel: filePath,
        importKind: "html",
        baseTitle: base,
        sourceHint: filePath,
        existingRecords: [...Array.from(targetWs.compositions.values()), ...newlyAddedRecords],
        prevUsage: {
          compositionCount: prevCompCount + newlyAddedRecords.length,
          fileCount: prevUsage.fileCount,
          totalBytes: prevUsage.totalBytes,
        },
        addedFilesAcc,
        addedBytesAcc,
      });

      if (!outcome.ok) {
        report.push(outcome.reportItem);
      } else {
        addedFilesAcc += outcome.record.cachedFileCount;
        addedBytesAcc += outcome.record.cachedTotalBytes;
        newlyAddedRecords.push(outcome.record);
        report.push({
          sourceLabel: filePath,
          candidateRelPath: base,
          status: "imported",
          ok: true,
          compositionId: outcome.record.compositionId,
          title: outcome.record.title,
        });
      }
      options.onProgress?.(i + 1, filePaths.length, base);
    }

    if (newlyAddedRecords.length === 0) {
      if (isReplacing) {
        purgeSessionDirectorySync(targetWs.projectTempRoot);
      }
      return {
        ok: false,
        batchReport: report,
        workspace: this.getSnapshot(),
        error: report[0]?.errorMessage || "All selected HTML files failed validation",
      };
    }

    if (isReplacing) {
      return this.finalizeMultiOrAddedWorkspaceImport({
        targetWs,
        isReplacing: true,
        newlyAddedRecords,
        report,
        previewManager: options.previewManager,
        invalidateProjectFn: options.invalidateProjectFn,
      });
    }

    return this.finalizeMultiOrAddedWorkspaceImport({
      targetWs,
      isReplacing: false,
      newlyAddedRecords,
      report,
      previewManager: options.previewManager,
      invalidateProjectFn: options.invalidateProjectFn,
    });
  }

  private allocateUniqueTitleInSet(
    desiredBase: string,
    sourceHint: string,
    existingList: WorkspaceCompositionRecord[]
  ): string {
    const cleanBase = desiredBase.trim() || "Composition";
    const existing = new Set(existingList.map((c) => c.title.toLowerCase()));
    if (!existing.has(cleanBase.toLowerCase())) {
      return cleanBase;
    }
    const hintSuffix = path.basename(path.dirname(sourceHint)) || sourceHint;
    const withHint = hintSuffix && hintSuffix !== "." ? `${cleanBase} (${hintSuffix})` : cleanBase;
    if (!existing.has(withHint.toLowerCase())) {
      return withHint;
    }
    let idx = 2;
    while (existing.has(`${withHint} #${idx}`.toLowerCase())) {
      idx += 1;
    }
    return `${withHint} #${idx}`;
  }

  async commitPendingCandidates(
    pending: PendingCandidateBatch,
    selectedCandidates: string[],
    options: {
      previewManager: PreviewContainerManager;
      invalidateProjectFn: (projectId: string) => Promise<void>;
      onProgress?: (done: number, total: number, label: string) => void;
    }
  ): Promise<{
    ok: boolean;
    needsDependencyResolution?: boolean;
    session?: PreviewSessionInfo | null;
    preflight?: PreflightResult;
    assetTree?: AssetTreeNode[];
    analysis?: CompositionAnalysisReport;
    workspace?: ProjectWorkspaceSnapshot | null;
    dependencyStatus?: CompositionDependencyStatus;
    batchReport: BatchImportItemResult[];
    error?: string;
  }> {
    if (selectedCandidates.length === 0) {
      await purgeSessionDirectoryAsync(pending.workingDir).catch(() => {});
      return { ok: false, batchReport: [], error: UI_STRINGS.leftPanel.entryPickerMustSelect };
    }

    for (const sel of selectedCandidates) {
      if (!pending.candidates.includes(sel)) {
        await purgeSessionDirectoryAsync(pending.workingDir).catch(() => {});
        throw new Error(`Invalid HTML entry candidate selected: "${sel}"`);
      }
    }

    const isAdd = pending.isAddToProject && this.workspace !== null;
    const targetWs = isAdd
      ? this.workspace!
      : this.createEphemeralWorkspaceHolder(pending.title);
    const prevCompCount = isAdd ? targetWs.compositions.size : 0;
    const prevUsage = isAdd
      ? this.getCumulativeQuotaUsage()
      : { compositionCount: 0, fileCount: 0, totalBytes: 0 };

    // Fast path for single selected candidate from Folder/ZIP replace (preserves full folder AssetTree including unused/unsupported files!)
    if (selectedCandidates.length === 1 && !isAdd) {
      const selectedEntry = selectedCandidates[0];
      options.onProgress?.(0, 1, selectedEntry);
      const compId = this.allocateCompositionId(targetWs);
      const destCompDir = path.join(targetWs.projectTempRoot, "comps", compId);

      // Copy entire pending.workingDir into isolated compDir after verifying cumulative quota
      const st = computeDirStats(pending.workingDir);
      if (st.fileCount > MAX_PROJECT_FILES - 1 || st.totalBytes > MAX_PROJECT_BYTES) {
        await purgeSessionDirectoryAsync(pending.workingDir).catch(() => {});
        purgeSessionDirectorySync(targetWs.projectTempRoot);
        return {
          ok: false,
          batchReport: [
            {
              sourceLabel: pending.sourceLabel,
              candidateRelPath: selectedEntry,
              status: "quota_exceeded",
              ok: false,
              errorCode: "PROJECT_CONTENT_LIMIT_EXCEEDED",
              errorMessage: `Project content exceeds cumulative archive quota (${MAX_PROJECT_FILES - 1} files / ${MAX_PROJECT_BYTES} bytes)`,
            },
          ],
          error: "Project exceeds archive quota limits",
        };
      }

      fs.cpSync(pending.workingDir, destCompDir, { recursive: true, dereference: false });
      applyReadOnlyAttributeSync(destCompDir);
      await purgeSessionDirectoryAsync(pending.workingDir).catch(() => {});

      const title = `${pending.title} (${selectedEntry})`;
      const built = this.buildCompositionRecord({
        ws: targetWs,
        compositionId: compId,
        title,
        sourceHint: `${pending.title}/${selectedEntry}`,
        stageDir: destCompDir,
        ownedWorkingDir: destCompDir,
        entryFile: selectedEntry,
        importKind: pending.importKind,
        sourceMode: "working_copy",
        sourceDigestSha256: pending.manifestDigestSha256,
        hashesByRelPath: pending.hashesByRelPath,
      });

      if (!built.ok) {
        if (canAllowBlockedExternalDependencyRecord(built.preflight)) {
          const blockedBuilt = this.buildCompositionRecord({
            ws: targetWs,
            compositionId: compId,
            title,
            sourceHint: `${pending.title}/${selectedEntry}`,
            stageDir: destCompDir,
            ownedWorkingDir: destCompDir,
            entryFile: selectedEntry,
            importKind: pending.importKind,
            sourceMode: "working_copy",
            sourceDigestSha256: pending.manifestDigestSha256,
            hashesByRelPath: pending.hashesByRelPath,
            allowBlockedExternalDependencyRecord: true,
          });
          if (blockedBuilt.ok) {
            await this.closeWorkspace(options.invalidateProjectFn, options.previewManager);
            this.workspace = targetWs;
            targetWs.compositions.set(compId, blockedBuilt.record);
            targetWs.activeCompositionId = compId;
            options.onProgress?.(1, 1, selectedEntry);
            return {
              ok: false,
              needsDependencyResolution: true,
              session: null,
              preflight: built.preflight,
              assetTree: built.assetTree,
              analysis: built.analysis,
              workspace: this.getSnapshot(),
              dependencyStatus: this.getCompositionDependencyStatus(compId, false) ?? undefined,
              batchReport: [
                {
                  sourceLabel: pending.sourceLabel,
                  candidateRelPath: selectedEntry,
                  status: "imported",
                  ok: true,
                  compositionId: compId,
                  title,
                },
              ],
            };
          }
        }
        purgeSessionDirectorySync(targetWs.projectTempRoot);
        return {
          ok: false,
          preflight: built.preflight,
          assetTree: built.assetTree,
          analysis: built.analysis,
          batchReport: [
            {
              sourceLabel: pending.sourceLabel,
              candidateRelPath: selectedEntry,
              status: built.preflight.blockers.some((b) => b.code === "MISSING_LOCAL_ASSET" || b.code === "MISSING_CSS_FONT")
                ? "missing_asset"
                : "preflight_blocked",
              ok: false,
              errorCode: built.preflight.blockers[0]?.code,
              errorMessage: built.preflight.blockers.map((b) => `[${b.code}] ${b.message}`).join("; "),
            },
          ],
        };
      }

      await this.closeWorkspace(options.invalidateProjectFn, options.previewManager);
      this.workspace = targetWs;
      targetWs.compositions.set(compId, built.record);
      targetWs.activeCompositionId = compId;
      const session = await this.mountCompositionInPreview(compId, options.previewManager);
      options.onProgress?.(1, 1, selectedEntry);

      return {
        ok: true,
        session,
        workspace: this.getSnapshot(),
        batchReport: [
          {
            sourceLabel: pending.sourceLabel,
            candidateRelPath: selectedEntry,
            status: "imported",
            ok: true,
            compositionId: compId,
            title,
          },
        ],
      };
    }

    // Multi-candidate Folder/ZIP OR Add-to-project: isolate each selected candidate into its own working copy directory
    const report: BatchImportItemResult[] = [];
    const added: WorkspaceCompositionRecord[] = [];
    let filesAcc = 0;
    let bytesAcc = 0;

    try {
      for (let i = 0; i < selectedCandidates.length; i++) {
        const entryRel = selectedCandidates[i];
        options.onProgress?.(i, selectedCandidates.length, entryRel);

        const compId = this.allocateCompositionId(targetWs);
        const outcome = this.stageAndBuildSelectiveComposition({
          ws: targetWs,
          compositionId: compId,
          sourceDir: pending.workingDir,
          entryRel,
          sourceLabel: pending.sourceLabel,
          importKind: pending.importKind,
          baseTitle: `${pending.title} (${entryRel})`,
          sourceHint: `${pending.title}/${entryRel}`,
          existingRecords: [...Array.from(targetWs.compositions.values()), ...added],
          prevUsage: {
            compositionCount: prevCompCount + added.length,
            fileCount: prevUsage.fileCount,
            totalBytes: prevUsage.totalBytes,
          },
          addedFilesAcc: filesAcc,
          addedBytesAcc: bytesAcc,
        });

        if (!outcome.ok) {
          report.push(outcome.reportItem);
        } else {
          filesAcc += outcome.record.cachedFileCount;
          bytesAcc += outcome.record.cachedTotalBytes;
          added.push(outcome.record);
          report.push({
            sourceLabel: pending.sourceLabel,
            candidateRelPath: entryRel,
            status: "imported",
            ok: true,
            compositionId: outcome.record.compositionId,
            title: outcome.record.title,
          });
        }
        options.onProgress?.(i + 1, selectedCandidates.length, entryRel);
      }
    } finally {
      await purgeSessionDirectoryAsync(pending.workingDir).catch(() => {});
    }

    if (added.length === 0) {
      if (!isAdd) {
        purgeSessionDirectorySync(targetWs.projectTempRoot);
      }
      return {
        ok: false,
        batchReport: report,
        workspace: this.getSnapshot(),
        error: report[0]?.errorMessage || "Selected composition candidate(s) failed validation",
      };
    }

    return this.finalizeMultiOrAddedWorkspaceImport({
      targetWs,
      isReplacing: !isAdd,
      newlyAddedRecords: added,
      report,
      previewManager: options.previewManager,
      invalidateProjectFn: options.invalidateProjectFn,
    });
  }

  prepareFolderPendingImport(
    folderDir: string,
    isAddToProject: boolean
  ): PendingCandidateBatch {
    const tempScanDir = path.join(this.projectsBaseDir, `_scan_${crypto.randomUUID().slice(0, 12)}`);
    const staged = stageIsolatedFolderCopy(folderDir, tempScanDir);
    const candidateDetails = classifyHtmlCandidates(staged.workingDir, staged.htmlCandidates);
    return {
      pendingImportId: crypto.randomUUID(),
      workingDir: staged.workingDir,
      importKind: "folder",
      title: path.basename(folderDir),
      sourceLabel: folderDir,
      candidates: staged.htmlCandidates,
      candidateDetails,
      manifestDigestSha256: staged.manifestDigestSha256,
      fileCount: staged.fileCount,
      hashesByRelPath: staged.sourceSha256ByRelPath,
      isAddToProject,
    };
  }

  async prepareZipPendingImport(
    zipFilePath: string,
    isAddToProject: boolean
  ): Promise<PendingCandidateBatch> {
    const tempScanDir = path.join(this.projectsBaseDir, `_scan_${crypto.randomUUID().slice(0, 12)}`);
    const extracted = await extractZipSecurely(zipFilePath, tempScanDir);
    const candidates = discoverHtmlCandidates(extracted.targetDir);
    if (candidates.length === 0) {
      await purgeSessionDirectoryAsync(extracted.targetDir).catch(() => {});
      throw new Error("No .html or .htm entry composition found inside ZIP archive");
    }
    const candidateDetails = classifyHtmlCandidates(extracted.targetDir, candidates);
    return {
      pendingImportId: crypto.randomUUID(),
      workingDir: extracted.targetDir,
      importKind: "zip",
      title: path.basename(zipFilePath),
      sourceLabel: zipFilePath,
      candidates,
      candidateDetails,
      manifestDigestSha256: extracted.manifestDigestSha256,
      fileCount: extracted.fileCount,
      hashesByRelPath: extracted.fileSha256ByRelPath,
      isAddToProject,
    };
  }

  /**
   * Mounts one composition from this workspace inside PreviewContainerManager WITHOUT
   * disposing other compositions' working copies or cancelling RenderQueue jobs.
   */
  async mountCompositionInPreview(
    compositionId: string,
    previewManager: PreviewContainerManager
  ): Promise<PreviewSessionInfo> {
    const ws = this.workspace;
    if (!ws) throw new Error("No active project workspace");
    const comp = ws.compositions.get(compositionId);
    if (!comp) throw new Error(`Composition "${compositionId}" not found in workspace`);
    if (!comp.preflight.ok) {
      throw new Error(
        `Composition "${comp.title}" has unresolved offline dependencies or preflight blockers and cannot mount in Preview yet.`
      );
    }

    await previewManager.disposeActiveSession({ preserveWorkingCopy: true });

    const mounted = await previewManager.openVerifiedDirectory(comp.stageDir, {
      projectId: ws.projectId,
      compositionId: comp.compositionId,
      entryFile: comp.entryFile,
      title: comp.title,
      sourceMode: comp.sourceMode,
      importKind: comp.importKind,
      sourceDigestSha256: comp.sourceDigestSha256,
      sourceFileCount: comp.sourceFileCount,
      hashesByRelPath: comp.hashesByRelPath,
      workingCopyModified: comp.workingCopyModified,
      ownedTempDir: comp.ownedWorkingDir,
      ownsTempDirLifecycle: false,
      precomputedPreflight: comp.preflight,
      precomputedAssetTree: comp.assetTree,
    });

    if (!mounted.ok) {
      throw new Error(
        `Failed to mount composition "${comp.title}" in preview: ${mounted.preflight.blockers.map((b) => b.message).join("; ")}`
      );
    }

    ws.activeCompositionId = comp.compositionId;
    comp.preflight = {
      ...mounted.session.preflight,
      dependencyScan: mounted.session.preflight.dependencyScan ?? comp.preflight.dependencyScan,
    };
    comp.assetTree = mounted.session.assetTree;
    comp.analysis = mounted.session.analysis ?? comp.analysis;
    comp.width = mounted.session.width;
    comp.height = mounted.session.height;
    comp.durationSec = mounted.session.durationSec;
    comp.fps = mounted.session.fps;
    comp.totalFrames = mounted.session.totalFrames;
    comp.markersSec = mounted.session.markersSec;

    return mounted.session;
  }

  /**
   * Switches active composition cleanly. Compositions awaiting offline dependency/snapshot
   * resolution cannot mount in Preview yet, so Preview is disposed and their preflight/dependency
   * state is returned for resolution in the right panel.
   */
  async switchActiveComposition(
    compositionId: string,
    previewManager: PreviewContainerManager
  ): Promise<{
    session: PreviewSessionInfo | null;
    preflight?: PreflightResult;
    assetTree?: AssetTreeNode[];
    analysis?: CompositionAnalysisReport;
    dependencyStatus?: CompositionDependencyStatus;
    restoredExportSettings?: ProjectExportSettings;
  }> {
    const ws = this.workspace;
    if (!ws) throw new Error("No active project workspace");
    const comp = ws.compositions.get(compositionId);
    if (!comp) throw new Error(`Composition "${compositionId}" not found in workspace`);

    const isRenderLocked = comp.activeJobIds.length > 0 || comp.queuedJobIds.length > 0;
    if (!comp.preflight.ok) {
      await previewManager.disposeActiveSession({ preserveWorkingCopy: true });
      ws.activeCompositionId = comp.compositionId;
      return {
        session: null,
        preflight: comp.preflight,
        assetTree: comp.assetTree,
        analysis: comp.analysis,
        dependencyStatus: this.getCompositionDependencyStatus(comp.compositionId, isRenderLocked) ?? undefined,
        restoredExportSettings: comp.exportSettings,
      };
    }

    const session = await this.mountCompositionInPreview(compositionId, previewManager);
    return {
      session,
      dependencyStatus: this.getCompositionDependencyStatus(comp.compositionId, isRenderLocked) ?? undefined,
      restoredExportSettings: comp.exportSettings,
    };
  }

  updateCompositionExportSettings(
    compositionId: string,
    settings: ProjectExportSettings
  ): ProjectWorkspaceSnapshot {
    const ws = this.workspace;
    if (!ws) throw new Error("No active project workspace");
    const comp = ws.compositions.get(compositionId);
    if (!comp) throw new Error(`Composition "${compositionId}" not found`);
    comp.exportSettings = {
      ...settings,
      fps: settings.fps ? { ...settings.fps } : null,
    };
    comp.isDirty = true;
    ws.isDirty = true;
    this.evaluateAndSyncParityEvidence(comp);
    comp.cachedDependencySummary = this.computeLightweightDepSummary(comp);
    return this.getSnapshot()!;
  }

  private areExportSettingsEqual(
    a: ProjectExportSettings,
    b: ProjectExportSettings
  ): boolean {
    if (a.format !== b.format || a.quality !== b.quality || a.fpsMode !== b.fpsMode) {
      return false;
    }
    if ((a.crf ?? null) !== (b.crf ?? null)) return false;
    if (!a.fps && !b.fps) return true;
    if (!a.fps || !b.fps) return false;
    return a.fps.num === b.fps.num && a.fps.den === b.fps.den;
  }

  markCompositionDirtyFromUi(
    isDirty: boolean,
    exportSettings: ProjectExportSettings | null
  ): void {
    const ws = this.workspace;
    if (!ws) return;
    const comp = this.getActiveComposition();
    if (comp) {
      if (exportSettings) {
        const isSpuriousUnset =
          exportSettings.fpsMode === "unset" && comp.exportSettings.fpsMode !== "unset" && comp.fps !== null;
        if (!isSpuriousUnset && !this.areExportSettingsEqual(comp.exportSettings, exportSettings)) {
          comp.exportSettings = {
            ...exportSettings,
            fps: exportSettings.fps ? { ...exportSettings.fps } : null,
          };
          this.evaluateAndSyncParityEvidence(comp);
          comp.cachedDependencySummary = this.computeLightweightDepSummary(comp);
        }
      }
      if (isDirty) {
        comp.isDirty = true;
        ws.isDirty = true;
      } else {
        ws.isDirty = Array.from(ws.compositions.values()).some((c) => c.isDirty);
      }
    } else {
      ws.isDirty = isDirty;
    }
  }

  recordJobOutcomeForComposition(item: RenderQueueItemSnapshot, result: RenderJobResult): void {
    const ws = this.workspace;
    if (!ws || item.projectId !== ws.projectId || !item.compositionId) return;
    const comp = ws.compositions.get(item.compositionId);
    if (!comp) return;
    if (comp.handledTerminalJobIds.has(item.jobId)) return;
    comp.handledTerminalJobIds.add(item.jobId);

    if (result.status === "complete") {
      // Only mark as rendered after verifying the finalized output file exists on disk with > 0 bytes.
      const outPath = result.outputPath || item.outputPath;
      let outputVerified = false;
      try {
        outputVerified = Boolean(outPath && fs.existsSync(outPath) && fs.statSync(outPath).size > 0);
      } catch {
        outputVerified = false;
      }
      comp.lastTerminalRenderStatus = outputVerified ? "rendered" : "failed";
    } else if (result.status === "cancelled") {
      comp.lastTerminalRenderStatus = "cancelled";
    } else {
      comp.lastTerminalRenderStatus = "failed";
    }
    comp.renderStatus = this.computeDerivedRenderStatus(comp);
  }

  private computeDerivedRenderStatus(comp: WorkspaceCompositionRecord): CompositionRenderStatus {
    if (comp.activeJobIds.length > 0) return "rendering";
    if (comp.queuedJobIds.length > 0 || comp.waitingJobIds.length > 0) return "queued";
    return comp.lastTerminalRenderStatus;
  }

  syncQueueSnapshot(
    queueSnapshot: RenderQueueSnapshot,
    batchState?: BatchRenderStateSnapshot | null
  ): void {
    const ws = this.workspace;
    if (!ws) return;
    for (const comp of ws.compositions.values()) {
      comp.activeJobIds = [];
      comp.queuedJobIds = [];
      comp.waitingJobIds = [];
    }
    for (const item of queueSnapshot.items) {
      if (item.projectId !== ws.projectId || !item.compositionId) continue;
      const comp = ws.compositions.get(item.compositionId);
      if (!comp) continue;
      if (item.status === "rendering") {
        comp.activeJobIds.push(item.jobId);
      } else if (item.status === "queued") {
        comp.queuedJobIds.push(item.jobId);
      }
    }
    if (batchState) {
      for (const bj of batchState.jobs) {
        const comp = ws.compositions.get(bj.compositionId);
        if (!comp) continue;
        if (bj.status === "waiting_submission") {
          comp.waitingJobIds.push(bj.jobId);
        } else if (bj.status === "cancelled" && !comp.handledTerminalJobIds.has(bj.jobId)) {
          comp.handledTerminalJobIds.add(bj.jobId);
          comp.lastTerminalRenderStatus = "cancelled";
        }
      }
    }
    for (const comp of ws.compositions.values()) {
      comp.renderStatus = this.computeDerivedRenderStatus(comp);
    }
  }

  async applyDiagnosticFixToActiveComposition(
    sessionId: string,
    proposalId: string,
    previewManager: PreviewContainerManager,
    hasPendingOrActiveRender: (projectId: string, compositionId: string) => boolean
  ): Promise<ApplyDiagnosticFixResult> {
    const ws = this.workspace;
    const comp = this.getActiveComposition();
    if (!ws || !comp) {
      return { ok: false, error: UI_STRINGS.mainMessages.noActiveComposition };
    }
    if (hasPendingOrActiveRender(ws.projectId, comp.compositionId)) {
      return {
        ok: false,
        error: UI_STRINGS.mainMessages.cancelRendersBeforeApply,
      };
    }

    const res = await previewManager.confirmApplyDiagnosticFix(sessionId, proposalId);
    if (res.ok && res.session) {
      comp.workingCopyModified = true;
      comp.isDirty = true;
      ws.isDirty = true;
      comp.preflight = res.session.preflight;
      comp.assetTree = res.session.assetTree;
      if (res.session.analysis) comp.analysis = res.session.analysis;
      comp.width = res.session.width;
      comp.height = res.session.height;
      comp.durationSec = res.session.durationSec;
      comp.fps = res.session.fps;
      comp.totalFrames = res.session.totalFrames;
      const stats = this.recomputeRecordContentSize(comp);
      comp.cachedFileCount = stats.fileCount;
      comp.cachedTotalBytes = stats.totalBytes;
      comp.parityEvidence = null;
      comp.cachedDependencySummary = this.computeLightweightDepSummary(comp);
    }
    return res;
  }

  syncActiveCompositionFromRefresh(params: {
    preflight: PreflightResult;
    assetTree: AssetTreeNode[];
    analysis: CompositionAnalysisReport;
  }): void {
    const comp = this.getActiveComposition();
    if (!comp) return;
    comp.preflight = params.preflight;
    comp.assetTree = params.assetTree;
    comp.analysis = params.analysis;
  }

  async removeComposition(
    compositionId: string,
    previewManager: PreviewContainerManager,
    invalidateScopeFn: (projectId: string, compositionId: string) => Promise<void>
  ): Promise<{
    nextActiveSession?: PreviewSessionInfo | null;
    preflight?: PreflightResult;
    assetTree?: AssetTreeNode[];
    analysis?: CompositionAnalysisReport;
    dependencyStatus?: CompositionDependencyStatus;
    workspace: ProjectWorkspaceSnapshot | null;
  }> {
    const ws = this.workspace;
    if (!ws) throw new Error("No active project workspace");
    const comp = ws.compositions.get(compositionId);
    if (!comp) throw new Error(`Composition "${compositionId}" not found in workspace`);

    await invalidateScopeFn(ws.projectId, compositionId);

    const wasActive = ws.activeCompositionId === compositionId;
    if (wasActive) {
      await previewManager.disposeActiveSession({ preserveWorkingCopy: true });
    }

    ws.compositions.delete(compositionId);
    ws.isDirty = true;

    if (comp.ownedWorkingDir) {
      await purgeSessionDirectoryAsync(comp.ownedWorkingDir).catch(() => {});
    }

    if (ws.compositions.size === 0) {
      ws.activeCompositionId = null;
      const rootToPurge = ws.projectTempRoot;
      this.workspace = null;
      await purgeSessionDirectoryAsync(rootToPurge).catch(() => {});
      return { nextActiveSession: null, workspace: null };
    }

    if (wasActive) {
      const nextComp = Array.from(ws.compositions.values())[0];
      if (!nextComp.preflight.ok) {
        ws.activeCompositionId = nextComp.compositionId;
        const isRenderLocked = nextComp.activeJobIds.length > 0 || nextComp.queuedJobIds.length > 0;
        return {
          nextActiveSession: null,
          preflight: nextComp.preflight,
          assetTree: nextComp.assetTree,
          analysis: nextComp.analysis,
          dependencyStatus:
            this.getCompositionDependencyStatus(nextComp.compositionId, isRenderLocked) ?? undefined,
          workspace: this.getSnapshot(),
        };
      }
      const nextSession = await this.mountCompositionInPreview(nextComp.compositionId, previewManager);
      return { nextActiveSession: nextSession, workspace: this.getSnapshot() };
    }

    return { workspace: this.getSnapshot() };
  }

  async closeWorkspace(
    invalidateProjectFn: (projectId: string) => Promise<void>,
    previewManager: PreviewContainerManager
  ): Promise<void> {
    this.pendingDependencyOps.clear();
    const current = this.workspace;
    if (!current) {
      await previewManager.disposeActiveSession();
      return;
    }
    this.workspace = null;
    this.consentLedger.revokeInMemoryConsentsForKey(current.projectId);
    await invalidateProjectFn(current.projectId);
    await previewManager.disposeActiveSession({ preserveWorkingCopy: true });
    await purgeSessionDirectoryAsync(current.projectTempRoot).catch(() => {});
  }

  async saveWorkspaceToPath(params: {
    targetMfprojPath: string;
    appVersion: string;
    projectTitle?: string;
    activeExportSettingsOverride?: ProjectExportSettings;
    atomicHooks?: AtomicWriteHooks;
  }) {
    const ws = this.workspace;
    if (!ws || ws.compositions.size === 0) {
      throw new Error("No compositions in active project to save");
    }

    const activeComp = this.getActiveComposition();
    if (activeComp && params.activeExportSettingsOverride) {
      activeComp.exportSettings = {
        ...params.activeExportSettingsOverride,
        fps: params.activeExportSettingsOverride.fps
          ? { ...params.activeExportSettingsOverride.fps }
          : null,
      };
    }

    const resolvedTitle =
      params.projectTitle?.trim() ||
      (ws.targetMfprojPath ? ws.projectTitle : path.parse(params.targetMfprojPath).name) ||
      ws.projectTitle ||
      "MF Motion Project";

    const items: SaveCompositionInputItem[] = Array.from(ws.compositions.values()).map((c) => ({
      compositionId: c.compositionId,
      compositionTitle: c.title,
      importKind: c.importKind,
      sourceMode: c.sourceMode,
      stageDir: c.stageDir,
      entryFile: c.entryFile,
      workingCopyModified: c.workingCopyModified,
      sourceDigestSha256: c.sourceDigestSha256,
      preflight: c.preflight,
      exportSettings: c.exportSettings,
    }));

    const outcome = await saveProjectArchive({
      targetMfprojPath: params.targetMfprojPath,
      appVersion: params.appVersion,
      projectTitle: resolvedTitle,
      createdAtIso: ws.createdAtIso,
      activeCompositionId: ws.activeCompositionId ?? items[0].compositionId,
      compositions: items,
      externalAllowlist: ws.externalAllowlist,
      atomicHooks: params.atomicHooks,
    });

    ws.targetMfprojPath = params.targetMfprojPath;
    ws.projectTitle = outcome.manifest.projectTitle;
    ws.createdAtIso = outcome.manifest.createdAtIso;
    ws.updatedAtIso = outcome.manifest.updatedAtIso;
    ws.saveWarnings = outcome.warnings;
    ws.isDirty = false;
    for (const comp of ws.compositions.values()) {
      comp.isDirty = false;
    }

    return {
      outcome,
      workspace: this.getSnapshot()!,
      project: this.getProjectSummary()!,
    };
  }

  async openWorkspaceFromPath(params: {
    mfprojPath: string;
    previewManager: PreviewContainerManager;
    invalidateProjectFn: (projectId: string) => Promise<void>;
  }): Promise<
    | {
        ok: true;
        session: PreviewSessionInfo;
        workspace: ProjectWorkspaceSnapshot;
        project: ProjectSessionSummary;
        restoredExportSettings: ProjectExportSettings;
      }
    | { ok: false; errorCode?: string; error: string }
  > {
    const newProjectId = `proj_${crypto.randomUUID().slice(0, 12)}`;
    const newProjectRoot = path.join(this.projectsBaseDir, newProjectId);

    const bundle = await openProjectArchive(params.mfprojPath, newProjectRoot);
    const openedAllowlist = bundle.manifest.externalAllowlist ?? [];
    const consentGrantedOnOpen =
      openedAllowlist.length === 0
        ? false
        : this.consentLedger.hasValidConsent(`mfproj:${bundle.archiveSha256}`, openedAllowlist);
    const nextWs: WorkspaceState = {
      projectId: newProjectId,
      projectTempRoot: bundle.extractedRootDir,
      projectTitle: bundle.manifest.projectTitle,
      targetMfprojPath: params.mfprojPath,
      createdAtIso: bundle.manifest.createdAtIso,
      updatedAtIso: bundle.manifest.updatedAtIso,
      saveWarnings: [],
      isDirty: false,
      activeCompositionId: null,
      compositions: new Map<string, WorkspaceCompositionRecord>(),
      nextCompSeq: 0,
      externalAllowlist: openedAllowlist,
      externalConsentGranted: consentGrantedOnOpen,
    };

    try {
      let maxSeq = 0;
      for (const entry of bundle.compositions) {
        const rec = entry.record;
        const m = /^comp[-_](\d+)$/.exec(rec.compositionId);
        if (m) maxSeq = Math.max(maxSeq, Number(m[1]));

        const built = this.buildCompositionRecord({
          ws: nextWs,
          compositionId: rec.compositionId,
          title: rec.title,
          sourceHint: `${path.basename(params.mfprojPath)}::${rec.contentRoot}/${rec.entryFile}`,
          stageDir: entry.contentDir,
          ownedWorkingDir: entry.contentDir,
          entryFile: rec.entryFile,
          importKind: rec.importKind,
          sourceMode: "working_copy",
          sourceDigestSha256: entry.sourceDigestSha256,
          hashesByRelPath: rec.fileSha256ByRelPath,
          workingCopyModified: rec.workingCopyModified,
          exportSettings: rec.exportSettings,
        });

        if (!built.ok) {
          throw new Error(
            `Reopened composition "${rec.title}" failed offline preflight: ${built.preflight.blockers.map((b) => `[${b.code}] ${b.message}`).join("; ")}`
          );
        }

        nextWs.compositions.set(rec.compositionId, built.record);
      }

      nextWs.nextCompSeq = Math.max(maxSeq, nextWs.compositions.size);
      nextWs.activeCompositionId = nextWs.compositions.has(bundle.manifest.activeCompositionId)
        ? bundle.manifest.activeCompositionId
        : Array.from(nextWs.compositions.keys())[0];

      // Only tear down old workspace AFTER new .mfproj workspace is 100% validated!
      await this.closeWorkspace(params.invalidateProjectFn, params.previewManager);
      this.workspace = nextWs;

      const activeId = nextWs.activeCompositionId!;
      const activeComp = nextWs.compositions.get(activeId)!;
      const session = await this.mountCompositionInPreview(activeId, params.previewManager);

      return {
        ok: true,
        session,
        workspace: this.getSnapshot()!,
        project: this.getProjectSummary()!,
        restoredExportSettings: activeComp.exportSettings,
      };
    } catch (err) {
      purgeSessionDirectorySync(bundle.extractedRootDir);
      throw err;
    }
  }

  getCompositionDependencyStatus(
    compositionId: string,
    isRenderLocked: boolean
  ): CompositionDependencyStatus | null {
    const ws = this.workspace;
    if (!ws) return null;
    const comp = ws.compositions.get(compositionId);
    if (!comp) return null;
    const parityValid = this.evaluateAndSyncParityEvidence(comp);
    const usage = this.getCumulativeQuotaUsage();
    const status = buildCompositionDependencyStatus({
      compositionId: comp.compositionId,
      stageDir: comp.stageDir,
      entryFile: comp.entryFile,
      sourceMode: comp.sourceMode,
      preflight: comp.preflight,
      catalog: this.catalogService,
      cache: this.dependencyCache,
      resolver: this.onDemandResolver,
      quotaFilesUsed: usage.fileCount,
      quotaBytesUsed: usage.totalBytes,
      isRenderLocked,
      parityVerifiedWebGlOrPixi: parityValid,
      parityEvidence: comp.parityEvidence,
      lastParityError: comp.lastParityError,
    });
    comp.cachedDependencySummary = {
      primaryUxState: status.primaryUxState,
      renderReadiness: status.renderReadiness,
      hasPortableLock: status.hasPortableLock,
      unresolvedCount: status.candidateActions.length,
    };
    return status;
  }

  /**
   * Binds automated parity verification evidence to this composition ONLY after validating
   * passing sample measurements + exact live content, lockfile, and export profile hashes.
   */
  attachAutomatedParityEvidence(
    compositionId: string,
    evidence: WebGlParityEvidenceRecord
  ): CompositionDependencyStatus {
    const comp = this.getComposition(compositionId);
    if (!comp) {
      throw new Error(`Composition "${compositionId}" not found in workspace`);
    }
    const scan =
      comp.preflight.dependencyScan ??
      scanCompositionDependencies(comp.stageDir, { entryFile: comp.entryFile });
    if (scan.hasUnsupportedPixiEsm) {
      throw new Error(
        "UNSUPPORTED_FOR_EXPORT: PixiJS ESM (pixi.min.mjs) is unsupported in Sprint 9 strict-CSP runtime and cannot receive Render Ready."
      );
    }
    const binding = this.computeCompositionBindingForRecord(comp);
    if (!isWebGlParityEvidenceValid(evidence, binding, comp.exportSettings.format)) {
      throw new Error(
        "PARITY_EVIDENCE_INVALID: Evidence must pass approved thresholds and match active project, composition, source SHA-256, lockfile SHA-256, and export runtime profile."
      );
    }
    comp.parityEvidence = evidence;
    comp.lastParityError = null;
    const status = this.getCompositionDependencyStatus(
      compositionId,
      comp.activeJobIds.length > 0 || comp.queuedJobIds.length > 0
    );
    if (!status) {
      throw new Error("Failed to rebuild composition dependency status after parity attachment");
    }
    return status;
  }

  invalidateCompositionParityEvidence(compositionId: string): CompositionDependencyStatus | null {
    const comp = this.getComposition(compositionId);
    if (!comp) return null;
    comp.parityEvidence = null;
    return this.getCompositionDependencyStatus(
      compositionId,
      comp.activeJobIds.length > 0 || comp.queuedJobIds.length > 0
    );
  }

  async verifyCompositionWebGlParityAutomated(params: {
    compositionId: string;
    previewManager: PreviewContainerManager;
    renderCoordinator: RenderCoordinator;
    onStageProgress?: (ev: import("../../shared/previewContracts.js").ParityVerificationProgressEvent) => void;
  }): Promise<{
    ok: boolean;
    dependencyStatus: CompositionDependencyStatus | null;
    parityEvidence?: WebGlParityEvidenceRecord;
    error?: string;
  }> {
    const comp = this.getComposition(params.compositionId);
    if (!comp) {
      return {
        ok: false,
        dependencyStatus: null,
        error: UI_STRINGS.mainMessages.compositionNotFound(params.compositionId),
      };
    }
    if (!comp.preflight.ok) {
      comp.lastParityError = UI_STRINGS.mainMessages.parityNeedsPreflight;
      return {
        ok: false,
        dependencyStatus: this.getCompositionDependencyStatus(
          comp.compositionId,
          comp.activeJobIds.length > 0 || comp.queuedJobIds.length > 0
        ),
        error: comp.lastParityError,
      };
    }
    const scan =
      comp.preflight.dependencyScan ??
      scanCompositionDependencies(comp.stageDir, { entryFile: comp.entryFile });
    if (scan.hasUnsupportedPixiEsm) {
      comp.lastParityError = UI_STRINGS.mainMessages.unsupportedPixiEsmError;
      return {
        ok: false,
        dependencyStatus: this.getCompositionDependencyStatus(
          comp.compositionId,
          comp.activeJobIds.length > 0 || comp.queuedJobIds.length > 0
        ),
        error: comp.lastParityError,
      };
    }

    comp.lastParityError = null;
    const run = await runAutomatedCompositionParityVerification({
      projectId: comp.projectId,
      compositionId: comp.compositionId,
      stageDir: comp.stageDir,
      entryFile: comp.entryFile,
      width: comp.width,
      height: comp.height,
      compFps: comp.fps,
      exportSettings: comp.exportSettings,
      previewManager: params.previewManager,
      renderCoordinator: params.renderCoordinator,
      onStageProgress: params.onStageProgress,
    });

    if (!run.ok || !run.evidence) {
      comp.parityEvidence = null;
      comp.lastParityError = run.error ?? UI_STRINGS.mainMessages.parityVerifyFailed;
      return {
        ok: false,
        dependencyStatus: this.getCompositionDependencyStatus(
          comp.compositionId,
          comp.activeJobIds.length > 0 || comp.queuedJobIds.length > 0
        ),
        error: comp.lastParityError,
      };
    }

    comp.lastParityError = null;
    const status = this.attachAutomatedParityEvidence(comp.compositionId, run.evidence);
    return {
      ok: true,
      dependencyStatus: status,
      parityEvidence: run.evidence,
    };
  }

  cancelPendingDependencyOp(proposalId?: string): void {
    if (proposalId) {
      this.pendingDependencyOps.delete(proposalId);
    } else {
      this.pendingDependencyOps.clear();
    }
  }

  /**
   * Promotes an `original_file` single HTML composition into an isolated `working_copy`
   * directory under `projectTempRoot/comps/<compositionId>`, copying ONLY entry HTML,
   * preflight-verified local assets, stylesheets, and static local fetch targets.
   * Original HTML and sibling host files are NEVER modified.
   */
  promoteOriginalCompositionToWorkingCopy(
    compositionId: string,
    hasPendingOrActiveRender: (projectId: string, compositionId: string) => boolean
  ): { promoted: boolean; workingDir: string } {
    const ws = this.workspace;
    if (!ws) throw new Error("No active project workspace");
    const comp = ws.compositions.get(compositionId);
    if (!comp) throw new Error(`Composition "${compositionId}" not found in workspace`);

    if (hasPendingOrActiveRender(ws.projectId, comp.compositionId)) {
      throw new Error(
        "RENDER_QUEUE_LOCKED: Cancel or finish active/queued render jobs for this composition before promoting or modifying dependencies."
      );
    }

    if (comp.sourceMode === "working_copy" && comp.ownedWorkingDir) {
      return { promoted: false, workingDir: comp.ownedWorkingDir };
    }

    const compDir = path.join(ws.projectTempRoot, "comps", comp.compositionId);
    const stagingDir = path.join(
      ws.projectTempRoot,
      "comps",
      `.promote-${comp.compositionId}-${crypto.randomUUID().slice(0, 8)}`
    );

    try {
      const collected = collectCompositionContentForSave({
        sourceMode: "original_file",
        stageDir: comp.stageDir,
        entryFile: comp.entryFile,
        contentRoot: `content/${comp.compositionId}`,
        preflight: comp.preflight,
      });

      const otherUsage = this.getUsageExcludingComposition(comp.compositionId);
      const itemBytes = collected.files.reduce((sum, f) => sum + f.sizeBytes, 0);
      if (otherUsage.fileCount + collected.files.length > MAX_PROJECT_FILES - 1) {
        throw new Error(`Cumulative file quota (${MAX_PROJECT_FILES - 1}) exceeded during promotion`);
      }
      if (otherUsage.totalBytes + itemBytes > MAX_PROJECT_BYTES) {
        throw new Error(`Cumulative size quota (${MAX_PROJECT_BYTES} B) exceeded during promotion`);
      }

      fs.mkdirSync(stagingDir, { recursive: true });
      const realStaging = fs.realpathSync(stagingDir);
      const hashesByRelPath: Record<string, string> = {};
      for (const f of collected.files) {
        const dst = path.join(realStaging, ...f.relInComp.split("/"));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(f.sourcePath, dst);
        hashesByRelPath[f.relInComp] = computeFileSha256Sync(dst);
      }
      applyReadOnlyAttributeSync(realStaging);

      if (fs.existsSync(compDir)) {
        purgeSessionDirectorySync(compDir);
      }
      fs.renameSync(realStaging, compDir);
      const finalRealDir = fs.realpathSync(compDir);

      const rebuilt = this.buildCompositionRecord({
        ws,
        compositionId: comp.compositionId,
        title: comp.title,
        sourceHint: comp.sourceHint,
        stageDir: finalRealDir,
        ownedWorkingDir: finalRealDir,
        entryFile: comp.entryFile,
        importKind: comp.importKind,
        sourceMode: "working_copy",
        sourceDigestSha256: computeManifestDigestSha256(Object.entries(hashesByRelPath)),
        hashesByRelPath,
        workingCopyModified: comp.workingCopyModified,
        exportSettings: comp.exportSettings,
        allowBlockedExternalDependencyRecord: !comp.preflight.ok,
      });
      if (!rebuilt.ok) {
        throw new Error("Promoted working copy failed validation");
      }

      rebuilt.record.isDirty = true;
      rebuilt.record.parityEvidence = comp.parityEvidence;
      this.evaluateAndSyncParityEvidence(rebuilt.record);
      ws.compositions.set(comp.compositionId, rebuilt.record);
      ws.isDirty = true;
      return { promoted: true, workingDir: finalRealDir };
    } catch (err) {
      purgeSessionDirectorySync(stagingDir);
      throw err;
    }
  }

  private getUsageExcludingComposition(excludedCompId: string): { fileCount: number; totalBytes: number } {
    if (!this.workspace) return { fileCount: 0, totalBytes: 0 };
    let fileCount = 0;
    let totalBytes = 0;
    for (const c of this.workspace.compositions.values()) {
      if (c.compositionId === excludedCompId) continue;
      fileCount += c.cachedFileCount;
      totalBytes += c.cachedTotalBytes;
    }
    return { fileCount, totalBytes };
  }

  async previewDependencyResolution(
    params: {
      compositionId: string;
      findingId: string;
      userApproved?: boolean;
      overrideTestResolverOpts?: Pick<
        OnDemandDownloadRequest,
        "fetchImpl" | "overrideSourceUrlsForTest" | "allowLocalHttpForTest" | "timeoutMs"
      >;
    },
    hasPendingOrActiveRender: (projectId: string, compositionId: string) => boolean
  ): Promise<PreviewDependencyResolveResult> {
    const ws = this.workspace;
    if (!ws) return { ok: false, error: UI_STRINGS.mainMessages.noActiveWorkspace };
    const comp = ws.compositions.get(params.compositionId);
    if (!comp) return { ok: false, error: UI_STRINGS.mainMessages.compositionNotFound(params.compositionId) };

    const isLocked = hasPendingOrActiveRender(ws.projectId, comp.compositionId);
    if (isLocked) {
      return {
        ok: false,
        error: UI_STRINGS.mainMessages.cancelRendersBeforeResolve,
      };
    }

    const status = this.getCompositionDependencyStatus(comp.compositionId, false);
    if (!status) return { ok: false, error: UI_STRINGS.mainMessages.depStatusUnavailable };

    const action = status.candidateActions.find((a) => a.findingId === params.findingId);
    const finding = status.scan.findings.find((f) => f.id === params.findingId);
    if (!action || !finding) {
      return { ok: false, error: UI_STRINGS.mainMessages.depFindingNotFound(params.findingId) };
    }

    if (action.resolutionChannel === "user_package_only" || action.resolutionChannel === "blocked") {
      return {
        ok: false,
        dependencyStatus: status,
        error: action.consentReason || UI_STRINGS.mainMessages.depNeedsLocalPkg,
      };
    }

    let pkgName = action.packageName;
    let version = action.resolvedVersion!;
    let license = "MIT";
    let entrySubpath = action.targetSubpath!;
    let sourceKind: PendingDependencyResolutionOp["sourceKind"] = "bundled_catalog";
    let sourceOrigin = `bundled_catalog:${pkgName}@${version}`;
    let files: MaterializeInputFile[];
    let importMapPrefix: { prefixKey: string; targetRelDir: string } | undefined;

    if (action.resolutionChannel === "bundled_catalog") {
      const bundled = this.catalogService.findBundledPackage(pkgName, version);
      if (!bundled) return { ok: false, error: UI_STRINGS.mainMessages.bundledNotFound(pkgName, version) };
      const formatMode =
        finding.sourceKind === "importmap" ||
        finding.sourceKind === "esm_import" ||
        finding.sourceKind === "dynamic_import"
          ? "esm"
          : "auto";
      const subset = this.catalogService.selectRuntimeSubset(bundled, formatMode);
      files = this.catalogService.readVerifiedCatalogFiles(subset.files).map((x) => ({
        targetRelPath: x.spec.targetRelPath,
        data: x.data,
        expectedSha256: x.spec.sha256,
      }));
      entrySubpath = subset.entryFile.targetRelPath;
      license = bundled.license;
    } else {
      const curated = this.onDemandResolver.describeAllowlistedCandidate(
        pkgName,
        version,
        finding.resolvedSubpath
      );
      if (!curated) {
        return { ok: false, error: UI_STRINGS.mainMessages.curatedPolicyMissing(pkgName, version) };
      }

      const requiredPaths = curated.files.map((x) => x.subpath);
      const cached = this.dependencyCache.verifyAndReadCachedFiles(pkgName, version, requiredPaths);

      if (!cached.ok && !params.userApproved) {
        const consentRequest: DependencyConsentRequest = {
          findingId: params.findingId,
          packageName: pkgName,
          version,
          subpath: curated.entryRelPath,
          sourceHost: action.consentHost ?? "cdn.jsdelivr.net / unpkg.com",
          totalBytes: action.estimatedBytes ?? 0,
          fileCount: curated.files.length,
          license: curated.license,
          reason: action.consentReason ?? UI_STRINGS.mainMessages.allowCuratedDownload(curated.displayName),
        };
        return {
          ok: false,
          consentRequired: true,
          consentRequest,
          dependencyStatus: status,
        };
      }

      const resolved = await this.onDemandResolver.resolveCuratedOnDemand({
        packageName: pkgName,
        exactVersion: version,
        subpath: finding.resolvedSubpath,
        userApproved: Boolean(params.userApproved),
        ...params.overrideTestResolverOpts,
      });
      pkgName = resolved.packageName;
      version = resolved.version;
      license = resolved.license;
      entrySubpath = resolved.entrySubpath;
      sourceKind = resolved.fromCache ? "main_cache" : "on_demand_resolver";
      sourceOrigin = resolved.sourceOrigin;
      files = resolved.files;
      if (pkgName === "three" && curated.entryRelPath.includes("examples/jsm/")) {
        importMapPrefix = {
          prefixKey: "three/addons/",
          targetRelDir: `.mf-deps/${pkgName}/${version}/examples/jsm`,
        };
      }
    }

    // Collect ALL matching CDN refs in this composition for the same package + policy
    const matchingRefs = status.scan.findings
      .filter(
        (f) =>
          f.isExternal &&
          f.packageName === pkgName &&
          f.resolvedCatalogVersion === version &&
          Boolean(f.rawSpecifier) &&
          (action.resolutionChannel === "bundled_catalog"
            ? f.canResolveViaCatalog
            : f.resolvedSubpath === finding.resolvedSubpath)
      )
      .map((f) => f.rawSpecifier);

    const originalReferences = Array.from(new Set([finding.rawSpecifier, ...matchingRefs]));
    const localEntryRelPath = `.mf-deps/${pkgName}/${version}/${entrySubpath}`;
    const companionScriptRelPaths =
      pkgName === "pixi.js" &&
      files.some((f) => f.targetRelPath === "dist/packages/unsafe-eval.min.js") &&
      !localEntryRelPath.endsWith(".mjs")
        ? [`.mf-deps/${pkgName}/${version}/dist/packages/unsafe-eval.min.js`]
        : undefined;

    const rewritePlan = buildDependencyRewritePlan({
      stageDir: comp.stageDir,
      entryFile: comp.entryFile,
      packageName: pkgName,
      version,
      originalReferences,
      localEntryRelPath,
      companionScriptRelPaths,
      importMapPrefixMapping: importMapPrefix,
    });

    this.pendingDependencyOps.set(rewritePlan.preview.proposalId, {
      proposalId: rewritePlan.preview.proposalId,
      compositionId: comp.compositionId,
      kind: "catalog_or_on_demand",
      packageName: pkgName,
      version,
      sourceKind,
      sourceOrigin,
      license,
      originalReferences,
      entrySubpath,
      files,
      rewritePlan,
    });

    return {
      ok: true,
      preview: rewritePlan.preview,
      dependencyStatus: status,
    };
  }

  async previewUserPackageAttachment(
    params: {
      compositionId: string;
      filePath: string;
      targetPackageName?: string;
    },
    hasPendingOrActiveRender: (projectId: string, compositionId: string) => boolean
  ): Promise<{ ok: boolean; preview?: DiagnosticCodeDiffPreview; dependencyStatus?: CompositionDependencyStatus; error?: string }> {
    const ws = this.workspace;
    if (!ws) return { ok: false, error: UI_STRINGS.mainMessages.noActiveWorkspace };
    const comp = ws.compositions.get(params.compositionId);
    if (!comp) return { ok: false, error: UI_STRINGS.mainMessages.compositionNotFound(params.compositionId) };

    if (hasPendingOrActiveRender(ws.projectId, comp.compositionId)) {
      return {
        ok: false,
        error: UI_STRINGS.mainMessages.cancelRendersBeforeAttach,
      };
    }

    let prepared: PreparedUserPackage;
    try {
      prepared = await prepareUserProvidedPackage({
        filePath: params.filePath,
        targetPackageName: params.targetPackageName,
      });
    } catch (err: unknown) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const status = this.getCompositionDependencyStatus(comp.compositionId, false);
    const matchingRefs = (status?.scan.findings ?? [])
      .filter((f) => f.isExternal && f.packageName === prepared.packageName)
      .map((f) => f.rawSpecifier);

    const localEntryRelPath = `.mf-deps/${prepared.packageName}/${prepared.version}/${prepared.entrySubpath}`;
    const rewritePlan = buildDependencyRewritePlan({
      stageDir: comp.stageDir,
      entryFile: comp.entryFile,
      packageName: prepared.packageName,
      version: prepared.version,
      originalReferences: matchingRefs,
      localEntryRelPath,
    });

    this.pendingDependencyOps.set(rewritePlan.preview.proposalId, {
      proposalId: rewritePlan.preview.proposalId,
      compositionId: comp.compositionId,
      kind: "user_package",
      packageName: prepared.packageName,
      version: prepared.version,
      sourceKind: "user_package",
      sourceOrigin: `local:${path.basename(params.filePath)}`,
      license: prepared.license,
      originalReferences: matchingRefs,
      entrySubpath: prepared.entrySubpath,
      files: prepared.files,
      rewritePlan,
    });

    return {
      ok: true,
      preview: rewritePlan.preview,
      dependencyStatus: status ?? undefined,
    };
  }

  async applyPendingDependencyOperation(params: {
    proposalId: string;
    previewManager: PreviewContainerManager;
    hasPendingOrActiveRender: (projectId: string, compositionId: string) => boolean;
    simulateWriteFailureForTest?: boolean;
    simulateFailureAtStageForTest?:
      | "after_staging_created"
      | "after_deps_materialized"
      | "after_html_rewrite"
      | "validation_failure"
      | "after_swap_before_mount"
      | "during_mount";
    overrideFilesForTest?: MaterializeInputFile[];
  }): Promise<ApplyDependencyResolveResult> {
    const ws = this.workspace;
    if (!ws) return { ok: false, error: UI_STRINGS.mainMessages.noActiveWorkspace };
    const op = this.pendingDependencyOps.get(params.proposalId);
    if (!op) {
      return { ok: false, error: UI_STRINGS.mainMessages.pendingOpExpired };
    }

    const comp = ws.compositions.get(op.compositionId);
    if (!comp) {
      this.pendingDependencyOps.delete(params.proposalId);
      return { ok: false, error: UI_STRINGS.mainMessages.compositionNotFound(op.compositionId) };
    }

    if (params.hasPendingOrActiveRender(ws.projectId, comp.compositionId)) {
      return {
        ok: false,
        error: UI_STRINGS.mainMessages.cancelRendersBeforeApply,
      };
    }

    this.pendingDependencyOps.delete(params.proposalId);
    const wasOriginal = comp.sourceMode === "original_file";
    const failStage =
      params.simulateFailureAtStageForTest ??
      (params.simulateWriteFailureForTest ? "after_staging_created" : undefined);

    const prevCompRecord = comp;
    const prevWsDirty = ws.isDirty;
    const prevMountedCompId = params.previewManager.getActiveSession()?.compositionId ?? null;
    const stagingDir = path.join(
      ws.projectTempRoot,
      "comps",
      `.apply-${comp.compositionId}-${crypto.randomUUID().slice(0, 8)}`
    );
    const targetCompDir = path.join(ws.projectTempRoot, "comps", comp.compositionId);
    const prevBackupDir = path.join(
      ws.projectTempRoot,
      "comps",
      `.bak-${comp.compositionId}-${crypto.randomUUID().slice(0, 8)}`
    );
    let movedBackup = false;
    let swappedTarget = false;

    try {
      // Step 1: Prepare isolated staging directory (never mutates original_file or live working_copy on disk)
      if (wasOriginal) {
        const collected = collectCompositionContentForSave({
          sourceMode: "original_file",
          stageDir: comp.stageDir,
          entryFile: comp.entryFile,
          contentRoot: `content/${comp.compositionId}`,
          preflight: comp.preflight,
        });
        fs.mkdirSync(stagingDir, { recursive: true });
        for (const f of collected.files) {
          const dst = path.join(stagingDir, ...f.relInComp.split("/"));
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(f.sourcePath, dst);
        }
      } else {
        fs.cpSync(comp.stageDir, stagingDir, { recursive: true, dereference: false });
      }

      const realStaging = fs.realpathSync(stagingDir);
      const entryAbs = path.join(realStaging, ...comp.entryFile.split("/"));
      const currentEntrySha = computeFileSha256Sync(entryAbs);
      if (currentEntrySha !== op.rewritePlan.expectedBeforeSha256) {
        throw new Error(UI_STRINGS.mainMessages.entryHtmlChangedSinceDiff);
      }

      if (failStage === "after_staging_created") {
        throw new Error("Simulated failure after staging directory created");
      }

      // Step 2: Check cumulative workspace quota and materialize .mf-deps + deps.lock.json
      const usage = this.getCumulativeQuotaUsage();
      this.dependencyCache.materializeToComposition({
        workingDir: realStaging,
        packageName: op.packageName,
        version: op.version,
        sourceKind: op.sourceKind,
        sourceOrigin: op.sourceOrigin,
        license: op.license,
        originalReferences: op.originalReferences,
        entrySubpath: op.entrySubpath,
        files: params.overrideFilesForTest ?? op.files,
        workspaceCurrentFileCount: usage.fileCount,
        workspaceCurrentBytes: usage.totalBytes,
      });

      if (failStage === "after_deps_materialized") {
        throw new Error("Simulated failure after dependency files materialized into staging");
      }

      // Step 3: Write updated HTML/importmap and enforce read-only attribute across staging dir
      try {
        fs.chmodSync(entryAbs, 0o666);
      } catch {
        // Ignore
      }
      fs.writeFileSync(entryAbs, op.rewritePlan.afterContent, "utf8");
      applyReadOnlyAttributeSync(realStaging);

      if (failStage === "after_html_rewrite") {
        throw new Error("Simulated failure after HTML/importmap rewrite");
      }

      // Step 4: Validate staged working copy before committing swap
      if (failStage === "validation_failure") {
        throw new Error("Simulated post-resolution validation failure");
      }
      const postScan = scanCompositionDependencies(realStaging, { entryFile: comp.entryFile });
      for (const origRef of op.originalReferences) {
        if (origRef && op.rewritePlan.afterContent.includes(origRef)) {
          throw new Error(`Rewrite failed to replace reference "${origRef}"`);
        }
      }
      const postPreflight = validateCompositionPreflight(realStaging, { entryFile: comp.entryFile });
      const nonExternalBlocker = postPreflight.blockers.find(
        (b) => b.code !== "EXTERNAL_NETWORK_DISALLOWED" && b.code !== "EXTERNAL_FONT_DISALLOWED"
      );
      if (nonExternalBlocker) {
        throw new Error(
          `Post-resolution validation failed (${nonExternalBlocker.code}): ${nonExternalBlocker.message}`
        );
      }
      if (postScan.blockers.length > 0) {
        const b = postScan.blockers[0];
        throw new Error(`Post-resolution blocker (${b.code}): ${b.message}`);
      }

      // Step 5: Atomic swap into final comps/<compositionId> keeping backup alive until mount succeeds
      if (!wasOriginal && fs.existsSync(targetCompDir)) {
        fs.renameSync(targetCompDir, prevBackupDir);
        movedBackup = true;
      }
      fs.renameSync(realStaging, targetCompDir);
      swappedTarget = true;

      if (failStage === "after_swap_before_mount") {
        throw new Error("Simulated failure immediately after directory swap before mount");
      }

      const finalRealDir = fs.realpathSync(targetCompDir);
      const dirStats = computeDirStats(finalRealDir);
      const built = this.buildCompositionRecord({
        ws,
        compositionId: comp.compositionId,
        title: comp.title,
        sourceHint: comp.sourceHint,
        stageDir: finalRealDir,
        ownedWorkingDir: finalRealDir,
        entryFile: comp.entryFile,
        importKind: comp.importKind,
        sourceMode: "working_copy",
        sourceDigestSha256: computeManifestDigestSha256(Object.entries(dirStats.hashesByRelPath)),
        hashesByRelPath: dirStats.hashesByRelPath,
        workingCopyModified: true,
        exportSettings: comp.exportSettings,
        allowBlockedExternalDependencyRecord: !postPreflight.ok,
      });
      if (!built.ok) {
        throw new Error("Unexpected error rebuilding composition record after dependency apply");
      }
      built.record.isDirty = true;
      built.record.parityEvidence = null;
      ws.compositions.set(comp.compositionId, built.record);
      ws.isDirty = true;

      let mountedSession: PreviewSessionInfo | undefined;
      if (built.record.preflight.ok) {
        if (failStage === "during_mount") {
          await params.previewManager.disposeActiveSession({ preserveWorkingCopy: true });
          throw new Error("Simulated failure during Preview remount after directory swap");
        }
        mountedSession = await this.mountCompositionInPreview(comp.compositionId, params.previewManager);
      } else {
        await params.previewManager.disposeActiveSession({ preserveWorkingCopy: true });
      }

      if (movedBackup && fs.existsSync(prevBackupDir)) {
        purgeSessionDirectorySync(prevBackupDir);
      }

      const dependencyStatus =
        this.getCompositionDependencyStatus(comp.compositionId, false) ?? undefined;

      return {
        ok: true,
        promotedToWorkingCopy: wasOriginal,
        modifiedFile: comp.entryFile,
        preflightOk: built.record.preflight.ok,
        session: mountedSession,
        preflight: built.record.preflight,
        workspace: this.getSnapshot() ?? undefined,
        dependencyStatus,
      };
    } catch (err: unknown) {
      // Full atomic rollback: restore swapped dir, workspace record, AND previous Preview session if disturbed
      ws.compositions.set(prevCompRecord.compositionId, prevCompRecord);
      ws.isDirty = prevWsDirty;

      if (swappedTarget && fs.existsSync(targetCompDir)) {
        purgeSessionDirectorySync(targetCompDir);
      }
      if (movedBackup && fs.existsSync(prevBackupDir)) {
        try {
          fs.renameSync(prevBackupDir, targetCompDir);
        } catch {
          // Best-effort restore
        }
      }
      purgeSessionDirectorySync(stagingDir);

      if (
        !wasOriginal &&
        prevMountedCompId === prevCompRecord.compositionId &&
        prevCompRecord.preflight.ok &&
        params.previewManager.getActiveSession()?.compositionId !== prevCompRecord.compositionId
      ) {
        await this.mountCompositionInPreview(prevCompRecord.compositionId, params.previewManager).catch(() => {});
      }

      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        workspace: this.getSnapshot() ?? undefined,
        dependencyStatus:
          this.getCompositionDependencyStatus(
            prevCompRecord.compositionId,
            params.hasPendingOrActiveRender(ws.projectId, prevCompRecord.compositionId)
          ) ?? undefined,
      };
    }
  }

  getSnapshot(): ProjectWorkspaceSnapshot | null {
    const ws = this.workspace;
    if (!ws) return null;
    const compositions: CompositionWorkspaceSummary[] = Array.from(ws.compositions.values()).map((c) => {
      const isLocked = c.activeJobIds.length > 0 || c.queuedJobIds.length > 0;
      const summary = c.cachedDependencySummary ?? {
        primaryUxState: c.preflight.ok ? "pure_offline_ready" : "unknown_or_unlisted_dependency",
        renderReadiness: c.preflight.ok ? "render_ready" : "blocked",
        hasPortableLock: false,
        unresolvedCount: 0,
      };
      return {
        projectId: c.projectId,
        compositionId: c.compositionId,
        title: c.title,
        entryFile: c.entryFile,
        sourceHint: c.sourceHint,
        importKind: c.importKind,
        sourceMode: c.sourceMode,
        workingCopyModified: c.workingCopyModified,
        preflightOk: c.preflight.ok,
        blockerCount: c.preflight.blockers.length,
        warningCount: c.preflight.warnings.length,
        analyzerFindingCount: c.analysis.summary.total,
        width: c.width,
        height: c.height,
        durationSec: c.durationSec,
        fps: c.fps,
        totalFrames: c.totalFrames,
        exportSettings: {
          ...c.exportSettings,
          fps: c.exportSettings.fps ? { ...c.exportSettings.fps } : null,
        },
        isDirty: c.isDirty,
        activeJobIds: [...c.activeJobIds],
        queuedJobIds: [...c.queuedJobIds],
        renderStatus: c.renderStatus,
        dependencySummary: isLocked
          ? { ...summary, primaryUxState: "active_render_queue_lock" }
          : summary,
      };
    });

    return {
      projectId: ws.projectId,
      hasSavedTarget: Boolean(ws.targetMfprojPath),
      projectFileName: ws.targetMfprojPath ? path.basename(ws.targetMfprojPath) : null,
      projectTitle: ws.projectTitle,
      schemaVersion: MFPROJ_SCHEMA_VERSION,
      activeCompositionId: ws.activeCompositionId,
      isDirty: ws.isDirty,
      lastSavedAtIso: ws.updatedAtIso,
      saveWarnings: [...ws.saveWarnings],
      compositions,
      externalAllowlist: [...ws.externalAllowlist],
      allowlistDigestSha256:
        ws.externalAllowlist.length > 0 ? computeAllowlistDigestSha256(ws.externalAllowlist) : null,
      externalConsentGranted: ws.externalConsentGranted,
    };
  }

  private hasExternalPassiveFindingsInScan(comp: WorkspaceCompositionRecord): boolean {
    const findings = comp.preflight.dependencyScan?.findings ?? [];
    return findings.some(
      (f) => f.isExternal && f.classification === "external_media_or_font" && f.sourceKind !== "resource_hint"
    );
  }

  private getProjectExternalPendingSummary(ws: WorkspaceState): {
    pendingCompositions: WorkspaceCompositionRecord[];
    mergedCandidates: ExternalDomainCandidateSummary[];
  } {
    const pendingCompositions: WorkspaceCompositionRecord[] = [];
    const byHost = new Map<
      string,
      {
        resourceTypes: Set<ExternalSnapshotResourceType>;
        urls: Set<string>;
        sourceKinds: Set<string>;
      }
    >();

    for (const c of ws.compositions.values()) {
      if (!this.hasExternalPassiveFindingsInScan(c)) continue;
      const disc = discoverExternalPassiveRefs(c.stageDir, c.entryFile, ws.externalAllowlist);
      if (disc.candidates.length === 0) continue;
      pendingCompositions.push(c);
      for (const cand of disc.candidates) {
        let bucket = byHost.get(cand.hostname);
        if (!bucket) {
          bucket = {
            resourceTypes: new Set<ExternalSnapshotResourceType>(),
            urls: new Set<string>(),
            sourceKinds: new Set<string>(),
          };
          byHost.set(cand.hostname, bucket);
        }
        for (const rt of cand.resourceTypes) bucket.resourceTypes.add(rt);
        for (const u of cand.urls) bucket.urls.add(u);
        for (const sk of cand.sourceKinds) bucket.sourceKinds.add(sk);
      }
    }

    const mergedCandidates: ExternalDomainCandidateSummary[] = [...byHost.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([hostname, bucket]) => {
        const types = [...bucket.resourceTypes].sort();
        const matchedAllow = ws.externalAllowlist.find(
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

    return { pendingCompositions, mergedCandidates };
  }

  getExternalConsentState(compositionId?: string): ExternalConsentState | null {
    const ws = this.workspace;
    if (!ws) return null;
    const comp = compositionId
      ? ws.compositions.get(compositionId) ?? null
      : this.getActiveComposition();
    const discovered =
      comp && this.hasExternalPassiveFindingsInScan(comp)
        ? discoverExternalPassiveRefs(comp.stageDir, comp.entryFile, ws.externalAllowlist)
        : { refs: [], candidates: [] };
    const snapLock = comp ? readCompositionSnapshotsLock(comp.stageDir) : null;
    const missingAcaoWithCanvasCount =
      comp &&
      snapLock &&
      (comp.preflight.dependencyScan?.usesWebGlOrCanvasEngine ||
        comp.preflight.warnings.some((w) => w.code === "EXTERNAL_CORS_TAINT_WARNING"))
        ? snapLock.records.filter((r) => r.corsStatus === "missing_acao").length
        : 0;
    const projectPending = this.getProjectExternalPendingSummary(ws);

    return {
      hasExternalAllowlist: ws.externalAllowlist.length > 0,
      consentGranted: ws.externalConsentGranted,
      allowlistDigestSha256:
        ws.externalAllowlist.length > 0 ? computeAllowlistDigestSha256(ws.externalAllowlist) : null,
      allowlist: [...ws.externalAllowlist],
      pendingCandidates: discovered.candidates,
      hasSnapshotLock: Boolean(snapLock),
      snapshotCount: snapLock?.records.length ?? 0,
      missingAcaoWithCanvasCount,
      projectPendingCompositionsCount: projectPending.pendingCompositions.length,
      projectPendingCandidates: projectPending.mergedCandidates,
    };
  }

  revokeExternalAllowlist(): { ok: true; workspace: ProjectWorkspaceSnapshot | null } {
    const ws = this.workspace;
    if (!ws) {
      return { ok: true, workspace: null };
    }
    ws.externalAllowlist = [];
    ws.externalConsentGranted = false;
    this.consentLedger.revokeInMemoryConsentsForKey(ws.projectId);
    ws.isDirty = true;
    for (const c of ws.compositions.values()) {
      c.parityEvidence = null;
    }
    return { ok: true, workspace: this.getSnapshot() };
  }

  private buildMergedExternalAllowlist(
    ws: WorkspaceState,
    approvedHosts: ProjectExternalAllowlistEntry[]
  ): ProjectExternalAllowlistEntry[] {
    const mergedMap = new Map<string, Set<ExternalSnapshotResourceType>>();
    for (const existing of ws.externalAllowlist) {
      mergedMap.set(normalizeAllowlistHostname(existing.hostname), new Set(existing.allowedResourceTypes));
    }
    const nowIso = new Date().toISOString();
    for (const entry of approvedHosts) {
      const host = normalizeAllowlistHostname(entry.hostname);
      let bucket = mergedMap.get(host);
      if (!bucket) {
        bucket = new Set<ExternalSnapshotResourceType>();
        mergedMap.set(host, bucket);
      }
      for (const rt of entry.allowedResourceTypes) {
        bucket.add(rt);
      }
    }
    return [...mergedMap.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([hostname, types]) => ({
        hostname,
        scheme: "https:",
        port: 443,
        allowedResourceTypes: [...types].sort(),
        userApprovedAtIso: nowIso,
      }));
  }

  private async snapshotCompositionWithAllowlist(params: {
    ws: WorkspaceState;
    comp: WorkspaceCompositionRecord;
    nextAllowlist: ProjectExternalAllowlistEntry[];
    strictCors?: boolean;
    persistConsent?: boolean;
    previewManager: PreviewContainerManager;
    mountIfReadyAndActive: boolean;
    hasPendingOrActiveRender: (projectId: string, compositionId: string) => boolean;
    sharedAssetCache?: Map<string, FetchExternalSnapshotOutcome>;
    sharedQuotaLedger?: SessionQuotaLedger;
    testFetcherOverrides?: ExternalSnapshotTestOverrideOpts;
  }): Promise<ApproveAndSnapshotExternalResult> {
    const { ws, comp, nextAllowlist } = params;
    const wasOriginal = comp.sourceMode === "original_file";
    const prevCompRecord = comp;
    const prevWsDirty = ws.isDirty;
    const prevAllowlist = ws.externalAllowlist;
    const prevConsentGranted = ws.externalConsentGranted;
    const prevMountedCompId = params.previewManager.getActiveSession()?.compositionId ?? null;

    const stagingDir = path.join(
      ws.projectTempRoot,
      "comps",
      `.snap-${comp.compositionId}-${crypto.randomUUID().slice(0, 8)}`
    );
    const targetCompDir = path.join(ws.projectTempRoot, "comps", comp.compositionId);
    const prevBackupDir = path.join(
      ws.projectTempRoot,
      "comps",
      `.snapbak-${comp.compositionId}-${crypto.randomUUID().slice(0, 8)}`
    );
    let movedBackup = false;
    let swappedTarget = false;

    try {
      if (wasOriginal) {
        const collected = collectCompositionContentForSave({
          sourceMode: "original_file",
          stageDir: comp.stageDir,
          entryFile: comp.entryFile,
          contentRoot: `content/${comp.compositionId}`,
          preflight: comp.preflight,
        });
        fs.mkdirSync(stagingDir, { recursive: true });
        for (const f of collected.files) {
          const dst = path.join(stagingDir, ...f.relInComp.split("/"));
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(f.sourcePath, dst);
        }
      } else {
        fs.cpSync(comp.stageDir, stagingDir, { recursive: true, dereference: false });
      }

      const realStaging = fs.realpathSync(stagingDir);
      makeTreeWritableSync(realStaging);

      const snapshotOutcome = await materializeExternalSnapshots({
        stageDir: realStaging,
        entryFile: comp.entryFile,
        allowlist: nextAllowlist,
        strictCors: params.strictCors,
        allowLocalHttpForTest: params.testFetcherOverrides?.allowLocalHttpForTest,
        dnsLookupAll: params.testFetcherOverrides?.dnsLookupAll,
        caForTest: params.testFetcherOverrides?.caForTest,
        sharedAssetCache: params.sharedAssetCache,
        sharedQuotaLedger: params.sharedQuotaLedger,
      });

      applyReadOnlyAttributeSync(realStaging);

      const postPreflight = validateCompositionPreflight(realStaging, { entryFile: comp.entryFile });
      const dirStats = computeDirStats(realStaging);

      const otherUsage = this.getUsageExcludingComposition(comp.compositionId);
      if (otherUsage.fileCount + dirStats.fileCount > MAX_PROJECT_FILES - 1) {
        throw new Error(`Cumulative archive file limit (${MAX_PROJECT_FILES - 1}) exceeded after snapshot.`);
      }
      if (otherUsage.totalBytes + dirStats.totalBytes > MAX_PROJECT_BYTES) {
        throw new Error(`Cumulative project size limit (${MAX_PROJECT_BYTES} bytes) exceeded after snapshot.`);
      }

      if (!wasOriginal && fs.existsSync(targetCompDir)) {
        fs.renameSync(targetCompDir, prevBackupDir);
        movedBackup = true;
      }
      fs.renameSync(realStaging, targetCompDir);
      swappedTarget = true;
      const finalRealDir = fs.realpathSync(targetCompDir);

      ws.externalAllowlist = nextAllowlist;
      ws.externalConsentGranted = true;
      this.consentLedger.grantSessionOnlyConsent(ws.projectId, nextAllowlist);
      if (params.persistConsent && ws.targetMfprojPath) {
        this.consentLedger.recordPersistedConsent({
          archiveKey: ws.targetMfprojPath,
          allowlist: nextAllowlist,
        });
      }

      const built = this.buildCompositionRecord({
        ws,
        compositionId: comp.compositionId,
        title: comp.title,
        sourceHint: comp.sourceHint,
        stageDir: finalRealDir,
        ownedWorkingDir: finalRealDir,
        entryFile: comp.entryFile,
        importKind: comp.importKind,
        sourceMode: "working_copy",
        sourceDigestSha256: computeManifestDigestSha256(Object.entries(dirStats.hashesByRelPath)),
        hashesByRelPath: dirStats.hashesByRelPath,
        workingCopyModified: true,
        exportSettings: comp.exportSettings,
        allowBlockedExternalDependencyRecord: !postPreflight.ok,
      });
      if (!built.ok) {
        throw new Error("Failed to rebuild composition record after snapshot materialization");
      }

      built.record.isDirty = true;
      built.record.parityEvidence = null;
      ws.compositions.set(comp.compositionId, built.record);
      ws.isDirty = true;

      let mountedSession: PreviewSessionInfo | undefined;
      if (params.mountIfReadyAndActive) {
        if (built.record.preflight.ok) {
          mountedSession = await this.mountCompositionInPreview(comp.compositionId, params.previewManager);
        } else {
          await params.previewManager.disposeActiveSession({ preserveWorkingCopy: true });
        }
      }

      if (movedBackup && fs.existsSync(prevBackupDir)) {
        purgeSessionDirectorySync(prevBackupDir);
      }

      return {
        ok: true,
        promotedToWorkingCopy: wasOriginal,
        preflightOk: built.record.preflight.ok,
        session: mountedSession,
        preflight: built.record.preflight,
        workspace: params.mountIfReadyAndActive ? this.getSnapshot() ?? undefined : undefined,
        dependencyStatus: params.mountIfReadyAndActive
          ? this.getCompositionDependencyStatus(comp.compositionId, false) ?? undefined
          : undefined,
        externalConsentState: params.mountIfReadyAndActive
          ? this.getExternalConsentState(comp.compositionId) ?? undefined
          : undefined,
        rewrittenFiles: snapshotOutcome.rewrittenFiles,
        missingAcaoUrls: snapshotOutcome.missingAcaoUrls,
        snapshotCount: snapshotOutcome.lockFile.records.length,
      };
    } catch (err: unknown) {
      ws.compositions.set(prevCompRecord.compositionId, prevCompRecord);
      ws.isDirty = prevWsDirty;
      ws.externalAllowlist = prevAllowlist;
      ws.externalConsentGranted = prevConsentGranted;

      if (swappedTarget && fs.existsSync(targetCompDir)) {
        purgeSessionDirectorySync(targetCompDir);
      }
      if (movedBackup && fs.existsSync(prevBackupDir)) {
        try {
          fs.renameSync(prevBackupDir, targetCompDir);
        } catch {
          // Best-effort restore
        }
      }
      purgeSessionDirectorySync(stagingDir);

      if (
        params.mountIfReadyAndActive &&
        !wasOriginal &&
        prevMountedCompId === prevCompRecord.compositionId &&
        prevCompRecord.preflight.ok &&
        params.previewManager.getActiveSession()?.compositionId !== prevCompRecord.compositionId
      ) {
        await this.mountCompositionInPreview(prevCompRecord.compositionId, params.previewManager).catch(() => {});
      }

      const blockedCand = err instanceof EgressPolicyError ? err.blockedCandidate : undefined;
      return {
        ok: false,
        errorCode: err instanceof EgressPolicyError ? err.code : undefined,
        error: err instanceof Error ? err.message : String(err),
        ...(blockedCand
          ? {
              requiredCandidate: {
                hostname: blockedCand.hostname,
                resourceTypes: [blockedCand.resourceType],
                url: blockedCand.url,
              },
            }
          : {}),
        workspace: params.mountIfReadyAndActive ? this.getSnapshot() ?? undefined : undefined,
        dependencyStatus: params.mountIfReadyAndActive
          ? this.getCompositionDependencyStatus(
              prevCompRecord.compositionId,
              params.hasPendingOrActiveRender(ws.projectId, prevCompRecord.compositionId)
            ) ?? undefined
          : undefined,
        externalConsentState: params.mountIfReadyAndActive
          ? this.getExternalConsentState(prevCompRecord.compositionId) ?? undefined
          : undefined,
      };
    }
  }

  async approveAndSnapshotExternalAssets(params: {
    compositionId: string;
    approvedHosts: ProjectExternalAllowlistEntry[];
    strictCors?: boolean;
    persistConsent?: boolean;
    previewManager: PreviewContainerManager;
    hasPendingOrActiveRender: (projectId: string, compositionId: string) => boolean;
    testFetcherOverrides?: ExternalSnapshotTestOverrideOpts;
  }): Promise<ApproveAndSnapshotExternalResult> {
    const ws = this.workspace;
    if (!ws) {
      return { ok: false, error: "No active workspace" };
    }
    const comp = ws.compositions.get(params.compositionId);
    if (!comp) {
      return { ok: false, error: `Composition "${params.compositionId}" not found` };
    }
    if (params.hasPendingOrActiveRender(ws.projectId, comp.compositionId)) {
      return {
        ok: false,
        error:
          "RENDER_QUEUE_LOCKED: Cancel or finish active/queued render jobs before modifying external asset snapshots.",
      };
    }

    const nextAllowlist = this.buildMergedExternalAllowlist(ws, params.approvedHosts);
    if (nextAllowlist.length === 0) {
      return { ok: false, error: "At least one approved host is required to snapshot external assets." };
    }

    return this.snapshotCompositionWithAllowlist({
      ws,
      comp,
      nextAllowlist,
      strictCors: params.strictCors,
      persistConsent: params.persistConsent,
      previewManager: params.previewManager,
      mountIfReadyAndActive: true,
      hasPendingOrActiveRender: params.hasPendingOrActiveRender,
      testFetcherOverrides: params.testFetcherOverrides,
    });
  }

  async approveAndSnapshotAllExternalAssets(params: {
    approvedHosts: ProjectExternalAllowlistEntry[];
    strictCors?: boolean;
    persistConsent?: boolean;
    previewManager: PreviewContainerManager;
    hasPendingOrActiveRender: (projectId: string, compositionId: string) => boolean;
    onProgress?: (ev: ExternalSnapshotBatchProgressEvent) => void;
    testFetcherOverrides?: ExternalSnapshotTestOverrideOpts;
  }): Promise<ApproveAndSnapshotAllExternalResult> {
    const ws = this.workspace;
    if (!ws) {
      return {
        ok: false,
        totalCount: 0,
        succeededCount: 0,
        failedCount: 0,
        results: [],
        error: "No active workspace",
      };
    }

    const pendingSummary = this.getProjectExternalPendingSummary(ws);
    const targetComps = pendingSummary.pendingCompositions;
    if (targetComps.length === 0) {
      const activeComp = this.getActiveComposition();
      return {
        ok: true,
        totalCount: 0,
        succeededCount: 0,
        failedCount: 0,
        results: [],
        workspace: this.getSnapshot() ?? undefined,
        dependencyStatus: activeComp
          ? this.getCompositionDependencyStatus(activeComp.compositionId, false) ?? undefined
          : undefined,
        externalConsentState: this.getExternalConsentState(activeComp?.compositionId) ?? undefined,
      };
    }

    for (const c of targetComps) {
      if (params.hasPendingOrActiveRender(ws.projectId, c.compositionId)) {
        return {
          ok: false,
          totalCount: targetComps.length,
          succeededCount: 0,
          failedCount: targetComps.length,
          results: [],
          error:
            "RENDER_QUEUE_LOCKED: Cancel or finish active/queued render jobs before modifying external asset snapshots.",
        };
      }
    }

    const nextAllowlist = this.buildMergedExternalAllowlist(ws, params.approvedHosts);
    if (nextAllowlist.length === 0) {
      return {
        ok: false,
        totalCount: targetComps.length,
        succeededCount: 0,
        failedCount: targetComps.length,
        results: [],
        error: "At least one approved host is required to snapshot external assets.",
      };
    }

    const sharedAssetCache = new Map<string, FetchExternalSnapshotOutcome>();
    const sharedQuotaLedger = new SessionQuotaLedger(MAX_EGRESS_SESSION_BYTES);
    const results: ApproveAndSnapshotAllExternalResult["results"] = [];
    let succeededCount = 0;
    let failedCount = 0;
    let firstErrorCode: string | undefined;
    let firstError: string | undefined;
    let firstRequiredCandidate: ApproveAndSnapshotAllExternalResult["requiredCandidate"];

    for (let i = 0; i < targetComps.length; i++) {
      const comp = targetComps[i];
      params.onProgress?.({
        completed: i,
        total: targetComps.length,
        currentTitle: comp.title,
        succeededCount,
        failedCount,
      });

      const outcome = await this.snapshotCompositionWithAllowlist({
        ws,
        comp,
        nextAllowlist,
        strictCors: params.strictCors,
        persistConsent: params.persistConsent,
        previewManager: params.previewManager,
        mountIfReadyAndActive: false,
        hasPendingOrActiveRender: params.hasPendingOrActiveRender,
        sharedAssetCache,
        sharedQuotaLedger,
        testFetcherOverrides: params.testFetcherOverrides,
      });

      if (outcome.ok) {
        succeededCount += 1;
        results.push({
          compositionId: comp.compositionId,
          title: comp.title,
          ok: true,
          preflightOk: Boolean(outcome.preflightOk),
          snapshotCount: outcome.snapshotCount,
        });
      } else {
        failedCount += 1;
        if (!firstError) {
          firstError = outcome.error;
          firstErrorCode = outcome.errorCode;
          firstRequiredCandidate = outcome.requiredCandidate;
        }
        results.push({
          compositionId: comp.compositionId,
          title: comp.title,
          ok: false,
          preflightOk: false,
          errorCode: outcome.errorCode,
          error: outcome.error,
        });
      }

      params.onProgress?.({
        completed: i + 1,
        total: targetComps.length,
        currentTitle: comp.title,
        succeededCount,
        failedCount,
      });
    }

    // Re-sync active composition Preview cleanly after batch completes
    let activeComp = this.getActiveComposition();
    if ((!activeComp || !activeComp.preflight.ok) && succeededCount > 0) {
      const firstReady = Array.from(ws.compositions.values()).find((c) => c.preflight.ok) ?? null;
      if (firstReady && (!activeComp || !activeComp.preflight.ok)) {
        ws.activeCompositionId = firstReady.compositionId;
        activeComp = firstReady;
      }
    }

    let mountedSession: PreviewSessionInfo | null = null;
    if (activeComp?.preflight.ok) {
      mountedSession = await this.mountCompositionInPreview(
        activeComp.compositionId,
        params.previewManager
      );
    } else {
      await params.previewManager.disposeActiveSession({ preserveWorkingCopy: true });
    }

    const activeId = activeComp?.compositionId;
    const isActiveLocked = activeId
      ? params.hasPendingOrActiveRender(ws.projectId, activeId)
      : false;

    return {
      ok: failedCount === 0,
      totalCount: targetComps.length,
      succeededCount,
      failedCount,
      errorCode: firstErrorCode,
      error: firstError,
      requiredCandidate: firstRequiredCandidate,
      results,
      session: mountedSession,
      preflight: activeComp?.preflight.ok ? undefined : activeComp?.preflight,
      assetTree: activeComp?.preflight.ok ? undefined : activeComp?.assetTree,
      analysis: activeComp?.preflight.ok ? undefined : activeComp?.analysis,
      workspace: this.getSnapshot() ?? undefined,
      dependencyStatus: activeId
        ? this.getCompositionDependencyStatus(activeId, isActiveLocked) ?? undefined
        : undefined,
      externalConsentState: this.getExternalConsentState(activeId) ?? undefined,
    };
  }

  getProjectSummary(dirtyOverride?: boolean): ProjectSessionSummary | null {
    const ws = this.workspace;
    if (!ws || !ws.targetMfprojPath) return null;
    const isDirty = dirtyOverride !== undefined ? dirtyOverride : ws.isDirty;
    return {
      hasSavedTarget: true,
      projectFileName: path.basename(ws.targetMfprojPath),
      projectTitle: ws.projectTitle,
      schemaVersion: MFPROJ_SCHEMA_VERSION,
      compositionId: ws.activeCompositionId ?? "comp_1",
      isDirty,
      lastSavedAtIso: ws.updatedAtIso,
      saveWarnings: [...ws.saveWarnings],
    };
  }
}
