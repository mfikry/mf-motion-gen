const { contextBridge, ipcRenderer } = require("electron");

const CHANNELS = {
  getRuntimeInfo: "studio:getRuntimeInfo",
  openCompositionDialog: "studio:openCompositionDialog",
  openFolderDialog: "studio:openFolderDialog",
  openZipDialog: "studio:openZipDialog",
  confirmImportEntry: "studio:confirmImportEntry",
  cancelPendingImport: "studio:cancelPendingImport",
  refreshAssetTree: "studio:refreshAssetTree",
  runStaticAnalysis: "studio:runStaticAnalysis",
  inspectElement: "studio:inspectElement",
  clearInspectOverlay: "studio:clearInspectOverlay",
  previewDiagnosticDiff: "studio:previewDiagnosticDiff",
  confirmApplyDiagnosticFix: "studio:confirmApplyDiagnosticFix",
  cancelDiagnosticDiff: "studio:cancelDiagnosticDiff",
  loadPastedHtml: "studio:loadPastedHtml",
  closeSession: "studio:closeSession",
  previewSeek: "studio:previewSeek",
  previewSetBounds: "studio:previewSetBounds",
  previewSetViewport: "studio:previewSetViewport",
  previewSetOverlayVisibility: "studio:previewSetOverlayVisibility",
  previewGetTimelineInfo: "studio:previewGetTimelineInfo",
  chooseExportPath: "studio:chooseExportPath",
  startSessionRender: "studio:startSessionRender",
  cancelSessionRender: "studio:cancelSessionRender",
  getRenderQueueSnapshot: "studio:getRenderQueueSnapshot",
  enqueueRenderJob: "studio:enqueueRenderJob",
  cancelQueueItem: "studio:cancelQueueItem",
  clearFinishedQueueItems: "studio:clearFinishedQueueItems",
  getRenderJobLog: "studio:getRenderJobLog",
  exportRenderJobLog: "studio:exportRenderJobLog",
  getRuntimeTelemetry: "studio:getRuntimeTelemetry",
  openOutputLocation: "studio:openOutputLocation",
  saveProject: "studio:saveProject",
  openProjectDialog: "studio:openProjectDialog",
  confirmReplaceSession: "studio:confirmReplaceSession",
  syncProjectUiState: "studio:syncProjectUiState",
  importBatchHtmlDialog: "studio:importBatchHtmlDialog",
  addToProjectDialog: "studio:addToProjectDialog",
  confirmImportCandidates: "studio:confirmImportCandidates",
  switchActiveComposition: "studio:switchActiveComposition",
  removeComposition: "studio:removeComposition",
  updateCompositionExportSettings: "studio:updateCompositionExportSettings",
  enqueueBatchRender: "studio:enqueueBatchRender",
  cancelBatchRender: "studio:cancelBatchRender",
  getBatchRenderState: "studio:getBatchRenderState",
  getWorkspaceSnapshot: "studio:getWorkspaceSnapshot",
  getDependencyStatus: "studio:deps:getStatus",
  previewDependencyResolution: "studio:deps:previewResolve",
  applyDependencyResolution: "studio:deps:applyResolve",
  attachUserPackageDialog: "studio:deps:attachUserPackageDialog",
  previewUserPackageAttachment: "studio:deps:previewAttachUserPackage",
  applyUserPackageAttachment: "studio:deps:applyAttachUserPackage",
  runParityVerification: "studio:deps:runParityVerification",
  markParityVerified: "studio:deps:markParityVerified",
  cancelDependencyDiff: "studio:deps:cancelDiff",
  getExternalConsentState: "studio:external:getState",
  approveAndSnapshotExternalAssets: "studio:external:approveAndSnapshot",
  approveAndSnapshotAllExternalAssets: "studio:external:approveAndSnapshotAll",
  revokeExternalAllowlist: "studio:external:revokeAllowlist",
  copyAiStudioPrompt: "studio:copyAiStudioPrompt",
  getOnboardingState: "studio:onboarding:getState",
  markOnboardingCompleted: "studio:onboarding:markCompleted",
  getLicenseStatus: "studio:licensing:getStatus",
  activateLicense: "studio:licensing:activate",
  copyMachineCode: "studio:licensing:copyMachineCode",
  copyAdminWhatsapp: "studio:licensing:copyAdminWhatsapp",
  openAdminWhatsapp: "studio:licensing:openAdminWhatsapp",
  listShowcaseItems: "studio:showcase:list",
  openShowcaseItem: "studio:showcase:open",
  windowMinimize: "studio:window:minimize",
  windowToggleMaximize: "studio:window:toggleMaximize",
  windowClose: "studio:window:close",
  getWindowState: "studio:window:getState",
  eventSecurityViolation: "studio:eventSecurityViolation",
  eventRenderProgress: "studio:eventRenderProgress",
  eventRenderComplete: "studio:eventRenderComplete",
  eventQueueUpdated: "studio:eventQueueUpdated",
  eventRuntimeTelemetry: "studio:eventRuntimeTelemetry",
  eventRenderLogUpdated: "studio:eventRenderLogUpdated",
  eventWorkspaceUpdated: "studio:eventWorkspaceUpdated",
  eventBatchImportProgress: "studio:eventBatchImportProgress",
  eventBatchRenderUpdated: "studio:eventBatchRenderUpdated",
  eventParityProgress: "studio:eventParityProgress",
  eventExternalSnapshotBatchProgress: "studio:external:batchProgress",
  eventLicenseStatusChanged: "studio:eventLicenseStatusChanged",
  eventWindowStateChanged: "studio:window:stateChanged",
};

