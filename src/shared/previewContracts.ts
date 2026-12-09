import type {
  CompositionDependencyStatus,
  DependencyConsentRequest,
} from "./dependencyContracts.js";
import type {
  ExternalConsentState,
  ProjectExternalAllowlistEntry,
} from "./egressContracts.js";
import type {
  BatchImportItemResult,
  HtmlCandidateEntry,
  ProjectExportSettings,
  ProjectSessionSummary,
  ProjectWorkspaceSnapshot,
} from "./projectContracts.js";
import type {
  BatchRenderStateSnapshot,
  FpsFraction,
  PINNED_RUNTIME,
  PreflightResult,
  QueueCapacityDecisionSnapshot,
  RenderFormat,
  RenderQuality,
  RenderQueueItemSnapshot,
} from "./renderContracts.js";

export const PREVIEW_SCHEME = "mf-asset" as const;

export const IPC_CHANNELS = {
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
  eventPreviewStatus: "studio:eventPreviewStatus",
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
} as const;

export interface WindowStateSnapshot {
  isMaximized: boolean;
  isFullScreen: boolean;
}

export type ParityVerificationStage =
  | "preparing"
  | "rendering_export"
  | "capturing_preview"
  | "comparing_frames"
  | "verified"
  | "failed";

export interface ParityVerificationProgressEvent {
  compositionId: string;
  stage: ParityVerificationStage;
  message: string;
  sampleLabel?: "first" | "middle" | "last";
  timestampMs: number;
}

export interface PreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ViewportScaleMode = "fit" | "50" | "100" | "200";

export interface PreviewViewportPayload {
  sessionId: string | null;
  mode: ViewportScaleMode;
  panelRect: PreviewBounds;
}

export interface PreviewViewportState {
  scaleFactor: number;
  bounds: PreviewBounds;
}

export interface PreviewOverlayVisibilityResult {
  suspended: boolean;
  snapshotDataUrl: string | null;
  bounds: PreviewBounds | null;
  panelRect: PreviewBounds;
}

export function computePreviewViewportGeometry(input: {
  panelRect: PreviewBounds;
  mode: ViewportScaleMode;
  compWidth: number | null;
  compHeight: number | null;
}): PreviewViewportState {
  const safePanelW = Math.max(100, Math.round(input.panelRect.width));
  const safePanelH = Math.max(100, Math.round(input.panelRect.height));
  const compW = Math.max(1, input.compWidth ?? safePanelW);
  const compH = Math.max(1, input.compHeight ?? safePanelH);

  let rawScale: number;
  if (input.mode === "50") rawScale = 0.5;
  else if (input.mode === "100") rawScale = 1.0;
  else if (input.mode === "200") rawScale = 2.0;
  else {
    rawScale = Math.min(safePanelW / compW, safePanelH / compH);
  }

  const clampedRaw = Math.max(0.02, Math.min(3.0, rawScale));
  const scaleFactor = Number(clampedRaw.toFixed(4));
  const desiredW = Math.max(1, Math.floor(compW * clampedRaw + 1e-6));
  const desiredH = Math.max(1, Math.floor(compH * clampedRaw + 1e-6));

  const boundedW = Math.max(1, Math.min(safePanelW, desiredW));
  const boundedH = Math.max(1, Math.min(safePanelH, desiredH));
  const x = Math.max(0, Math.round(input.panelRect.x)) + Math.floor((safePanelW - boundedW) / 2);
  const y = Math.max(0, Math.round(input.panelRect.y)) + Math.floor((safePanelH - boundedH) / 2);

  return {
    scaleFactor,
    bounds: { x, y, width: boundedW, height: boundedH },
  };
}

export type CompositionSourceMode = "original_file" | "working_copy";

export type AssetValidationState =
  | "entry"
  | "verified"
  | "missing"
  | "blocked"
  | "unsupported"
  | "unused"
  | "ignored";

