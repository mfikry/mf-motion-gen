import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import {
  IPC_CHANNELS,
  type ApplyDiagnosticFixResult,
  type BatchQueueEnqueueResult,
  type ChooseExportPathPayload,
  type ChooseExportPathResult,
  type CompositionAnalysisReport,
  type ConfirmReplaceSessionResult,
  type DiagnosticCodeDiffPreview,
  type ImportProjectPromptResult,
  type InspectElementResult,
  type LoadPastedHtmlPayload,
  type OpenProjectPromptResult,
  type PreviewBounds,
  type PreviewSeekPayload,
  type PreviewViewportPayload,
  type RemoveCompositionResult,
  type RuntimeInfoSnapshot,
  type SaveProjectResult,
  type SessionIdPayload,
  type SessionRenderRequestPayload,
  type SwitchCompositionResult,
  type ViewportScaleMode,
} from "../../shared/previewContracts.js";
import {
  MFPROJ_EXTENSION,
  ProjectArchiveError,
  type ProjectExportSettings,
  type ProjectSessionSummary,
  type ProjectWorkspaceSnapshot,
} from "../../shared/projectContracts.js";
import {
  PINNED_RUNTIME,
  type ExportRenderLogResult,
  type PreflightResult,
  type RenderJobLogSummary,
  type RenderJobRequest,
  type RenderQueueItemSnapshot,
  type RenderQueueSnapshot,
  type RuntimeTelemetrySnapshot,
} from "../../shared/renderContracts.js";
import { purgeSessionDirectoryAsync } from "../import/sessionFsUtils.js";
import {
  exportRenderLogWithSaveDialog,
  RenderLogStore,
  validateRenderJobId,
} from "../logging/renderLogStore.js";
import { PreviewContainerManager } from "../preview/previewContainerManager.js";
import {
  ProjectWorkspaceManager,
  type PendingCandidateBatch,
} from "../project/projectWorkspaceManager.js";
import { RenderCoordinator } from "../render/renderCoordinator.js";
import { RenderQueueManager } from "../render/renderQueueManager.js";
import { RuntimeTelemetryService } from "../telemetry/runtimeTelemetryService.js";

const MAX_PASTE_HTML_BYTES = 2 * 1024 * 1024;
const ALLOWED_FORMATS = new Set(["mp4", "mov"]);
const ALLOWED_QUALITIES = new Set(["draft", "standard", "high"]);
const ALLOWED_VIEWPORT_MODES = new Set<ViewportScaleMode>(["fit", "50", "100", "200"]);

function assertAuthorizedStudioSender(
  event: Electron.IpcMainInvokeEvent,
  studioWebContents: Electron.WebContents,
  studioOrigin: string
): void {
  if (event.sender !== studioWebContents) {
    throw new Error("IPC sender is not the authorized Studio UI WebContents");
  }
  const frameUrl = event.senderFrame?.url || "";
  if (!frameUrl.startsWith(studioOrigin)) {
    throw new Error(`Unauthorized IPC senderFrame origin: "${frameUrl}"`);
  }
}

function assertNonEmptyString(val: unknown, name: string): string {
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`Invalid IPC string field "${name}"`);
  }
  return val;
}

function validatePreviewBounds(raw: unknown): PreviewBounds {
  if (!raw || typeof raw !== "object") throw new Error("Invalid preview bounds payload");
  const b = raw as Record<string, unknown>;
  const nums = [b.x, b.y, b.width, b.height];
  if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new Error("Preview bounds must be finite numbers");
  }
  return {
    x: b.x as number,
    y: b.y as number,
    width: b.width as number,
    height: b.height as number,
  };
}

function validateViewportPayload(raw: unknown): PreviewViewportPayload {
  if (!raw || typeof raw !== "object") throw new Error("Invalid viewport payload");
  const p = raw as Record<string, unknown>;
  const mode = assertNonEmptyString(p.mode, "mode") as ViewportScaleMode;
  if (!ALLOWED_VIEWPORT_MODES.has(mode)) {
    throw new Error(`Unsupported viewport scale mode: "${mode}"`);
  }
  const sessionId =
    p.sessionId === null || p.sessionId === undefined
      ? null
      : assertNonEmptyString(p.sessionId, "sessionId");
  return {
    sessionId,
    mode,
    panelRect: validatePreviewBounds(p.panelRect),
  };
}

function validateSeekPayload(raw: unknown): PreviewSeekPayload {
  if (!raw || typeof raw !== "object") throw new Error("Invalid seek payload");
  const p = raw as Record<string, unknown>;
  const sessionId = assertNonEmptyString(p.sessionId, "sessionId");
  if (typeof p.timeSec !== "number" || !Number.isFinite(p.timeSec) || p.timeSec < 0) {
    throw new Error("Invalid timeSec in seek payload");
  }
  return { sessionId, timeSec: p.timeSec };
}

function validateLoadPastedHtml(raw: unknown): LoadPastedHtmlPayload {
  if (!raw || typeof raw !== "object") throw new Error("Invalid pasted HTML payload");
  const p = raw as Record<string, unknown>;
  const html = assertNonEmptyString(p.html, "html");
  if (Buffer.byteLength(html, "utf8") > MAX_PASTE_HTML_BYTES) {
    throw new Error("Pasted HTML exceeds 2 MB safety cap");
  }
  const title = typeof p.title === "string" && p.title.trim() ? p.title.trim().slice(0, 80) : undefined;
  return { html, title };
}

function validateChooseExportPath(raw: unknown): ChooseExportPathPayload {
  if (!raw || typeof raw !== "object") throw new Error("Invalid export dialog payload");
  const p = raw as Record<string, unknown>;
  const sessionId = assertNonEmptyString(p.sessionId, "sessionId");
  const format = assertNonEmptyString(p.format, "format");
  if (!ALLOWED_FORMATS.has(format)) {
    throw new Error(`Unsupported render format: "${format}"`);
  }
  return {
    sessionId,
    format: format as ChooseExportPathPayload["format"],
  };
}

function validateSessionRenderPayload(raw: unknown): SessionRenderRequestPayload {
  if (!raw || typeof raw !== "object") throw new Error("Invalid render payload");
  const p = raw as Record<string, unknown>;
  const sessionId = assertNonEmptyString(p.sessionId, "sessionId");
  const format = assertNonEmptyString(p.format, "format");
  const quality = assertNonEmptyString(p.quality, "quality");
  if (!ALLOWED_FORMATS.has(format)) throw new Error(`Unsupported render format: "${format}"`);
  if (!ALLOWED_QUALITIES.has(quality)) throw new Error(`Unsupported render quality: "${quality}"`);

  let crf: number | undefined;
  if (p.crf !== undefined && p.crf !== null) {
    if (format !== "mp4") {
      throw new Error("CRF is only supported for H.264 MP4 exports");
    }
    if (typeof p.crf !== "number" || !Number.isInteger(p.crf) || p.crf < 0 || p.crf > 51) {
      throw new Error("CRF must be an integer between 0 and 51");
    }
    crf = p.crf;
  }

  const exportTicketId =
    p.exportTicketId !== undefined && p.exportTicketId !== null
      ? assertNonEmptyString(p.exportTicketId, "exportTicketId")
      : undefined;

  let fps: SessionRenderRequestPayload["fps"];
  if (p.fps !== undefined && p.fps !== null) {
    if (typeof p.fps !== "object") {
      throw new Error("Invalid Export FPS payload");
    }
    const f = p.fps as Record<string, unknown>;
    if (
      typeof f.num !== "number" ||
      typeof f.den !== "number" ||
      !Number.isInteger(f.num) ||
      !Number.isInteger(f.den) ||
      f.num <= 0 ||
      f.den <= 0 ||
      f.num > 240000 ||
      f.den > 10000
    ) {
      throw new Error("Export FPS fraction must contain positive integers");
    }
    fps = { num: f.num, den: f.den };
  }

  return {
    sessionId,
    format: format as SessionRenderRequestPayload["format"],
    quality: quality as SessionRenderRequestPayload["quality"],
    fps,
    crf,
    exportTicketId,
    workers:
      typeof p.workers === "number" && Number.isInteger(p.workers) && p.workers >= 1
        ? p.workers
        : undefined,
  };
}

