import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { computeTotalFrames } from "../../shared/frameMath.js";
import type {
  ApplyDiagnosticFixResult,
  AssetTreeNode,
  CompositionAnalysisReport,
  CompositionSourceMode,
  DiagnosticCodeDiffPreview,
  PreviewSessionInfo,
} from "../../shared/previewContracts.js";
import {
  MAX_COMPOSITIONS_PER_PROJECT,
  type BatchImportItemResult,
  type CompositionWorkspaceSummary,
  type HtmlCandidateEntry,
  type ProjectExportSettings,
  type ProjectSessionSummary,
  type ProjectWorkspaceSnapshot,
} from "../../shared/projectContracts.js";
import type { FpsFraction, PreflightResult, RenderQueueSnapshot } from "../../shared/renderContracts.js";
import { applyFixProposalToWorkingCopy, type ServerFixProposalRecord } from "../analysis/codeDiffEngine.js";
import { analyzeComposition } from "../analysis/compositionAnalyzer.js";
import {
  buildLocalAssetTree,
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
  cachedFileCount: number;
  cachedTotalBytes: number;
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

    if (!preflight.ok) {
      classification = "partial_review";
      reason = preflight.blockers[0]
        ? `Preflight blocked (${preflight.blockers[0].code})`
        : "Preflight validation failed";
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
  private workspace: WorkspaceState | null = null;

  constructor(projectsBaseDir: string) {
    this.projectsBaseDir = projectsBaseDir;
    fs.mkdirSync(this.projectsBaseDir, { recursive: true });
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
    if (!comp) return false;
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
  }): { ok: true; record: WorkspaceCompositionRecord } | { ok: false; preflight: PreflightResult; assetTree?: AssetTreeNode[]; analysis?: CompositionAnalysisReport } {
    const preflight = validateCompositionPreflight(params.stageDir, { entryFile: params.entryFile });
    if (!preflight.ok || !preflight.entryPath) {
      let failedTree: AssetTreeNode[] | undefined;
      let failedAnalysis: CompositionAnalysisReport | undefined;
      if (fs.existsSync(params.stageDir)) {
        try {
          failedTree = buildLocalAssetTree(params.stageDir, params.entryFile, preflight, params.hashesByRelPath);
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
    const assetTree = buildLocalAssetTree(
      preflight.stageDir,
      params.entryFile,
      preflight,
      params.hashesByRelPath
    );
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
      cachedFileCount: 0,
      cachedTotalBytes: 0,
    };

    const stats = this.recomputeRecordContentSize(record);
    record.cachedFileCount = stats.fileCount;
    record.cachedTotalBytes = stats.totalBytes;

    return { ok: true, record };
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
      if (!preflight.ok || !preflight.entryPath) {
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
      });

      if (!built.ok) {
        purgeSessionDirectorySync(realDest);
        return {
          ok: false,
          reportItem: {
            sourceLabel: params.sourceLabel,
            candidateRelPath: params.entryRel,
            status: "preflight_blocked",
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
    | { ok: false; preflight: PreflightResult; assetTree?: AssetTreeNode[]; analysis?: CompositionAnalysisReport }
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
    };
  }

  async createOrReplacePastedHtml(
    html: string,
    title: string | undefined,
    previewManager: PreviewContainerManager,
    invalidateProjectFn: (projectId: string) => Promise<void>
  ): Promise<
    | { ok: true; session: PreviewSessionInfo; workspace: ProjectWorkspaceSnapshot }
    | { ok: false; preflight: PreflightResult; assetTree?: AssetTreeNode[]; analysis?: CompositionAnalysisReport }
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
    session?: PreviewSessionInfo | null;
    workspace?: ProjectWorkspaceSnapshot | null;
    batchReport: BatchImportItemResult[];
    error?: string;
  }> {
    if (filePaths.length === 0) {
      return { ok: false, batchReport: [], error: "No HTML files selected" };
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
      return {
        ok: false,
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
      await this.closeWorkspace(options.invalidateProjectFn, options.previewManager);
      this.workspace = targetWs;
    }

    for (const rec of newlyAddedRecords) {
      targetWs.compositions.set(rec.compositionId, rec);
      if (!isReplacing) {
        rec.isDirty = true;
        targetWs.isDirty = true;
      }
    }

    const firstNewId = newlyAddedRecords[0].compositionId;
    if (isReplacing || !targetWs.activeCompositionId) {
      targetWs.activeCompositionId = firstNewId;
      const session = await this.mountCompositionInPreview(firstNewId, options.previewManager);
      return {
        ok: true,
        session,
        workspace: this.getSnapshot(),
        batchReport: report,
      };
    }

    // Add-to-project keeps active Preview untouched unless user switches to a newly added comp,
    // or if none was active, mounts firstNewId
    const activeSess = options.previewManager.getActiveSession();
    return {
      ok: true,
      session: activeSess ? undefined : await this.mountCompositionInPreview(firstNewId, options.previewManager),
      workspace: this.getSnapshot(),
      batchReport: report,
    };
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
    session?: PreviewSessionInfo | null;
    preflight?: PreflightResult;
    assetTree?: AssetTreeNode[];
    analysis?: CompositionAnalysisReport;
    workspace?: ProjectWorkspaceSnapshot | null;
    batchReport: BatchImportItemResult[];
    error?: string;
  }> {
    if (selectedCandidates.length === 0) {
      await purgeSessionDirectoryAsync(pending.workingDir).catch(() => {});
      return { ok: false, batchReport: [], error: "No HTML candidate selected" };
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

    if (!isAdd) {
      await this.closeWorkspace(options.invalidateProjectFn, options.previewManager);
      this.workspace = targetWs;
    }

    for (const rec of added) {
      targetWs.compositions.set(rec.compositionId, rec);
      if (isAdd) {
        rec.isDirty = true;
        targetWs.isDirty = true;
      }
    }

    const firstId = added[0].compositionId;
    if (!isAdd || !targetWs.activeCompositionId) {
      targetWs.activeCompositionId = firstId;
      const session = await this.mountCompositionInPreview(firstId, options.previewManager);
      return {
        ok: true,
        session,
        workspace: this.getSnapshot(),
        batchReport: report,
      };
    }

    return {
      ok: true,
      workspace: this.getSnapshot(),
      batchReport: report,
    };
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
    });

    if (!mounted.ok) {
      throw new Error(
        `Failed to mount composition "${comp.title}" in preview: ${mounted.preflight.blockers.map((b) => b.message).join("; ")}`
      );
    }

    ws.activeCompositionId = comp.compositionId;
    comp.preflight = mounted.session.preflight;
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
    return this.getSnapshot()!;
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
        comp.exportSettings = {
          ...exportSettings,
          fps: exportSettings.fps ? { ...exportSettings.fps } : null,
        };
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

  syncQueueSnapshot(queueSnapshot: RenderQueueSnapshot): void {
    const ws = this.workspace;
    if (!ws) return;
    for (const comp of ws.compositions.values()) {
      comp.activeJobIds = [];
      comp.queuedJobIds = [];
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
      return { ok: false, error: "No active composition in workspace" };
    }
    if (hasPendingOrActiveRender(ws.projectId, comp.compositionId)) {
      return {
        ok: false,
        error:
          "Cannot apply Code Diff while this composition has queued or active render jobs. Cancel those jobs first.",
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
      const nextSession = await this.mountCompositionInPreview(nextComp.compositionId, previewManager);
      return { nextActiveSession: nextSession, workspace: this.getSnapshot() };
    }

    return { workspace: this.getSnapshot() };
  }

  async closeWorkspace(
    invalidateProjectFn: (projectId: string) => Promise<void>,
    previewManager: PreviewContainerManager
  ): Promise<void> {
    const current = this.workspace;
    if (!current) {
      await previewManager.disposeActiveSession();
      return;
    }
    this.workspace = null;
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

  getSnapshot(): ProjectWorkspaceSnapshot | null {
    const ws = this.workspace;
    if (!ws) return null;
    const compositions: CompositionWorkspaceSummary[] = Array.from(ws.compositions.values()).map((c) => ({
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
    }));

    return {
      projectId: ws.projectId,
      hasSavedTarget: Boolean(ws.targetMfprojPath),
      projectFileName: ws.targetMfprojPath ? path.basename(ws.targetMfprojPath) : null,
      projectTitle: ws.projectTitle,
      schemaVersion: 1,
      activeCompositionId: ws.activeCompositionId,
      isDirty: ws.isDirty,
      lastSavedAtIso: ws.updatedAtIso,
      saveWarnings: [...ws.saveWarnings],
      compositions,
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
      schemaVersion: 1,
      compositionId: ws.activeCompositionId ?? "comp_1",
      isDirty,
      lastSavedAtIso: ws.updatedAtIso,
      saveWarnings: [...ws.saveWarnings],
    };
  }
}