function subscribe(channel: string, listener: (payload: unknown) => void): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, payload: unknown) => listener(payload);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld("mfStudio", {
  getRuntimeInfo: () => ipcRenderer.invoke(CHANNELS.getRuntimeInfo),
  openCompositionDialog: () => ipcRenderer.invoke(CHANNELS.openCompositionDialog),
  openFolderDialog: () => ipcRenderer.invoke(CHANNELS.openFolderDialog),
  openZipDialog: () => ipcRenderer.invoke(CHANNELS.openZipDialog),
  confirmImportEntry: (pendingImportId: string, entryFile: string) =>
    ipcRenderer.invoke(CHANNELS.confirmImportEntry, { pendingImportId, entryFile }),
  cancelPendingImport: (pendingImportId: string) =>
    ipcRenderer.invoke(CHANNELS.cancelPendingImport, { pendingImportId }),
  refreshAssetTree: (sessionId: string) =>
    ipcRenderer.invoke(CHANNELS.refreshAssetTree, { sessionId }),
  runStaticAnalysis: (sessionId: string) =>
    ipcRenderer.invoke(CHANNELS.runStaticAnalysis, { sessionId }),
  inspectDiagnosticElement: (sessionId: string, selector: string) =>
    ipcRenderer.invoke(CHANNELS.inspectElement, { sessionId, selector }),
  clearInspectOverlay: (sessionId: string) =>
    ipcRenderer.invoke(CHANNELS.clearInspectOverlay, { sessionId }),
  previewDiagnosticDiff: (sessionId: string, diagnosticId: string) =>
    ipcRenderer.invoke(CHANNELS.previewDiagnosticDiff, { sessionId, diagnosticId }),
  confirmApplyDiagnosticFix: (sessionId: string, proposalId: string) =>
    ipcRenderer.invoke(CHANNELS.confirmApplyDiagnosticFix, { sessionId, proposalId }),
  cancelDiagnosticDiff: (sessionId: string) =>
    ipcRenderer.invoke(CHANNELS.cancelDiagnosticDiff, { sessionId }),
  loadPastedHtml: (html: string, title?: string) =>
    ipcRenderer.invoke(CHANNELS.loadPastedHtml, { html, title }),
  closeSession: (sessionId: string) =>
    ipcRenderer.invoke(CHANNELS.closeSession, { sessionId }),
  setPreviewBounds: (bounds: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.invoke(CHANNELS.previewSetBounds, bounds),
  setPreviewViewport: (payload: {
    sessionId: string | null;
    mode: "fit" | "50" | "100" | "200";
    panelRect: { x: number; y: number; width: number; height: number };
  }) => ipcRenderer.invoke(CHANNELS.previewSetViewport, payload),
  setPreviewOverlayVisibility: (payload: { suspended: boolean; captureOnly?: boolean }) =>
    ipcRenderer.invoke(CHANNELS.previewSetOverlayVisibility, payload),
  seekPreview: (sessionId: string, timeSec: number) =>
    ipcRenderer.invoke(CHANNELS.previewSeek, { sessionId, timeSec }),
  getTimelineInfo: (sessionId: string) =>
    ipcRenderer.invoke(CHANNELS.previewGetTimelineInfo, { sessionId }),
  chooseExportPath: (payload: { sessionId: string; format?: "mp4" | "mov" }) =>
    ipcRenderer.invoke(CHANNELS.chooseExportPath, payload),
  startSessionRender: (payload: {
    sessionId: string;
    format: "mp4" | "mov";
    quality: "draft" | "standard" | "high";
    fps?: { num: number; den: number };
    crf?: number;
    exportTicketId?: string;
    workers?: number;
  }) => ipcRenderer.invoke(CHANNELS.startSessionRender, payload),
  cancelSessionRender: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.cancelSessionRender, { jobId }),
  getRenderQueueSnapshot: () =>
    ipcRenderer.invoke(CHANNELS.getRenderQueueSnapshot),
  enqueueRenderJob: (payload: {
    sessionId: string;
    format: "mp4" | "mov";
    quality: "draft" | "standard" | "high";
    fps?: { num: number; den: number };
    crf?: number;
    exportTicketId?: string;
    workers?: number;
  }) => ipcRenderer.invoke(CHANNELS.enqueueRenderJob, payload),
  cancelQueueItem: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.cancelQueueItem, { jobId }),
  clearFinishedQueueItems: () =>
    ipcRenderer.invoke(CHANNELS.clearFinishedQueueItems),
  getRenderJobLog: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.getRenderJobLog, { jobId }),
  exportRenderJobLog: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.exportRenderJobLog, { jobId }),
  getRuntimeTelemetry: () =>
    ipcRenderer.invoke(CHANNELS.getRuntimeTelemetry),
  openOutputLocation: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.openOutputLocation, { jobId }),
  saveProject: (payload: {
    sessionId: string;
    saveAs?: boolean;
    projectTitle?: string;
    exportSettings: {
      format: "mp4" | "mov";
      quality: "draft" | "standard" | "high";
      fpsMode: "source" | "explicit" | "unset";
      fps: { num: number; den: number } | null;
      crf: number | null;
    };
  }) => ipcRenderer.invoke(CHANNELS.saveProject, payload),
  openProjectDialog: () =>
    ipcRenderer.invoke(CHANNELS.openProjectDialog),
  confirmReplaceSession: (payload: {
    actionLabel: string;
    isDirty: boolean;
    activeOrQueuedCount: number;
  }) => ipcRenderer.invoke(CHANNELS.confirmReplaceSession, payload),
  syncProjectUiState: (payload: {
    isDirty: boolean;
    exportSettings: {
      format: "mp4" | "mov";
      quality: "draft" | "standard" | "high";
      fpsMode: "source" | "explicit" | "unset";
      fps: { num: number; den: number } | null;
      crf: number | null;
    } | null;
  }) => ipcRenderer.invoke(CHANNELS.syncProjectUiState, payload),
  importBatchHtmlDialog: () =>
    ipcRenderer.invoke(CHANNELS.importBatchHtmlDialog),
  addToProjectDialog: (kind: "html" | "folder" | "zip") =>
    ipcRenderer.invoke(CHANNELS.addToProjectDialog, { kind }),
  confirmImportCandidates: (pendingImportId: string, entryFiles: string[]) =>
    ipcRenderer.invoke(CHANNELS.confirmImportCandidates, { pendingImportId, entryFiles }),
  switchActiveComposition: (compositionId: string) =>
    ipcRenderer.invoke(CHANNELS.switchActiveComposition, { compositionId }),
  removeComposition: (compositionId: string, force?: boolean) =>
    ipcRenderer.invoke(CHANNELS.removeComposition, { compositionId, force }),
  updateCompositionExportSettings: (
    compositionId: string,
    exportSettings: {
      format: "mp4" | "mov";
      quality: "draft" | "standard" | "high";
      fpsMode: "source" | "explicit" | "unset";
      fps: { num: number; den: number } | null;
      crf: number | null;
    }
  ) => ipcRenderer.invoke(CHANNELS.updateCompositionExportSettings, { compositionId, exportSettings }),
  enqueueBatchRender: (mode: "selected" | "all_valid", compositionIds?: string[]) =>
    ipcRenderer.invoke(CHANNELS.enqueueBatchRender, { mode, compositionIds }),
  cancelBatchRender: (batchId?: string) =>
    ipcRenderer.invoke(CHANNELS.cancelBatchRender, { batchId }),
  getBatchRenderState: () =>
    ipcRenderer.invoke(CHANNELS.getBatchRenderState),
  getWorkspaceSnapshot: () =>
    ipcRenderer.invoke(CHANNELS.getWorkspaceSnapshot),
  getDependencyStatus: (compositionId?: string) =>
    ipcRenderer.invoke(CHANNELS.getDependencyStatus, { compositionId }),
  previewDependencyResolution: (compositionId: string, findingId: string, userApproved = false) =>
    ipcRenderer.invoke(CHANNELS.previewDependencyResolution, { compositionId, findingId, userApproved }),
  applyDependencyResolution: (proposalId: string) =>
    ipcRenderer.invoke(CHANNELS.applyDependencyResolution, { proposalId }),
  attachUserPackageDialog: (compositionId: string, targetPackageName?: string) =>
    ipcRenderer.invoke(CHANNELS.attachUserPackageDialog, { compositionId, targetPackageName }),
  applyUserPackageAttachment: (proposalId: string) =>
    ipcRenderer.invoke(CHANNELS.applyUserPackageAttachment, { proposalId }),
  runWebGlParityVerification: (compositionId: string) =>
    ipcRenderer.invoke(CHANNELS.runParityVerification, { compositionId }),
  markParityVerified: (compositionId: string, verified = true) =>
    ipcRenderer.invoke(CHANNELS.markParityVerified, { compositionId, verified }),
  cancelDependencyDiff: (proposalId?: string) =>
    ipcRenderer.invoke(CHANNELS.cancelDependencyDiff, { proposalId }),
  getExternalConsentState: (compositionId?: string) =>
    ipcRenderer.invoke(CHANNELS.getExternalConsentState, { compositionId }),
  approveAndSnapshotExternalAssets: (payload: {
    compositionId: string;
    approvedHosts: Array<{
      hostname: string;
      scheme: "https:";
      port: 443;
      allowedResourceTypes: Array<"stylesheet" | "font" | "image" | "media">;
      pathPrefixes?: string[];
      userApprovedAtIso: string;
    }>;
    strictCors?: boolean;
    persistConsent?: boolean;
  }) => ipcRenderer.invoke(CHANNELS.approveAndSnapshotExternalAssets, payload),
  approveAndSnapshotAllExternalAssets: (payload: {
    approvedHosts: Array<{
      hostname: string;
      scheme: "https:";
      port: 443;
      allowedResourceTypes: Array<"stylesheet" | "font" | "image" | "media">;
      pathPrefixes?: string[];
      userApprovedAtIso: string;
    }>;
    strictCors?: boolean;
    persistConsent?: boolean;
  }) => ipcRenderer.invoke(CHANNELS.approveAndSnapshotAllExternalAssets, payload),
  revokeExternalAllowlist: () =>
    ipcRenderer.invoke(CHANNELS.revokeExternalAllowlist),
  copyAiStudioPrompt: () =>
    ipcRenderer.invoke(CHANNELS.copyAiStudioPrompt),
  getOnboardingState: () =>
    ipcRenderer.invoke(CHANNELS.getOnboardingState),
  markOnboardingCompleted: () =>
    ipcRenderer.invoke(CHANNELS.markOnboardingCompleted),
  getLicenseStatus: () =>
    ipcRenderer.invoke(CHANNELS.getLicenseStatus),
  activateLicense: (licenseCode: string) =>
    ipcRenderer.invoke(CHANNELS.activateLicense, { licenseCode }),
  copyMachineCode: () =>
    ipcRenderer.invoke(CHANNELS.copyMachineCode),
  copyAdminWhatsapp: () =>
    ipcRenderer.invoke(CHANNELS.copyAdminWhatsapp),
  openAdminWhatsapp: () =>
    ipcRenderer.invoke(CHANNELS.openAdminWhatsapp),
  listShowcaseItems: () =>
    ipcRenderer.invoke(CHANNELS.listShowcaseItems),
  openShowcaseItem: (fileName?: string) =>
    ipcRenderer.invoke(CHANNELS.openShowcaseItem, { fileName }),
  windowMinimize: () =>
    ipcRenderer.invoke(CHANNELS.windowMinimize),
  windowToggleMaximize: () =>
    ipcRenderer.invoke(CHANNELS.windowToggleMaximize),
  windowClose: () =>
    ipcRenderer.invoke(CHANNELS.windowClose),
  getWindowState: () =>
    ipcRenderer.invoke(CHANNELS.getWindowState),
  onWorkspaceUpdated: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventWorkspaceUpdated, cb),
  onBatchImportProgress: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventBatchImportProgress, cb),
  onBatchRenderUpdated: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventBatchRenderUpdated, cb),
  onParityProgress: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventParityProgress, cb),
  onExternalSnapshotBatchProgress: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventExternalSnapshotBatchProgress, cb),
  onSecurityViolation: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventSecurityViolation, cb),
  onRenderProgress: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventRenderProgress, cb),
  onRenderComplete: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventRenderComplete, cb),
  onQueueUpdated: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventQueueUpdated, cb),
  onRuntimeTelemetry: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventRuntimeTelemetry, cb),
  onRenderLogUpdated: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventRenderLogUpdated, cb),
  onLicenseStatusChanged: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventLicenseStatusChanged, cb),
  onWindowStateChanged: (cb: (ev: unknown) => void) =>
    subscribe(CHANNELS.eventWindowStateChanged, cb),
});