function validateProjectExportSettings(raw: unknown): ProjectExportSettings {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid exportSettings payload");
  }
  const s = raw as Record<string, unknown>;
  const format = assertNonEmptyString(s.format, "exportSettings.format");
  const quality = assertNonEmptyString(s.quality, "exportSettings.quality");
  const fpsMode = assertNonEmptyString(s.fpsMode, "exportSettings.fpsMode");
  if (!ALLOWED_FORMATS.has(format)) {
    throw new Error(`Unsupported export format: "${format}"`);
  }
  if (!ALLOWED_QUALITIES.has(quality)) {
    throw new Error(`Unsupported export quality: "${quality}"`);
  }
  if (fpsMode !== "source" && fpsMode !== "explicit" && fpsMode !== "unset") {
    throw new Error(`Unsupported fpsMode: "${fpsMode}"`);
  }

  let fps: ProjectExportSettings["fps"] = null;
  if (s.fps !== null && s.fps !== undefined) {
    if (typeof s.fps !== "object") {
      throw new Error("Invalid fps in exportSettings");
    }
    const f = s.fps as Record<string, unknown>;
    if (
      typeof f.num !== "number" ||
      typeof f.den !== "number" ||
      !Number.isInteger(f.num) ||
      !Number.isInteger(f.den) ||
      f.num <= 0 ||
      f.den <= 0
    ) {
      throw new Error("Export FPS fraction must contain positive integers");
    }
    fps = { num: f.num, den: f.den };
  }
  if (fpsMode === "explicit" && fps === null) {
    throw new Error("Explicit fpsMode requires valid rational fps");
  }
  if (fpsMode === "unset" && fps !== null) {
    throw new Error("Unset fpsMode cannot contain a concrete fps");
  }

  let crf: number | null = null;
  if (format === "mp4" && s.crf !== null && s.crf !== undefined) {
    if (typeof s.crf !== "number" || !Number.isInteger(s.crf) || s.crf < 0 || s.crf > 51) {
      throw new Error("CRF must be an integer between 0 and 51");
    }
    crf = s.crf;
  }

  return {
    format: format as ProjectExportSettings["format"],
    quality: quality as ProjectExportSettings["quality"],
    fpsMode,
    fps,
    crf,
  };
}

export interface StudioIpcController {
  createPastedHtmlSession(
    html: string,
    title?: string
  ): Promise<Awaited<ReturnType<PreviewContainerManager["openVerifiedDirectory"]>>>;
  importProjectFromFolder(folderDir: string, isAddToProject?: boolean): Promise<ImportProjectPromptResult>;
  importProjectFromZip(zipFilePath: string, isAddToProject?: boolean): Promise<ImportProjectPromptResult>;
  importBatchHtmlFiles(filePaths: string[], isAddToProject?: boolean): Promise<ImportProjectPromptResult>;
  confirmPendingImport(pendingImportId: string, entryFile: string): Promise<ImportProjectPromptResult>;
  confirmImportCandidates(pendingImportId: string, entryFiles: string[]): Promise<ImportProjectPromptResult>;
  switchActiveComposition(compositionId: string): Promise<SwitchCompositionResult>;
  removeComposition(compositionId: string): Promise<RemoveCompositionResult>;
  updateCompositionExportSettings(
    compositionId: string,
    settings: ProjectExportSettings
  ): ProjectWorkspaceSnapshot;
  enqueueBatchRender(
    mode: "selected" | "all_valid",
    compositionIds?: string[]
  ): BatchQueueEnqueueResult;
  getWorkspaceSnapshot(): ProjectWorkspaceSnapshot | null;
  saveProjectToPath(
    sessionId: string,
    targetMfprojPath: string,
    exportSettings: ProjectExportSettings,
    projectTitle?: string
  ): Promise<SaveProjectResult>;
  openProjectFromPath(mfprojPath: string): Promise<OpenProjectPromptResult>;
  getActiveProjectSummary(isDirty?: boolean): ProjectSessionSummary | null;
  getCloseGuardState(): {
    needsPrompt: boolean;
    isDirty: boolean;
    activeOrQueuedCount: number;
  };
  resolveApplicationClose(
    promptOverride?: (ctx: {
      actionLabel: string;
      isDirty: boolean;
      activeOrQueuedCount: number;
    }) => Promise<ConfirmReplaceSessionResult["action"]>
  ): Promise<boolean>;
  getCompletedOutputPath(jobId: string): string | null;
  dispose(): Promise<void>;
}

interface ExportTicket {
  sessionId: string;
  format: "mp4" | "mov";
  outputPath: string;
}

/**
 * Registers typed Studio UI <-> Main Process IPC channels with strict senderFrame
 * validation and Main-owned session & output paths (never accepting arbitrary paths over IPC).
 */