export interface AssetTreeNode {
  name: string;
  relativePath: string;
  kind: "directory" | "file";
  extension?: string;
  mimeType?: string | null;
  sizeBytes?: number;
  validationStatus?: AssetValidationState;
  diagnosticMessage?: string;
  sha256?: string;
  children?: AssetTreeNode[];
}

export type DiagnosticCategory =
  | "PERSISTENT"
  | "TRANSIENT"
  | "TIMELINE_CONTROLLED"
  | "MEDIA"
  | "WARNING_AMBIGUOUS";

export type DiagnosticConfidence = "high" | "medium" | "low";

export type DiagnosticSeverity = "info" | "warning" | "error";

export interface DiagnosticSourceLocation {
  file: string;
  line: number;
  column?: number;
  snippet?: string;
}

export interface DiagnosticCodeDiffPreview {
  proposalId: string;
  title: string;
  targetFile: string;
  expectedBeforeSha256: string;
  beforeSnippet: string;
  afterSnippet: string;
  diffText: string;
}

export interface CompositionDiagnostic {
  id: string;
  ruleId: string;
  category: DiagnosticCategory;
  elementIdentifier: string;
  inspectSelector: string | null;
  sourceLocation: DiagnosticSourceLocation | null;
  reason: string;
  confidence: DiagnosticConfidence;
  severity: DiagnosticSeverity;
  evidence: string[];
  canAutoFix: boolean;
  noAutoFixReason: string | null;
  fixCandidateAvailable: boolean;
}

export interface CompositionAnalysisSummary {
  total: number;
  countsByCategory: Record<DiagnosticCategory, number>;
  blockerCount: number;
  warningCount: number;
  autoFixableCount: number;
}

export interface CompositionAnalysisReport {
  analyzedAtIso: string;
  entryFile: string;
  analyzedFiles: string[];
  timelineContract: {
    hasMainTimeline: boolean;
    timelineKeys: string[];
    pausedLikely: boolean | null;
    hasCallbacks: boolean;
    hasLateRegistration: boolean;
    hasIifeTimeline: boolean;
    hasCachedReference: boolean;
    hasDynamicExpressions: boolean;
  };
  summary: CompositionAnalysisSummary;
  diagnostics: CompositionDiagnostic[];
}

export interface InspectElementResult {
  found: boolean;
  selector: string;
  tagName?: string;
  rect?: { x: number; y: number; width: number; height: number };
  computedDisplay?: string;
  computedOpacity?: string;
}

export interface ApplyDiagnosticFixResult {
  ok: boolean;
  error?: string;
  modifiedFile?: string;
  session?: PreviewSessionInfo;
  preflight?: PreflightResult;
}

export interface ImportProjectPromptResult {
  canceled: boolean;
  needsEntrySelection?: boolean;
  pendingImportId?: string;
  candidates?: string[];
  candidateDetails?: HtmlCandidateEntry[];
  suggestedEntry?: string;
  isAddToProject?: boolean;
  ok?: boolean;
  session?: PreviewSessionInfo;
  preflight?: PreflightResult;
  assetTree?: AssetTreeNode[];
  analysis?: CompositionAnalysisReport;
  workspace?: ProjectWorkspaceSnapshot;
  project?: ProjectSessionSummary;
  batchReport?: BatchImportItemResult[];
  restoredExportSettings?: ProjectExportSettings;
  dependencyStatus?: CompositionDependencyStatus;
  needsDependencyResolution?: boolean;
  isShowcase?: boolean;
  showcaseFileName?: string;
  error?: string;
}

export interface ShowcaseItemDto {
  fileName: string;
  stem: string;
  title: string;
  isDefault: boolean;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fpsLabel: string | null;
}

export interface ShowcaseCatalogResult {
  defaultItem: ShowcaseItemDto | null;
  galleryItems: ShowcaseItemDto[];
}

export interface RuntimeInfoSnapshot {
  pinnedRuntime: typeof PINNED_RUNTIME;
  electronVersion: string | null;
  nodeVersion: string;
  supportedFormats: readonly RenderFormat[];
  crfSupportedFormats: readonly RenderFormat[];
  proresValidatedProfile: "4444";
  queueCapacityPolicy?: QueueCapacityDecisionSnapshot;
}