export function registerStudioIpcHandlers(
  studioWindow: BrowserWindow,
  studioOrigin: string,
  previewManager: PreviewContainerManager,
  coordinator: RenderCoordinator
): StudioIpcController {
  const studioContents = studioWindow.webContents;
  const projectsTempBase = path.join(os.tmpdir(), "mf-motion-gen", "projects");
  const renderOutputBase = path.join(os.tmpdir(), "mf-motion-gen", "renders");
  fs.mkdirSync(projectsTempBase, { recursive: true });
  fs.mkdirSync(renderOutputBase, { recursive: true });

  const workspaceManager = new ProjectWorkspaceManager(projectsTempBase);
  const exportTickets = new Map<string, ExportTicket>();
  const completedOutputs = new Map<string, string>();
  const pendingImports = new Map<string, PendingCandidateBatch>();
  let renderJobSeq = 0;
  let projectDirty = false;
  let latestUiExportSettings: ProjectExportSettings | null = null;

  function emitWorkspaceUpdated(): void {
    if (!studioWindow.isDestroyed() && !studioContents.isDestroyed()) {
      studioContents.send(IPC_CHANNELS.eventWorkspaceUpdated, workspaceManager.getSnapshot());
    }
  }

  function emitBatchProgress(operationId: string, completed: number, total: number, currentLabel: string): void {
    if (!studioWindow.isDestroyed() && !studioContents.isDestroyed()) {
      studioContents.send(IPC_CHANNELS.eventBatchImportProgress, {
        operationId,
        completed,
        total,
        currentLabel,
        status: completed >= total ? "done" : "processing",
      });
    }
  }

  const logStore = new RenderLogStore({
    onLogUpdated: (jobId, entry) => {
      if (!studioWindow.isDestroyed() && !studioContents.isDestroyed()) {
        studioContents.send(IPC_CHANNELS.eventRenderLogUpdated, { jobId, entry });
      }
    },
  });

  const renderQueue = new RenderQueueManager({
    runner: coordinator,
    logStore,
    isCompositionValid: (projectId, compositionId, boundStageDir) =>
      workspaceManager.isCompositionValid(projectId, compositionId, boundStageDir),
    isSessionValid: (sid, boundStageDir) => {
      const s = previewManager.getSession(sid);
      if (!s) return false;
      try {
        return fs.realpathSync(s.stageDir) === boundStageDir;
      } catch {
        return false;
      }
    },
    onQueueChanged: (snapshot) => {
      workspaceManager.syncQueueSnapshot(snapshot);
      emitWorkspaceUpdated();
      if (!studioWindow.isDestroyed() && !studioContents.isDestroyed()) {
        studioContents.send(IPC_CHANNELS.eventQueueUpdated, snapshot);
      }
    },
    onJobCompleted: (_item, result) => {
      if (result.status === "complete") {
        completedOutputs.set(result.jobId, result.outputPath);
      }
      if (!studioWindow.isDestroyed() && !studioContents.isDestroyed()) {
        studioContents.send(IPC_CHANNELS.eventRenderComplete, result);
      }
    },
  });

  const telemetryService = new RuntimeTelemetryService({
    getAppMetrics: () => app.getAppMetrics(),
    getQueueAndRenderState: () => {
      const snap = renderQueue.getSnapshot();
      const activeItem = snap.items.find((i) => i.status === "rendering");
      return {
        queue: {
          activeCount: snap.activeCount,
          queuedCount: snap.queuedCount,
          activeJobId: activeItem?.jobId ?? null,
        },
        activeRender: renderQueue.getActiveRenderTelemetry(),
      };
    },
  });
  telemetryService.attachWindow(studioWindow, IPC_CHANNELS.eventRuntimeTelemetry);
  telemetryService.start();

  previewManager.setBeforeSessionPurgeHandler((sessionId) =>
    renderQueue.invalidateSession(sessionId, "session_closed_or_replaced")
  );

  const invalidateProjectFn = async (projectId: string): Promise<void> => {
    await renderQueue.invalidateProject(projectId, "project_closed_or_replaced");
  };

  const invalidateScopeFn = async (projectId: string, compositionId: string): Promise<void> => {
    await renderQueue.invalidateScope(projectId, compositionId, "composition_removed");
  };

  async function importProjectFromFolder(
    folderDir: string,
    isAddToProject = false
  ): Promise<ImportProjectPromptResult> {
    const pending = workspaceManager.prepareFolderPendingImport(folderDir, isAddToProject);
    if (!isAddToProject && pending.candidates.length === 1) {
      return commitPendingCandidateList(pending, [pending.candidates[0]]);
    }
    pendingImports.set(pending.pendingImportId, pending);
    return {
      canceled: false,
      needsEntrySelection: true,
      pendingImportId: pending.pendingImportId,
      candidates: pending.candidates,
      candidateDetails: pending.candidateDetails,
      suggestedEntry: pending.candidates[0],
      isAddToProject,
    };
  }

  async function importProjectFromZip(
    zipFilePath: string,
    isAddToProject = false
  ): Promise<ImportProjectPromptResult> {
    const pending = await workspaceManager.prepareZipPendingImport(zipFilePath, isAddToProject);
    if (!isAddToProject && pending.candidates.length === 1) {
      return commitPendingCandidateList(pending, [pending.candidates[0]]);
    }
    pendingImports.set(pending.pendingImportId, pending);
    return {
      canceled: false,
      needsEntrySelection: true,
      pendingImportId: pending.pendingImportId,
      candidates: pending.candidates,
      candidateDetails: pending.candidateDetails,
      suggestedEntry: pending.candidates[0],
      isAddToProject,
    };
  }

  async function commitPendingCandidateList(
    pending: PendingCandidateBatch,
    selectedCandidates: string[]
  ): Promise<ImportProjectPromptResult> {
    const opId = crypto.randomUUID();
    const res = await workspaceManager.commitPendingCandidates(pending, selectedCandidates, {
      previewManager,
      invalidateProjectFn,
      onProgress: (done, total, label) => emitBatchProgress(opId, done, total, label),
    });

    if (res.ok) {
      const ws = workspaceManager.getActiveWorkspace();
      const activeComp = workspaceManager.getActiveComposition();
      projectDirty = pending.isAddToProject ? Boolean(ws?.isDirty) : false;
      latestUiExportSettings = activeComp?.exportSettings ?? null;
      emitWorkspaceUpdated();
      return {
        canceled: false,
        ok: true,
        isAddToProject: pending.isAddToProject,
        session: res.session ?? previewManager.getActiveSessionInfo() ?? undefined,
        workspace: res.workspace ?? undefined,
        project: workspaceManager.getProjectSummary(projectDirty) ?? undefined,
        batchReport: res.batchReport,
        restoredExportSettings: activeComp?.exportSettings,
      };
    }

    emitWorkspaceUpdated();
    return {
      canceled: false,
      ok: false,
      isAddToProject: pending.isAddToProject,
      preflight: res.preflight,
      assetTree: res.assetTree,
      analysis: res.analysis,
      workspace: res.workspace ?? undefined,
      batchReport: res.batchReport,
      error: res.error,
    };
  }

  async function confirmPendingImport(
    pendingImportId: string,
    entryFile: string
  ): Promise<ImportProjectPromptResult> {
    return confirmImportCandidates(pendingImportId, [entryFile]);
  }

  async function confirmImportCandidates(
    pendingImportId: string,
    entryFiles: string[]
  ): Promise<ImportProjectPromptResult> {
    const pending = pendingImports.get(pendingImportId);
    if (!pending) {
      throw new Error(`Pending import "${pendingImportId}" not found or expired`);
    }
    pendingImports.delete(pendingImportId);
    return commitPendingCandidateList(pending, entryFiles);
  }

  async function importBatchHtmlFiles(
    filePaths: string[],
    isAddToProject = false
  ): Promise<ImportProjectPromptResult> {
    const opId = crypto.randomUUID();
    const res = await workspaceManager.importBatchHtmlFiles(filePaths, {
      addToCurrent: isAddToProject,
      previewManager,
      invalidateProjectFn,
      onProgress: (done, total, label) => emitBatchProgress(opId, done, total, label),
    });

    if (res.ok) {
      const ws = workspaceManager.getActiveWorkspace();
      const activeComp = workspaceManager.getActiveComposition();
      projectDirty = isAddToProject ? Boolean(ws?.isDirty) : false;
      latestUiExportSettings = activeComp?.exportSettings ?? null;
      emitWorkspaceUpdated();
      return {
        canceled: false,
        ok: true,
        isAddToProject,
        session: res.session ?? previewManager.getActiveSessionInfo() ?? undefined,
        workspace: res.workspace ?? undefined,
        project: workspaceManager.getProjectSummary(projectDirty) ?? undefined,
        batchReport: res.batchReport,
        restoredExportSettings: activeComp?.exportSettings,
      };
    }

    emitWorkspaceUpdated();
    return {
      canceled: false,
      ok: false,
      isAddToProject,
      workspace: res.workspace ?? undefined,
      batchReport: res.batchReport,
      error: res.error,
    };
  }

  async function createPastedHtmlSession(
    html: string,
    title?: string
  ): ReturnType<PreviewContainerManager["openVerifiedDirectory"]> {
    const res = await workspaceManager.createOrReplacePastedHtml(
      html,
      title,
      previewManager,
      invalidateProjectFn
    );
    if (res.ok) {
      projectDirty = false;
      latestUiExportSettings = workspaceManager.getActiveComposition()?.exportSettings ?? null;
      emitWorkspaceUpdated();
      return { ok: true, session: res.session };
    }
    return {
      ok: false,
      preflight: res.preflight,
      assetTree: res.assetTree,
      analysis: res.analysis,
    };
  }

  async function switchActiveComposition(compositionId: string): Promise<SwitchCompositionResult> {
    try {
      const session = await workspaceManager.mountCompositionInPreview(compositionId, previewManager);
      const comp = workspaceManager.getComposition(compositionId);
      latestUiExportSettings = comp?.exportSettings ?? null;
      emitWorkspaceUpdated();
      return {
        ok: true,
        session,
        workspace: workspaceManager.getSnapshot() ?? undefined,
        restoredExportSettings: comp?.exportSettings,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function removeComposition(compositionId: string): Promise<RemoveCompositionResult> {
    try {
      const res = await workspaceManager.removeComposition(
        compositionId,
        previewManager,
        invalidateScopeFn
      );
      const activeComp = workspaceManager.getActiveComposition();
      latestUiExportSettings = activeComp?.exportSettings ?? null;
      projectDirty = Boolean(res.workspace?.isDirty);
      emitWorkspaceUpdated();
      return {
        ok: true,
        session: res.nextActiveSession !== undefined ? res.nextActiveSession : previewManager.getActiveSessionInfo(),
        workspace: res.workspace ?? undefined,
        restoredExportSettings: activeComp?.exportSettings,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function updateCompositionExportSettings(
    compositionId: string,
    settings: ProjectExportSettings
  ): ProjectWorkspaceSnapshot {
    const normalized = validateProjectExportSettings(settings);
    const snap = workspaceManager.updateCompositionExportSettings(compositionId, normalized);
    if (workspaceManager.getActiveComposition()?.compositionId === compositionId) {
      latestUiExportSettings = normalized;
    }
    projectDirty = snap.isDirty;
    emitWorkspaceUpdated();
    return snap;
  }

  async function saveProjectToPath(
    sessionId: string,
    targetMfprojPath: string,
    exportSettings: ProjectExportSettings,
    projectTitle?: string
  ): Promise<SaveProjectResult> {
    const ws = workspaceManager.getActiveWorkspace();
    const session = previewManager.getSession(sessionId);
    if (!ws && !session) {
      throw new Error(`Session "${sessionId}" is not active`);
    }
    if (session && (!ws || session.projectId !== ws.projectId)) {
      workspaceManager.adoptUnmanagedPreviewSession(session);
    }
    const normalizedSettings = validateProjectExportSettings(exportSettings);
    const saved = await workspaceManager.saveWorkspaceToPath({
      targetMfprojPath,
      appVersion: app.getVersion() || "2.0.0",
      projectTitle,
      activeExportSettingsOverride: normalizedSettings,
    });

    projectDirty = false;
    latestUiExportSettings = normalizedSettings;
    emitWorkspaceUpdated();

    return {
      ok: true,
      canceled: false,
      project: saved.project,
      workspace: saved.workspace,
      savedFileCount: saved.outcome.savedFileCount,
      totalContentBytes: saved.outcome.totalContentBytes,
      zipSizeBytes: saved.outcome.zipSizeBytes,
      warnings: saved.outcome.warnings,
    };
  }

  async function openProjectFromPath(mfprojPath: string): Promise<OpenProjectPromptResult> {
    try {
      const res = await workspaceManager.openWorkspaceFromPath({
        mfprojPath,
        previewManager,
        invalidateProjectFn,
      });
      if (!res.ok) {
        return {
          canceled: false,
          ok: false,
          errorCode: res.errorCode,
          error: res.error,
        };
      }

      projectDirty = false;
      latestUiExportSettings = res.restoredExportSettings;
      emitWorkspaceUpdated();

      return {
        canceled: false,
        ok: true,
        session: res.session,
        project: res.project,
        workspace: res.workspace,
        restoredExportSettings: res.restoredExportSettings,
      };
    } catch (err: unknown) {
      return {
        canceled: false,
        ok: false,
        errorCode: err instanceof ProjectArchiveError ? err.code : undefined,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  ipcMain.handle(IPC_CHANNELS.getRuntimeInfo, async (event): Promise<RuntimeInfoSnapshot> => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    return {
      pinnedRuntime: PINNED_RUNTIME,
      electronVersion: process.versions.electron ?? null,
      nodeVersion: process.version,
      supportedFormats: ["mp4", "mov"],
      crfSupportedFormats: ["mp4"],
      proresValidatedProfile: "4444",
    };
  });

  ipcMain.handle(IPC_CHANNELS.openCompositionDialog, async (event): Promise<ImportProjectPromptResult> => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const picked = await dialog.showOpenDialog(studioWindow, {
      title: "Select Composition HTML File(s)",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "HTML Compositions", extensions: ["html", "htm"] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { canceled: true };
    }
    if (picked.filePaths.length === 1) {
      const single = await workspaceManager.replaceWithSingleOriginalHtml(
        picked.filePaths[0],
        previewManager,
        invalidateProjectFn
      );
      if (single.ok) {
        projectDirty = false;
        latestUiExportSettings = workspaceManager.getActiveComposition()?.exportSettings ?? null;
        emitWorkspaceUpdated();
        return {
          canceled: false,
          ok: true,
          session: single.session,
          workspace: single.workspace,
          restoredExportSettings: latestUiExportSettings ?? undefined,
        };
      }
      return {
        canceled: false,
        ok: false,
        preflight: single.preflight,
        assetTree: single.assetTree,
        analysis: single.analysis,
      };
    }
    return importBatchHtmlFiles(picked.filePaths, false);
  });

  ipcMain.handle(IPC_CHANNELS.importBatchHtmlDialog, async (event): Promise<ImportProjectPromptResult> => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const picked = await dialog.showOpenDialog(studioWindow, {
      title: "Select Batch HTML Compositions",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "HTML Compositions", extensions: ["html", "htm"] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { canceled: true };
    }
    return importBatchHtmlFiles(picked.filePaths, false);
  });

  ipcMain.handle(IPC_CHANNELS.openFolderDialog, async (event): Promise<ImportProjectPromptResult> => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const picked = await dialog.showOpenDialog(studioWindow, {
      title: "Select Composition Project Folder",
      properties: ["openDirectory"],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { canceled: true };
    }
    try {
      return await importProjectFromFolder(picked.filePaths[0], false);
    } catch (err: unknown) {
      return {
        canceled: false,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.openZipDialog, async (event): Promise<ImportProjectPromptResult> => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const picked = await dialog.showOpenDialog(studioWindow, {
      title: "Import Project ZIP Archive",
      properties: ["openFile"],
      filters: [{ name: "ZIP Project Archives (*.zip)", extensions: ["zip"] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { canceled: true };
    }
    try {
      return await importProjectFromZip(picked.filePaths[0], false);
    } catch (err: unknown) {
      return {
        canceled: false,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle(IPC_CHANNELS.addToProjectDialog, async (event, payload: unknown): Promise<ImportProjectPromptResult> => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const rawKind = payload && typeof payload === "object" ? (payload as Record<string, unknown>).kind : "html";
    const kind = rawKind === "folder" || rawKind === "zip" ? rawKind : "html";

    if (kind === "folder") {
      const picked = await dialog.showOpenDialog(studioWindow, {
        title: "Add Folder Compositions to Project",
        properties: ["openDirectory"],
      });
      if (picked.canceled || picked.filePaths.length === 0) return { canceled: true };
      try {
        return await importProjectFromFolder(picked.filePaths[0], true);
      } catch (err: unknown) {
        return { canceled: false, ok: false, isAddToProject: true, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (kind === "zip") {
      const picked = await dialog.showOpenDialog(studioWindow, {
        title: "Add ZIP Compositions to Project",
        properties: ["openFile"],
        filters: [{ name: "ZIP Project Archives (*.zip)", extensions: ["zip"] }],
      });
      if (picked.canceled || picked.filePaths.length === 0) return { canceled: true };
      try {
        return await importProjectFromZip(picked.filePaths[0], true);
      } catch (err: unknown) {
        return { canceled: false, ok: false, isAddToProject: true, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const picked = await dialog.showOpenDialog(studioWindow, {
      title: "Add HTML Composition(s) to Project",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "HTML Compositions", extensions: ["html", "htm"] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { canceled: true };
    return importBatchHtmlFiles(picked.filePaths, true);
  });

  ipcMain.handle(IPC_CHANNELS.confirmImportEntry, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid confirmImportEntry payload");
    }
    const p = payload as Record<string, unknown>;
    const pendingImportId = assertNonEmptyString(p.pendingImportId, "pendingImportId");
    const entryFile = assertNonEmptyString(p.entryFile, "entryFile");
    return confirmPendingImport(pendingImportId, entryFile);
  });

  ipcMain.handle(IPC_CHANNELS.confirmImportCandidates, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid confirmImportCandidates payload");
    }
    const p = payload as Record<string, unknown>;
    const pendingImportId = assertNonEmptyString(p.pendingImportId, "pendingImportId");
    if (!Array.isArray(p.entryFiles) || p.entryFiles.length === 0) {
      throw new Error("entryFiles must be a non-empty string array");
    }
    const entryFiles = p.entryFiles.map((item) => assertNonEmptyString(item, "entryFiles[]"));
    return confirmImportCandidates(pendingImportId, entryFiles);
  });

  ipcMain.handle(IPC_CHANNELS.cancelPendingImport, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    if (!payload || typeof payload !== "object") return { ok: true };
    const p = payload as Record<string, unknown>;
    if (typeof p.pendingImportId === "string") {
      const pending = pendingImports.get(p.pendingImportId);
      if (pending) {
        pendingImports.delete(p.pendingImportId);
        await purgeSessionDirectoryAsync(pending.workingDir).catch(() => {});
      }
    }
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.getWorkspaceSnapshot, async (event) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    return workspaceManager.getSnapshot();
  });

  ipcMain.handle(IPC_CHANNELS.switchActiveComposition, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const compositionId = assertNonEmptyString((payload as Record<string, unknown> | null)?.compositionId, "compositionId");
    return switchActiveComposition(compositionId);
  });

  ipcMain.handle(IPC_CHANNELS.removeComposition, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const compositionId = assertNonEmptyString((payload as Record<string, unknown> | null)?.compositionId, "compositionId");
    return removeComposition(compositionId);
  });

  ipcMain.handle(IPC_CHANNELS.updateCompositionExportSettings, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid updateCompositionExportSettings payload");
    }
    const p = payload as Record<string, unknown>;
    const compositionId = assertNonEmptyString(p.compositionId, "compositionId");
    const settings = validateProjectExportSettings(p.exportSettings);
    return updateCompositionExportSettings(compositionId, settings);
  });

  ipcMain.handle(IPC_CHANNELS.refreshAssetTree, async (event, payload: SessionIdPayload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const sessionId = assertNonEmptyString(payload?.sessionId, "sessionId");
    const res = await previewManager.refreshSessionAssets(sessionId);
    workspaceManager.syncActiveCompositionFromRefresh({
      preflight: res.preflight,
      assetTree: res.assetTree,
      analysis: res.analysis,
    });
    emitWorkspaceUpdated();
    return res;
  });

  ipcMain.handle(
    IPC_CHANNELS.runStaticAnalysis,
    async (event, payload: SessionIdPayload): Promise<CompositionAnalysisReport> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      const sessionId = assertNonEmptyString(payload?.sessionId, "sessionId");
      const report = previewManager.runStaticAnalysis(sessionId);
      const sess = previewManager.getSession(sessionId);
      if (sess) {
        workspaceManager.syncActiveCompositionFromRefresh({
          preflight: sess.preflight,
          assetTree: sess.assetTree,
          analysis: report,
        });
        emitWorkspaceUpdated();
      }
      return report;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.inspectElement,
    async (
      event,
      payload: { sessionId?: string; selector?: string }
    ): Promise<InspectElementResult> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      const sessionId = assertNonEmptyString(payload?.sessionId, "sessionId");
      const selector = assertNonEmptyString(payload?.selector, "selector");
      return previewManager.inspectElement(sessionId, selector);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.clearInspectOverlay,
    async (event, payload: SessionIdPayload): Promise<{ ok: boolean }> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      const sessionId = assertNonEmptyString(payload?.sessionId, "sessionId");
      return previewManager.clearInspectOverlay(sessionId);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.previewDiagnosticDiff,
    async (
      event,
      payload: { sessionId?: string; diagnosticId?: string }
    ): Promise<DiagnosticCodeDiffPreview> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      const sessionId = assertNonEmptyString(payload?.sessionId, "sessionId");
      const diagnosticId = assertNonEmptyString(payload?.diagnosticId, "diagnosticId");
      return previewManager.previewDiagnosticDiff(sessionId, diagnosticId);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.confirmApplyDiagnosticFix,
    async (
      event,
      payload: { sessionId?: string; proposalId?: string }
    ): Promise<ApplyDiagnosticFixResult> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      const sessionId = assertNonEmptyString(payload?.sessionId, "sessionId");
      const proposalId = assertNonEmptyString(payload?.proposalId, "proposalId");
      const res = await workspaceManager.applyDiagnosticFixToActiveComposition(
        sessionId,
        proposalId,
        previewManager,
        (projectId, compositionId) => renderQueue.hasPendingOrActiveForScope(projectId, compositionId)
      );
      if (res.ok) {
        projectDirty = true;
        emitWorkspaceUpdated();
      }
      return res;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.cancelDiagnosticDiff,
    async (event, payload: SessionIdPayload): Promise<{ ok: boolean }> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      if (payload?.sessionId) {
        await previewManager.clearInspectOverlay(payload.sessionId);
      }
      return { ok: true };
    }
  );

  ipcMain.handle(IPC_CHANNELS.loadPastedHtml, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const valid = validateLoadPastedHtml(payload);
    return createPastedHtmlSession(valid.html, valid.title);
  });

  ipcMain.handle(IPC_CHANNELS.closeSession, async (event, payload: SessionIdPayload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    if (!payload || typeof payload.sessionId !== "string") {
      throw new Error("Invalid sessionId");
    }
    await workspaceManager.closeWorkspace(invalidateProjectFn, previewManager);
    projectDirty = false;
    latestUiExportSettings = null;
    emitWorkspaceUpdated();
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.previewSetBounds, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    previewManager.setBounds(validatePreviewBounds(payload));
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.previewSetViewport, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const valid = validateViewportPayload(payload);
    return previewManager.setViewport(valid.panelRect, valid.mode);
  });

  ipcMain.handle(IPC_CHANNELS.previewSeek, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const valid = validateSeekPayload(payload);
    return previewManager.seekPreview(valid.sessionId, valid.timeSec);
  });

  ipcMain.handle(IPC_CHANNELS.previewGetTimelineInfo, async (event, payload: SessionIdPayload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    assertNonEmptyString(payload?.sessionId, "sessionId");
    return previewManager.getTimelineState(payload.sessionId);
  });

  ipcMain.handle(
    IPC_CHANNELS.chooseExportPath,
    async (event, payload): Promise<ChooseExportPathResult> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      const valid = validateChooseExportPath(payload);
      const session = previewManager.getSession(valid.sessionId);
      if (!session) {
        throw new Error(`Session "${valid.sessionId}" is not active`);
      }

      const ext = valid.format === "mov" ? "mov" : "mp4";
      const baseTitle = path.parse(session.title).name.replace(/[^a-zA-Z0-9_-]/g, "_") || "render";
      const defaultPath = path.join(renderOutputBase, `${baseTitle}.${ext}`);

      const picked = await dialog.showSaveDialog(studioWindow, {
        title: valid.format === "mov" ? "Export ProRes 4444 MOV" : "Export H.264 MP4",
        defaultPath,
        filters: [
          valid.format === "mov"
            ? { name: "QuickTime ProRes 4444 (*.mov)", extensions: ["mov"] }
            : { name: "MPEG-4 H.264 (*.mp4)", extensions: ["mp4"] },
        ],
      });

      if (picked.canceled || !picked.filePath) {
        return { canceled: true };
      }

      const exportTicketId = crypto.randomUUID();
      exportTickets.set(exportTicketId, {
        sessionId: valid.sessionId,
        format: valid.format,
        outputPath: picked.filePath,
      });

      return {
        canceled: false,
        exportTicketId,
        displayFileName: path.basename(picked.filePath),
      };
    }
  );

  function enqueueValidatedSessionRender(payload: unknown) {
    const valid = validateSessionRenderPayload(payload);
    const session = previewManager.getSession(valid.sessionId);
    if (!session) {
      throw new Error(`Session "${valid.sessionId}" is not active`);
    }

    const resolvedFps = valid.fps ?? session.fps;
    if (!resolvedFps) {
      throw new Error("Export FPS is required when composition source FPS is Unknown");
    }

    const activeComp = workspaceManager.getActiveComposition();
    const projectId = session.projectId ?? activeComp?.projectId;
    const compositionId = session.compositionId ?? activeComp?.compositionId;
    const compositionTitle = activeComp?.title ?? session.title;

    renderJobSeq += 1;
    const jobId = `render_${session.sessionId.slice(0, 8)}_${Date.now()}_${renderJobSeq}`;
    const ext = valid.format === "mov" ? "mov" : "mp4";
    let outputPath = path.join(renderOutputBase, `${jobId}.${ext}`);

    if (valid.exportTicketId) {
      const ticket = exportTickets.get(valid.exportTicketId);
      if (!ticket || ticket.sessionId !== valid.sessionId || ticket.format !== valid.format) {
        throw new Error("Invalid or expired export destination ticket");
      }
      exportTickets.delete(valid.exportTicketId);
      outputPath = ticket.outputPath;
    }

    const exportSettingsSnapshot = {
      format: valid.format,
      quality: valid.quality,
      fps: { ...resolvedFps },
      crf: valid.format === "mp4" ? (valid.crf ?? null) : null,
      proresProfile: valid.format === "mov" ? ("4444" as const) : undefined,
    };

    const req: RenderJobRequest = {
      jobId,
      projectId,
      compositionId,
      compositionTitle,
      stageDir: session.stageDir,
      entryFile: session.entryFile,
      outputPath,
      format: valid.format,
      quality: valid.quality,
      crf: valid.format === "mp4" ? valid.crf : undefined,
      proresProfile: valid.format === "mov" ? "4444" : undefined,
      fps: resolvedFps,
      workers: valid.workers,
      strictness: "strict",
      exportSettingsSnapshot,
    };

    return renderQueue.enqueue({
      sessionId: session.sessionId,
      title: compositionTitle,
      request: req,
      onProgress: (progressEvent) => {
        if (!studioWindow.isDestroyed() && !studioContents.isDestroyed()) {
          studioContents.send(IPC_CHANNELS.eventRenderProgress, progressEvent);
        }
      },
    });
  }

  function enqueueBatchRender(
    mode: "selected" | "all_valid",
    compositionIds?: string[]
  ): BatchQueueEnqueueResult {
    const ws = workspaceManager.getActiveWorkspace();
    if (!ws || ws.compositions.size === 0) {
      throw new Error("No compositions in active workspace to queue");
    }

    const targets =
      mode === "all_valid"
        ? Array.from(ws.compositions.values())
        : (compositionIds && compositionIds.length > 0
            ? compositionIds
            : ws.activeCompositionId
              ? [ws.activeCompositionId]
              : []
          )
            .map((id) => ws.compositions.get(id))
            .filter((c): c is NonNullable<typeof c> => Boolean(c));

    const enqueuedItems: BatchQueueEnqueueResult["enqueuedItems"] = [];
    const skipped: BatchQueueEnqueueResult["skipped"] = [];
    const activePreviewSess = previewManager.getActiveSession();

    for (const comp of targets) {
      if (!comp.preflight.ok) {
        skipped.push({
          compositionId: comp.compositionId,
          title: comp.title,
          reason: "Failed offline preflight validation",
        });
        continue;
      }

      const resolvedFps =
        comp.exportSettings.fpsMode === "source"
          ? comp.fps
          : comp.exportSettings.fpsMode === "explicit"
            ? comp.exportSettings.fps
            : null;
      if (!resolvedFps) {
        skipped.push({
          compositionId: comp.compositionId,
          title: comp.title,
          reason: "Export FPS not selected (source FPS is Unknown)",
        });
        continue;
      }

      renderJobSeq += 1;
      const jobId = `render_${comp.compositionId}_${Date.now()}_${renderJobSeq}`;
      const ext = comp.exportSettings.format === "mov" ? "mov" : "mp4";
      const outputPath = path.join(renderOutputBase, `${jobId}.${ext}`);
      const exportSettingsSnapshot = {
        format: comp.exportSettings.format,
        quality: comp.exportSettings.quality,
        fps: { ...resolvedFps },
        crf: comp.exportSettings.format === "mp4" ? comp.exportSettings.crf : null,
        proresProfile: comp.exportSettings.format === "mov" ? ("4444" as const) : undefined,
      };

      const boundSessionId =
        activePreviewSess && activePreviewSess.compositionId === comp.compositionId
          ? activePreviewSess.sessionId
          : `${ws.projectId}:${comp.compositionId}`;

      const req: RenderJobRequest = {
        jobId,
        projectId: ws.projectId,
        compositionId: comp.compositionId,
        compositionTitle: comp.title,
        stageDir: comp.stageDir,
        entryFile: comp.entryFile,
        outputPath,
        format: comp.exportSettings.format,
        quality: comp.exportSettings.quality,
        crf: comp.exportSettings.format === "mp4" && comp.exportSettings.crf !== null
          ? comp.exportSettings.crf
          : undefined,
        proresProfile: comp.exportSettings.format === "mov" ? "4444" : undefined,
        fps: resolvedFps,
        strictness: "strict",
        exportSettingsSnapshot,
      };

      const { item } = renderQueue.enqueue({
        sessionId: boundSessionId,
        title: comp.title,
        request: req,
        onProgress: (progressEvent) => {
          if (!studioWindow.isDestroyed() && !studioContents.isDestroyed()) {
            studioContents.send(IPC_CHANNELS.eventRenderProgress, progressEvent);
          }
        },
      });
      enqueuedItems.push(item);
    }

    return { enqueuedItems, skipped };
  }

  ipcMain.handle(IPC_CHANNELS.enqueueBatchRender, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid enqueueBatchRender payload");
    }
    const p = payload as Record<string, unknown>;
    const mode = p.mode === "all_valid" ? "all_valid" : "selected";
    const compositionIds = Array.isArray(p.compositionIds)
      ? p.compositionIds.map((id) => assertNonEmptyString(id, "compositionIds[]"))
      : undefined;
    return enqueueBatchRender(mode, compositionIds);
  });

  ipcMain.handle(IPC_CHANNELS.startSessionRender, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const { completion } = enqueueValidatedSessionRender(payload);
    return completion;
  });

  ipcMain.handle(IPC_CHANNELS.enqueueRenderJob, async (event, payload) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const { item } = enqueueValidatedSessionRender(payload);
    return item;
  });

  ipcMain.handle(
    IPC_CHANNELS.getRenderQueueSnapshot,
    async (event): Promise<RenderQueueSnapshot> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      return renderQueue.getSnapshot();
    }
  );

  ipcMain.handle(IPC_CHANNELS.cancelQueueItem, async (event, payload: { jobId?: string }) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const jobId = validateRenderJobId(payload?.jobId);
    return renderQueue.cancel(jobId, "studio_ui_cancelled");
  });

  ipcMain.handle(IPC_CHANNELS.clearFinishedQueueItems, async (event) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    return { cleared: renderQueue.clearFinished() };
  });

  ipcMain.handle(
    IPC_CHANNELS.getRenderJobLog,
    async (event, payload: { jobId?: string }): Promise<RenderJobLogSummary> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      const jobId = validateRenderJobId(payload?.jobId);
      const summary = logStore.getJobLog(jobId);
      if (!summary) {
        throw new Error(`No render log available for job "${jobId}"`);
      }
      return summary;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.exportRenderJobLog,
    async (event, payload: { jobId?: string }): Promise<ExportRenderLogResult> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      return exportRenderLogWithSaveDialog({
        logStore,
        rawJobId: payload?.jobId,
        defaultDir: renderOutputBase,
        showSaveDialog: (opts) => dialog.showSaveDialog(studioWindow, opts),
      });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.getRuntimeTelemetry,
    async (event): Promise<RuntimeTelemetrySnapshot> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      return telemetryService.getLatestOrSample();
    }
  );

  ipcMain.handle(IPC_CHANNELS.cancelSessionRender, async (event, payload: { jobId?: string }) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const jobId = validateRenderJobId(payload?.jobId);
    return { cancelled: renderQueue.cancel(jobId, "studio_ui_cancelled").cancelled };
  });

  ipcMain.handle(IPC_CHANNELS.openOutputLocation, async (event, payload: { jobId?: string }) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const jobId = validateRenderJobId(payload?.jobId);
    const outputPath = completedOutputs.get(jobId);
    if (!outputPath || !fs.existsSync(outputPath)) {
      return { opened: false, reason: "Output file unavailable for this jobId" };
    }
    shell.showItemInFolder(outputPath);
    return { opened: true };
  });

  async function saveProjectWithDialogFallback(params: {
    sessionId: string;
    saveAs: boolean;
    exportSettings: ProjectExportSettings;
    projectTitle?: string;
  }): Promise<SaveProjectResult> {
    const ws = workspaceManager.getActiveWorkspace();
    const session = previewManager.getSession(params.sessionId);
    if (!ws && !session) {
      throw new Error(`Session "${params.sessionId}" is not active`);
    }
    let targetPath: string | null = !params.saveAs && ws?.targetMfprojPath ? ws.targetMfprojPath : null;
    if (!targetPath) {
      const safeBase =
        path
          .parse(ws?.projectTitle || session?.title || "motion-project")
          .name.replace(/[^a-zA-Z0-9._-]/g, "_") || "motion-project";
      let defaultDir = renderOutputBase;
      try {
        const docsDir = app.getPath("documents");
        if (docsDir && fs.existsSync(docsDir)) {
          defaultDir = docsDir;
        }
      } catch {
        // Fallback to renderOutputBase
      }
      const defaultPath = ws?.targetMfprojPath ?? path.join(defaultDir, `${safeBase}${MFPROJ_EXTENSION}`);
      const picked = await dialog.showSaveDialog(studioWindow, {
        title: params.saveAs ? "Save MF Motion Project As" : "Save MF Motion Project",
        defaultPath,
        filters: [{ name: "MF Motion Project (*.mfproj)", extensions: ["mfproj"] }],
      });
      if (picked.canceled || !picked.filePath) {
        return { ok: false, canceled: true };
      }
      targetPath = picked.filePath.toLowerCase().endsWith(MFPROJ_EXTENSION)
        ? picked.filePath
        : `${picked.filePath}${MFPROJ_EXTENSION}`;
    }

    try {
      return await saveProjectToPath(params.sessionId, targetPath, params.exportSettings, params.projectTitle);
    } catch (err: unknown) {
      return {
        ok: false,
        canceled: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function showGuardPromptDialog(
    actionLabel: string,
    effectiveDirty: boolean,
    activeOrQueuedCount: number
  ): Promise<ConfirmReplaceSessionResult["action"]> {
    if (!effectiveDirty && activeOrQueuedCount === 0) {
      return "proceed";
    }
    if (studioWindow.isDestroyed()) {
      return "cancel";
    }

    const detailLines: string[] = [];
    if (effectiveDirty) {
      detailLines.push("Current project has unsaved edits or export setting changes.");
    }
    if (activeOrQueuedCount > 0) {
      detailLines.push(
        `Render queue currently has ${activeOrQueuedCount} active or queued job(s) that will be cancelled if the current session is closed.`
      );
    }

    if (effectiveDirty) {
      const res = await dialog.showMessageBox(studioWindow, {
        type: "warning",
        title: actionLabel,
        message: `Proceed with "${actionLabel}"?`,
        detail: detailLines.join("\n"),
        buttons: [
          "Cancel",
          activeOrQueuedCount > 0 ? "Discard & Cancel Queue" : "Discard Changes",
          activeOrQueuedCount > 0 ? "Save & Cancel Queue" : "Save & Continue",
        ],
        defaultId: 2,
        cancelId: 0,
      });
      if (res.response === 1) return "proceed";
      if (res.response === 2) return "save_and_proceed";
      return "cancel";
    }

    const res = await dialog.showMessageBox(studioWindow, {
      type: "warning",
      title: actionLabel,
      message: `Cancel active/queued renders and "${actionLabel}"?`,
      detail: detailLines.join("\n"),
      buttons: ["Cancel", "Cancel Queue & Continue"],
      defaultId: 0,
      cancelId: 0,
    });
    return res.response === 1 ? "proceed" : "cancel";
  }

  function getCloseGuardState(): {
    needsPrompt: boolean;
    isDirty: boolean;
    activeOrQueuedCount: number;
  } {
    const ws = workspaceManager.getActiveWorkspace();
    const hasLiveSession = previewManager.getActiveSession() !== null;
    const effectiveDirty = hasLiveSession && (projectDirty || Boolean(ws?.isDirty));
    const snap = renderQueue.getSnapshot();
    const activeOrQueuedCount = snap.activeCount + snap.queuedCount;
    return {
      needsPrompt: effectiveDirty || activeOrQueuedCount > 0,
      isDirty: effectiveDirty,
      activeOrQueuedCount,
    };
  }

  async function resolveApplicationClose(
    promptOverride?: (ctx: {
      actionLabel: string;
      isDirty: boolean;
      activeOrQueuedCount: number;
    }) => Promise<ConfirmReplaceSessionResult["action"]>
  ): Promise<boolean> {
    const guard = getCloseGuardState();
    if (!guard.needsPrompt) {
      return true;
    }

    const action = promptOverride
      ? await promptOverride({
          actionLabel: "Close MF Motion Gen 2.0",
          isDirty: guard.isDirty,
          activeOrQueuedCount: guard.activeOrQueuedCount,
        })
      : await showGuardPromptDialog(
          "Close MF Motion Gen 2.0",
          guard.isDirty,
          guard.activeOrQueuedCount
        );

    if (action === "cancel") {
      return false;
    }
    if (action === "save_and_proceed") {
      const session = previewManager.getActiveSession();
      const ws = workspaceManager.getActiveWorkspace();
      const activeComp = workspaceManager.getActiveComposition();
      if (session) {
        const fallbackSettings: ProjectExportSettings = latestUiExportSettings ?? activeComp?.exportSettings ?? {
          format: "mp4",
          quality: "standard",
          fpsMode: session.fps ? "source" : "unset",
          fps: session.fps,
          crf: null,
        };
        const saveRes = await saveProjectWithDialogFallback({
          sessionId: session.sessionId,
          saveAs: false,
          exportSettings: fallbackSettings,
          projectTitle: ws?.projectTitle,
        });
        if (!saveRes.ok || saveRes.canceled) {
          return false;
        }
      }
    }
    return true;
  }

  ipcMain.handle(IPC_CHANNELS.syncProjectUiState, async (event, payload: unknown) => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid syncProjectUiState payload");
    }
    const p = payload as Record<string, unknown>;
    const hasLiveSession = previewManager.getActiveSession() !== null;
    projectDirty = hasLiveSession ? Boolean(p.isDirty) : false;
    latestUiExportSettings =
      p.exportSettings === null || p.exportSettings === undefined
        ? null
        : validateProjectExportSettings(p.exportSettings);
    workspaceManager.markCompositionDirtyFromUi(projectDirty, latestUiExportSettings);
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.saveProject, async (event, payload: unknown): Promise<SaveProjectResult> => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid saveProject payload");
    }
    const p = payload as Record<string, unknown>;
    const sessionId = assertNonEmptyString(p.sessionId, "sessionId");
    const saveAs = p.saveAs === true;
    const projectTitle = typeof p.projectTitle === "string" ? p.projectTitle : undefined;
    const exportSettings = validateProjectExportSettings(p.exportSettings);
    return saveProjectWithDialogFallback({ sessionId, saveAs, exportSettings, projectTitle });
  });

  ipcMain.handle(IPC_CHANNELS.openProjectDialog, async (event): Promise<OpenProjectPromptResult> => {
    assertAuthorizedStudioSender(event, studioContents, studioOrigin);
    const picked = await dialog.showOpenDialog(studioWindow, {
      title: "Open MF Motion Project",
      properties: ["openFile"],
      filters: [{ name: "MF Motion Project (*.mfproj)", extensions: ["mfproj"] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { canceled: true };
    }
    return openProjectFromPath(picked.filePaths[0]);
  });

  ipcMain.handle(
    IPC_CHANNELS.confirmReplaceSession,
    async (event, payload: unknown): Promise<ConfirmReplaceSessionResult> => {
      assertAuthorizedStudioSender(event, studioContents, studioOrigin);
      if (!payload || typeof payload !== "object") {
        throw new Error("Invalid confirmReplaceSession payload");
      }
      const p = payload as Record<string, unknown>;
      const actionLabel = assertNonEmptyString(p.actionLabel, "actionLabel");
      const isDirty = Boolean(p.isDirty);
      const ws = workspaceManager.getActiveWorkspace();
      const hasLiveSession = previewManager.getActiveSession() !== null;
      const snap = renderQueue.getSnapshot();
      const liveQueueCount = snap.activeCount + snap.queuedCount;
      const reportedQueueCount =
        typeof p.activeOrQueuedCount === "number" &&
        Number.isInteger(p.activeOrQueuedCount) &&
        p.activeOrQueuedCount >= 0
          ? p.activeOrQueuedCount
          : 0;
      const activeOrQueuedCount = Math.max(liveQueueCount, reportedQueueCount);
      const action = await showGuardPromptDialog(
        actionLabel,
        hasLiveSession && (isDirty || Boolean(ws?.isDirty)),
        activeOrQueuedCount
      );
      return { action };
    }
  );

  return {
    createPastedHtmlSession,
    importProjectFromFolder,
    importProjectFromZip,
    importBatchHtmlFiles,
    confirmPendingImport,
    confirmImportCandidates,
    switchActiveComposition,
    removeComposition,
    updateCompositionExportSettings,
    enqueueBatchRender,
    getWorkspaceSnapshot: () => workspaceManager.getSnapshot(),
    saveProjectToPath,
    openProjectFromPath,
    getActiveProjectSummary(isDirty = false) {
      return workspaceManager.getProjectSummary(isDirty);
    },
    getCloseGuardState,
    resolveApplicationClose,
    getCompletedOutputPath(jobId: string) {
      return completedOutputs.get(jobId) ?? null;
    },
    async dispose() {
      telemetryService.dispose();
      exportTickets.clear();
      completedOutputs.clear();
      for (const pending of pendingImports.values()) {
        await purgeSessionDirectoryAsync(pending.workingDir).catch(() => {});
      }
      pendingImports.clear();
      for (const ch of Object.values(IPC_CHANNELS)) {
        try {
          ipcMain.removeHandler(ch);
        } catch {
          // Event channels have no handle
        }
      }
      await workspaceManager.closeWorkspace(invalidateProjectFn, previewManager);
      await renderQueue.shutdown();
    },
  };
}

export function formatPreflightBlockMessage(preflight: PreflightResult): string {
  return preflight.blockers.map((b) => `[${b.code}] ${b.message}`).join("\n");
}