export interface PreviewSessionInfo {
  sessionId: string;
  projectId?: string;
  compositionId?: string;
  origin: string;
  entryUrl: string;
  entryFile: string;
  title: string;
  sourceMode: CompositionSourceMode;
  importKind?: "html" | "paste" | "folder" | "zip";
  sourceDigestSha256?: string | null;
  sourceFileCount?: number;
  workingCopyModified?: boolean;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fps: FpsFraction | null;
  totalFrames: number | null;
  localAssets: string[];
  assetTree: AssetTreeNode[];
  analysis?: CompositionAnalysisReport;
  markersSec: number[];
  preflight: PreflightResult;
}

export interface PreviewTimelineState {
  ready: boolean;
  hasTimeline: boolean;
  durationSec: number | null;
  currentTimeSec: number;
  seekSupported: boolean;
  markersSec: number[];
  warning?: string;
}

export interface SecurityViolationEvent {
  sessionId: string;
  source: "webRequest" | "protocol" | "navigation" | "popup" | "permission";
  url: string;
  resourceType?: string;
  reason: string;
  timestampMs: number;
}

export interface ChooseExportPathPayload {
  sessionId: string;
  format?: RenderFormat;
}

export interface ChooseExportPathResult {
  canceled: boolean;
  ok?: boolean;
  exportTicketId?: string;
  outputDir?: string;
  displayFileName?: string;
  errorCode?: string;
  error?: string;
}

export interface SessionRenderRequestPayload {
  sessionId: string;
  format: RenderFormat;
  quality: RenderQuality;
  fps?: FpsFraction;
  crf?: number;
  exportTicketId?: string;
  workers?: number;
}

export interface LoadPastedHtmlPayload {
  html: string;
  title?: string;
}

export interface PreviewSeekPayload {
  sessionId: string;
  timeSec: number;
}

export interface SessionIdPayload {
  sessionId: string;
}

export interface SaveProjectPayload {
  sessionId: string;
  saveAs?: boolean;
  projectTitle?: string;
  exportSettings: ProjectExportSettings;
}

export interface SaveProjectResult {
  ok: boolean;
  canceled?: boolean;
  error?: string;
  project?: ProjectSessionSummary;
  workspace?: ProjectWorkspaceSnapshot;
  savedFileCount?: number;
  totalContentBytes?: number;
  zipSizeBytes?: number;
  warnings?: string[];
}

export interface OpenProjectPromptResult {
  canceled: boolean;
  ok?: boolean;
  error?: string;
  errorCode?: string;
  session?: PreviewSessionInfo;
  preflight?: PreflightResult;
  assetTree?: AssetTreeNode[];
  analysis?: CompositionAnalysisReport;
  project?: ProjectSessionSummary;
  workspace?: ProjectWorkspaceSnapshot;
  restoredExportSettings?: ProjectExportSettings;
}

export interface BatchQueueEnqueueResult {
  enqueuedItems: RenderQueueItemSnapshot[];
  skipped: Array<{
    compositionId: string;
    title: string;
    reason: string;
  }>;
  batchId?: string;
  batchState?: BatchRenderStateSnapshot | null;
}

export interface SwitchCompositionResult {
  ok: boolean;
  error?: string;
  session?: PreviewSessionInfo | null;
  preflight?: PreflightResult;
  assetTree?: AssetTreeNode[];
  analysis?: CompositionAnalysisReport;
  dependencyStatus?: CompositionDependencyStatus;
  workspace?: ProjectWorkspaceSnapshot;
  restoredExportSettings?: ProjectExportSettings;
}

export interface RemoveCompositionResult {
  ok: boolean;
  canceled?: boolean;
  error?: string;
  session?: PreviewSessionInfo | null;
  preflight?: PreflightResult;
  assetTree?: AssetTreeNode[];
  analysis?: CompositionAnalysisReport;
  dependencyStatus?: CompositionDependencyStatus;
  workspace?: ProjectWorkspaceSnapshot;
  restoredExportSettings?: ProjectExportSettings;
}

export interface ConfirmReplaceSessionPayload {
  actionLabel: string;
  isDirty: boolean;
  activeOrQueuedCount: number;
}

export interface ConfirmReplaceSessionResult {
  action: "proceed" | "save_and_proceed" | "cancel";
}

export interface PreviewDependencyResolveResult {
  ok: boolean;
  consentRequired?: boolean;
  consentRequest?: DependencyConsentRequest;
  preview?: DiagnosticCodeDiffPreview;
  dependencyStatus?: CompositionDependencyStatus;
  error?: string;
}

export interface ApplyDependencyResolveResult {
  ok: boolean;
  promotedToWorkingCopy?: boolean;
  modifiedFile?: string;
  preflightOk?: boolean;
  session?: PreviewSessionInfo;
  preflight?: PreflightResult;
  workspace?: ProjectWorkspaceSnapshot;
  dependencyStatus?: CompositionDependencyStatus;
  error?: string;
}

export interface AttachUserPackagePromptResult {
  canceled: boolean;
  ok?: boolean;
  preview?: DiagnosticCodeDiffPreview;
  dependencyStatus?: CompositionDependencyStatus;
  error?: string;
}

export interface ExternalSnapshotBatchProgressEvent {
  completed: number;
  total: number;
  currentTitle: string;
  succeededCount: number;
  failedCount: number;
}

export interface OnboardingStateSnapshot {
  completed: boolean;
  completedAtIso: string | null;
  autoLaunchSuppressed: boolean;
}

export interface LicenseStatusSnapshot {
  licensed: boolean;
  machineCode: string;
  activatedAtIso: string | null;
  adminWhatsapp: string;
  licenseKind?: "lifetime" | "timed_days" | null;
  validDays?: number | null;
  expiresAtIso?: string | null;
  remainingMs?: number | null;
  expired?: boolean;
  expiredReason?: "expired" | "clock_rollback" | null;
  devBypassedForTest?: boolean;
}

export interface ActivateLicenseResult {
  ok: boolean;
  reasonCode?: string;
  error?: string;
  status: LicenseStatusSnapshot;
}

export interface ApproveAndSnapshotExternalResult {
  ok: boolean;
  errorCode?: string;
  error?: string;
  promotedToWorkingCopy?: boolean;
  preflightOk?: boolean;
  session?: PreviewSessionInfo;
  preflight?: PreflightResult;
  workspace?: ProjectWorkspaceSnapshot;
  dependencyStatus?: CompositionDependencyStatus;
  externalConsentState?: ExternalConsentState;
  requiredCandidate?: {
    hostname: string;
    resourceTypes: Array<"stylesheet" | "font" | "image" | "media">;
    url: string;
  };
  rewrittenFiles?: string[];
  missingAcaoUrls?: string[];
  snapshotCount?: number;
}

export interface ApproveAndSnapshotAllExternalResult {
  ok: boolean;
  totalCount: number;
  succeededCount: number;
  failedCount: number;
  errorCode?: string;
  error?: string;
  requiredCandidate?: {
    hostname: string;
    resourceTypes: Array<"stylesheet" | "font" | "image" | "media">;
    url: string;
  };
  results: Array<{
    compositionId: string;
    title: string;
    ok: boolean;
    preflightOk: boolean;
    snapshotCount?: number;
    errorCode?: string;
    error?: string;
  }>;
  session?: PreviewSessionInfo | null;
  preflight?: PreflightResult;
  assetTree?: AssetTreeNode[];
  analysis?: CompositionAnalysisReport;
  workspace?: ProjectWorkspaceSnapshot;
  dependencyStatus?: CompositionDependencyStatus;
  externalConsentState?: ExternalConsentState;
}

export interface ExternalSnapshotTestOverrideOpts {
  allowLocalHttpForTest?: boolean;
  dnsLookupAll?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  caForTest?: string | Buffer | Array<string | Buffer>;
}

export type { ExternalConsentState, ProjectExternalAllowlistEntry };
