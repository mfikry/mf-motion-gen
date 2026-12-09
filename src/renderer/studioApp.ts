import {
  clampFrameIndex,
  computeTotalFrames,
  formatFpsLabel,
  formatTimecode,
  frameToTimeSec,
  parseFpsValue,
  snapFrameToMarkers,
} from "../shared/frameMath.js";
import {
  formatTelemetryMetric,
  type BatchRenderStateSnapshot,
  type ExportRenderLogResult,
  type FpsFraction,
  type RenderJobLogSummary,
  type RenderJobResult,
  type RenderLogEntry,
  type RenderProgressEvent,
  type RenderQueueItemSnapshot,
  type RenderQueueItemStatus,
  type RenderQueueSnapshot,
  type RuntimeTelemetrySnapshot,
} from "../shared/renderContracts.js";
import type {
  CompositionDependencyStatus,
  DependencyConsentRequest,
} from "../shared/dependencyContracts.js";
import { UI_STRINGS } from "../shared/uiStrings.js";
import type {
  ApplyDependencyResolveResult,
  ApplyDiagnosticFixResult,
  ApproveAndSnapshotAllExternalResult,
  ApproveAndSnapshotExternalResult,
  AssetTreeNode,
  AttachUserPackagePromptResult,
  BatchQueueEnqueueResult,
  ChooseExportPathResult,
  CompositionAnalysisReport,
  CompositionDiagnostic,
  ConfirmReplaceSessionResult,
  DiagnosticCategory,
  DiagnosticCodeDiffPreview,
  ExternalConsentState,
  ExternalSnapshotBatchProgressEvent,
  ImportProjectPromptResult,
  InspectElementResult,
  LicenseStatusSnapshot,
  OnboardingStateSnapshot,
  OpenProjectPromptResult,
  ParityVerificationProgressEvent,
  PreviewBounds,
  PreviewDependencyResolveResult,
  ProjectExternalAllowlistEntry,
  PreviewOverlayVisibilityResult,
  PreviewSessionInfo,
  PreviewViewportState,
  RemoveCompositionResult,
  RuntimeInfoSnapshot,
  SaveProjectResult,
  ShowcaseCatalogResult,
  ShowcaseItemDto,
  SwitchCompositionResult,
  ViewportScaleMode,
  WindowStateSnapshot,
} from "../shared/previewContracts.js";
import {
  MAX_COMPOSITIONS_PER_PROJECT,
  type BatchImportItemResult,
  type BatchImportProgressEvent,
  type HtmlCandidateEntry,
  type ProjectExportSettings,
  type ProjectSessionSummary,
  type ProjectWorkspaceSnapshot,
} from "../shared/projectContracts.js";

interface StudioBridge {
  getRuntimeInfo(): Promise<RuntimeInfoSnapshot>;
  openCompositionDialog(): Promise<ImportProjectPromptResult>;
  importBatchHtmlDialog(): Promise<ImportProjectPromptResult>;
  addToProjectDialog(kind: "html" | "folder" | "zip"): Promise<ImportProjectPromptResult>;
  openFolderDialog(): Promise<ImportProjectPromptResult>;
  openZipDialog(): Promise<ImportProjectPromptResult>;
  confirmImportEntry(pendingImportId: string, entryFile: string): Promise<ImportProjectPromptResult>;
  confirmImportCandidates(pendingImportId: string, entryFiles: string[]): Promise<ImportProjectPromptResult>;
  cancelPendingImport(pendingImportId: string): Promise<{ ok: boolean }>;
  switchActiveComposition(compositionId: string): Promise<SwitchCompositionResult>;
  removeComposition(compositionId: string, force?: boolean): Promise<RemoveCompositionResult>;
  updateCompositionExportSettings(compositionId: string, exportSettings: ProjectExportSettings): Promise<ProjectWorkspaceSnapshot>;
  enqueueBatchRender(mode: "selected" | "all_valid", compositionIds?: string[]): Promise<BatchQueueEnqueueResult>;
  cancelBatchRender(batchId?: string): Promise<{
    cancelled: boolean;
    unsubmittedCancelled: number;
    queuedCancelled: number;
    activeCancelled: boolean;
    batchState: BatchRenderStateSnapshot | null;
  }>;
  getBatchRenderState(): Promise<BatchRenderStateSnapshot | null>;
  getWorkspaceSnapshot(): Promise<ProjectWorkspaceSnapshot | null>;
  getDependencyStatus(compositionId?: string): Promise<CompositionDependencyStatus | null>;
  previewDependencyResolution(compositionId: string, findingId: string, userApproved?: boolean): Promise<PreviewDependencyResolveResult>;
  applyDependencyResolution(proposalId: string): Promise<ApplyDependencyResolveResult>;
  attachUserPackageDialog(compositionId: string, targetPackageName?: string): Promise<AttachUserPackagePromptResult>;
  applyUserPackageAttachment(proposalId: string): Promise<ApplyDependencyResolveResult>;
  runWebGlParityVerification(compositionId: string): Promise<{ ok: boolean; dependencyStatus: CompositionDependencyStatus | null; error?: string }>;
  markParityVerified(compositionId: string, verified?: boolean): Promise<{ ok: boolean; dependencyStatus: CompositionDependencyStatus | null }>;
  cancelDependencyDiff(proposalId?: string): Promise<{ ok: boolean }>;
  getExternalConsentState(compositionId?: string): Promise<ExternalConsentState | null>;
  approveAndSnapshotExternalAssets(payload: {
    compositionId: string;
    approvedHosts: ProjectExternalAllowlistEntry[];
    strictCors?: boolean;
    persistConsent?: boolean;
  }): Promise<ApproveAndSnapshotExternalResult>;
  approveAndSnapshotAllExternalAssets(payload: {
    approvedHosts: ProjectExternalAllowlistEntry[];
    strictCors?: boolean;
    persistConsent?: boolean;
  }): Promise<ApproveAndSnapshotAllExternalResult>;
  revokeExternalAllowlist(): Promise<{ ok: boolean; workspace: ProjectWorkspaceSnapshot | null }>;
  copyAiStudioPrompt(): Promise<{ ok: boolean; charCount: number }>;
  getOnboardingState(): Promise<OnboardingStateSnapshot>;
  markOnboardingCompleted(): Promise<OnboardingStateSnapshot>;
  getLicenseStatus(): Promise<LicenseStatusSnapshot>;
  activateLicense(licenseCode: string): Promise<import("../shared/previewContracts.js").ActivateLicenseResult>;
  copyMachineCode(): Promise<{ ok: boolean; machineCode: string }>;
  copyAdminWhatsapp(): Promise<{ ok: boolean; whatsapp: string }>;
  openAdminWhatsapp(): Promise<{ ok: boolean }>;
  refreshAssetTree(sessionId: string): Promise<{ preflight: any; assetTree: AssetTreeNode[]; localAssets: string[]; analysis: CompositionAnalysisReport }>;
  runStaticAnalysis(sessionId: string): Promise<CompositionAnalysisReport>;
  inspectDiagnosticElement(sessionId: string, selector: string): Promise<InspectElementResult>;
  clearInspectOverlay(sessionId: string): Promise<{ ok: boolean }>;
  previewDiagnosticDiff(sessionId: string, diagnosticId: string): Promise<DiagnosticCodeDiffPreview>;
  confirmApplyDiagnosticFix(sessionId: string, proposalId: string): Promise<ApplyDiagnosticFixResult>;
  cancelDiagnosticDiff(sessionId: string): Promise<{ ok: boolean }>;
  loadPastedHtml(html: string, title?: string): Promise<{
    ok: boolean;
    session?: PreviewSessionInfo;
    preflight?: any;
    analysis?: CompositionAnalysisReport;
    workspace?: ProjectWorkspaceSnapshot;
    dependencyStatus?: CompositionDependencyStatus;
    needsDependencyResolution?: boolean;
  }>;
  closeSession(sessionId: string): Promise<{ ok: boolean }>;
  setPreviewViewport(payload: {
    sessionId: string | null;
    mode: ViewportScaleMode;
    panelRect: { x: number; y: number; width: number; height: number };
  }): Promise<PreviewViewportState>;
  setPreviewOverlayVisibility(payload: { suspended: boolean; captureOnly?: boolean }): Promise<PreviewOverlayVisibilityResult>;
  seekPreview(sessionId: string, timeSec: number): Promise<{
    durationSec: number | null;
    currentTimeSec: number;
    seekSupported: boolean;
    markersSec: number[];
    warning?: string;
  }>;
  getTimelineInfo(sessionId: string): Promise<{
    durationSec: number | null;
    currentTimeSec: number;
    seekSupported: boolean;
    markersSec: number[];
  }>;
  chooseExportPath(payload: { sessionId: string; format?: "mp4" | "mov" }): Promise<ChooseExportPathResult>;
  startSessionRender(payload: {
    sessionId: string;
    format: "mp4" | "mov";
    quality: "draft" | "standard" | "high";
    fps?: FpsFraction;
    crf?: number;
    exportTicketId?: string;
  }): Promise<RenderJobResult>;
  cancelSessionRender(jobId: string): Promise<{ cancelled: boolean }>;
  getRenderQueueSnapshot(): Promise<RenderQueueSnapshot>;
  enqueueRenderJob(payload: {
    sessionId: string;
    format: "mp4" | "mov";
    quality: "draft" | "standard" | "high";
    fps?: FpsFraction;
    crf?: number;
    exportTicketId?: string;
    workers?: number;
  }): Promise<RenderQueueItemSnapshot>;
  cancelQueueItem(jobId: string): Promise<{ cancelled: boolean; wasActive: boolean }>;
  clearFinishedQueueItems(): Promise<{ cleared: number }>;
  getRenderJobLog(jobId: string): Promise<RenderJobLogSummary>;
  exportRenderJobLog(jobId: string): Promise<ExportRenderLogResult>;
  getRuntimeTelemetry(): Promise<RuntimeTelemetrySnapshot>;
  openOutputLocation(jobId: string): Promise<{ opened: boolean; reason?: string }>;
  saveProject(payload: {
    sessionId: string;
    saveAs?: boolean;
    projectTitle?: string;
    exportSettings: ProjectExportSettings;
  }): Promise<SaveProjectResult>;
  openProjectDialog(): Promise<OpenProjectPromptResult>;
  confirmReplaceSession(payload: {
    actionLabel: string;
    isDirty: boolean;
    activeOrQueuedCount: number;
  }): Promise<ConfirmReplaceSessionResult>;
  syncProjectUiState(payload: {
    isDirty: boolean;
    exportSettings: ProjectExportSettings | null;
  }): Promise<{ ok: boolean }>;
  onWorkspaceUpdated(cb: (snapshot: ProjectWorkspaceSnapshot | null) => void): () => void;
  onBatchImportProgress(cb: (ev: BatchImportProgressEvent) => void): () => void;
  onBatchRenderUpdated(cb: (ev: BatchRenderStateSnapshot) => void): () => void;
  onParityProgress(cb: (ev: ParityVerificationProgressEvent) => void): () => void;
  onExternalSnapshotBatchProgress(cb: (ev: ExternalSnapshotBatchProgressEvent) => void): () => void;
  onSecurityViolation(cb: (ev: any) => void): () => void;
  onRenderProgress(cb: (ev: RenderProgressEvent) => void): () => void;
  onRenderComplete(cb: (ev: RenderJobResult) => void): () => void;
  onQueueUpdated(cb: (snapshot: RenderQueueSnapshot) => void): () => void;
  onRuntimeTelemetry(cb: (snapshot: RuntimeTelemetrySnapshot) => void): () => void;
  onRenderLogUpdated(cb: (payload: { jobId: string; entry: RenderLogEntry }) => void): () => void;
  onLicenseStatusChanged(cb: (status: LicenseStatusSnapshot) => void): () => void;
  listShowcaseItems(): Promise<ShowcaseCatalogResult>;
  openShowcaseItem(fileName?: string): Promise<ImportProjectPromptResult>;
  windowMinimize(): Promise<{ ok: boolean }>;
  windowToggleMaximize(): Promise<WindowStateSnapshot>;
  windowClose(): Promise<{ ok: boolean }>;
  getWindowState(): Promise<WindowStateSnapshot>;
  onWindowStateChanged(cb: (winState: WindowStateSnapshot) => void): () => void;
}

declare global {
  interface Window {
    mfStudio: StudioBridge;
  }
}

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

// Custom Titlebar
const titleBar = el("titleBar");
const btnWinMinimize = el<HTMLButtonElement>("btnWinMinimize");
const btnWinMaximize = el<HTMLButtonElement>("btnWinMaximize");
const iconWinMaximize = document.getElementById("iconWinMaximize") as Element;
const btnWinClose = el<HTMLButtonElement>("btnWinClose");

// TopBar
const chipProjectStatus = el("chipProjectStatus");
const chipCompositionState = el("chipCompositionState");
const chipSourceMode = el("chipSourceMode");
const btnOpenProject = el<HTMLButtonElement>("btnOpenProject");
const btnSaveProject = el<HTMLButtonElement>("btnSaveProject");
const btnSaveProjectAs = el<HTMLButtonElement>("btnSaveProjectAs");
const btnOpenHtml = el<HTMLButtonElement>("btnOpenHtml");
const btnImportFolder = el<HTMLButtonElement>("btnImportFolder");
const btnImportZip = el<HTMLButtonElement>("btnImportZip");
const btnAddToProject = el<HTMLButtonElement>("btnAddToProject");
const addProjectMenu = el("addProjectMenu");
const btnAddHtml = el<HTMLButtonElement>("btnAddHtml");
const btnAddFolder = el<HTMLButtonElement>("btnAddFolder");
const btnAddZip = el<HTMLButtonElement>("btnAddZip");
const btnTogglePaste = el<HTMLButtonElement>("btnTogglePaste");
const btnCopyPrompt = el<HTMLButtonElement>("btnCopyPrompt");
const btnShowcaseMenu = el<HTMLButtonElement>("btnShowcaseMenu");
const showcaseMenuPop = el("showcaseMenuPop");
const listShowcaseItemsEl = el("listShowcaseItems");
const btnOpenDefaultShowcase = el<HTMLButtonElement>("btnOpenDefaultShowcase");
const btnTutorial = el<HTMLButtonElement>("btnTutorial");
const btnCloseSession = el<HTMLButtonElement>("btnCloseSession");

// Responsive Layout, Tabs, Splitters, Hero & Toasts
const btnToggleLeftPanel = el<HTMLButtonElement>("btnToggleLeftPanel");
const btnToggleRightPanel = el<HTMLButtonElement>("btnToggleRightPanel");
const leftSplitter = el("leftSplitter");
const rightSplitter = el("rightSplitter");
const btnTabLeftProject = el<HTMLButtonElement>("btnTabLeftProject");
const btnTabLeftDeps = el<HTMLButtonElement>("btnTabLeftDeps");
const btnTabLeftAnalyzer = el<HTMLButtonElement>("btnTabLeftAnalyzer");
const badgeLeftProject = el("badgeLeftProject");
const badgeLeftDeps = el("badgeLeftDeps");
const badgeLeftAnalyzer = el("badgeLeftAnalyzer");
const paneLeftProject = el("paneLeftProject");
const paneLeftDeps = el("paneLeftDeps");
const paneLeftAnalyzer = el("paneLeftAnalyzer");
const btnTabRightExport = el<HTMLButtonElement>("btnTabRightExport");
const btnTabRightQueue = el<HTMLButtonElement>("btnTabRightQueue");
const btnTabRightLogs = el<HTMLButtonElement>("btnTabRightLogs");
const badgeRightExport = el("badgeRightExport");
const badgeRightQueue = el("badgeRightQueue");
const badgeRightLogs = el("badgeRightLogs");
const paneRightExport = el("paneRightExport");
const paneRightQueue = el("paneRightQueue");
const paneRightLogs = el("paneRightLogs");
const btnHeroPaste = el<HTMLButtonElement>("btnHeroPaste");
const btnHeroOpenHtml = el<HTMLButtonElement>("btnHeroOpenHtml");
const btnHeroCopyPrompt = el<HTMLButtonElement>("btnHeroCopyPrompt");
const toastContainer = el("toastContainer");

// Guided Tour / Coach Marks Overlay
const tutorialOverlay = el("tutorialOverlay");
const tutorialSpotlight = el("tutorialSpotlight");
const tutorialCard = el("tutorialCard");
const lblTutorialStepBadge = el("lblTutorialStepBadge");
const lblTutorialTitle = el("lblTutorialTitle");
const lblTutorialBody = el("lblTutorialBody");
const tutorialDots = el("tutorialDots");
const btnTutorialSkip = el<HTMLButtonElement>("btnTutorialSkip");
const btnTutorialPrev = el<HTMLButtonElement>("btnTutorialPrev");
const btnTutorialNext = el<HTMLButtonElement>("btnTutorialNext");

// License Lock Gate Elements
const licenseLockOverlay = el("licenseLockOverlay");
const lblLicenseLockBadge = el("lblLicenseLockBadge");
const lblLicenseExpiredBanner = el("lblLicenseExpiredBanner");
const lblLicenseStatusBadge = el("lblLicenseStatusBadge");
const btnCopyMachineCode = el("btnCopyMachineCode");
const lblLicenseMachineCode = el("lblLicenseMachineCode");
const lblMachineCopyFeedback = el("lblMachineCopyFeedback");
const btnCopyAdminWa = el<HTMLButtonElement>("btnCopyAdminWa");
const btnOpenAdminWa = el<HTMLButtonElement>("btnOpenAdminWa");
const txtLicenseCodeInput = el<HTMLTextAreaElement>("txtLicenseCodeInput");
const lblLicenseError = el("lblLicenseError");
const btnActivateLicense = el<HTMLButtonElement>("btnActivateLicense");

// LeftPanel
const pasteDrawer = el("pasteDrawer");
const txtPasteHtml = el<HTMLTextAreaElement>("txtPasteHtml");
const btnLoadPaste = el<HTMLButtonElement>("btnLoadPaste");
const entryPickerDrawer = el("entryPickerDrawer");
const lblEntryPickerTitle = el("lblEntryPickerTitle");
const lblEntryPickerHint = el("lblEntryPickerHint");
const btnSelectStandaloneEntries = el<HTMLButtonElement>("btnSelectStandaloneEntries");
const btnSelectAllEntries = el<HTMLButtonElement>("btnSelectAllEntries");
const btnSelectNoneEntries = el<HTMLButtonElement>("btnSelectNoneEntries");
const listEntryCandidates = el("listEntryCandidates");
const btnConfirmEntryPick = el<HTMLButtonElement>("btnConfirmEntryPick");
const btnCancelEntryPick = el<HTMLButtonElement>("btnCancelEntryPick");
const batchProgressDrawer = el("batchProgressDrawer");
const lblBatchProgressCount = el("lblBatchProgressCount");
const btnCloseBatchReport = el<HTMLButtonElement>("btnCloseBatchReport");
const batchProgressFill = el("batchProgressFill");
const lblBatchCurrentLabel = el("lblBatchCurrentLabel");
const listBatchReport = el("listBatchReport");
const lblCompCount = el("lblCompCount");
const listCompositions = el("listCompositions");
const inspName = el("inspName");
const inspSourceMode = el("inspSourceMode");
const inspDigest = el("inspDigest");
const inspOrigin = el("inspOrigin");
const inspDims = el("inspDims");
const inspFps = el("inspFps");
const inspDuration = el("inspDuration");
const inspFrames = el("inspFrames");
const inspAssetCount = el("inspAssetCount");
const btnRefreshAssets = el<HTMLButtonElement>("btnRefreshAssets");
const inspPreflightStatus = el("inspPreflightStatus");
const listAssets = el("listAssets");
const listPreflightIssues = el("listPreflightIssues");
const depRenderReadinessBadge = el("depRenderReadinessBadge");
const btnRefreshDeps = el<HTMLButtonElement>("btnRefreshDeps");
const depPrimaryStateBadge = el("depPrimaryStateBadge");
const depQuotaInfo = el("depQuotaInfo");
const depWorkflowBanner = el("depWorkflowBanner");
const lblDepWorkflowTitle = el("lblDepWorkflowTitle");
const lblDepWorkflowBody = el("lblDepWorkflowBody");
const depProgressBar = el("depProgressBar");
const depWorkflowActions = el("depWorkflowActions");
const btnReviewPendingDepDiff = el<HTMLButtonElement>("btnReviewPendingDepDiff");
const depParityNote = el("depParityNote");
const depPromotionBanner = el("depPromotionBanner");
const btnAttachLocalPackage = el<HTMLButtonElement>("btnAttachLocalPackage");
const btnVerifyExportParity = el<HTMLButtonElement>("btnVerifyExportParity");
const depConsentBox = el("depConsentBox");
const lblDepConsentText = el("lblDepConsentText");
const btnCancelDepConsent = el<HTMLButtonElement>("btnCancelDepConsent");
const btnConfirmDepConsent = el<HTMLButtonElement>("btnConfirmDepConsent");
const extSnapshotConsentBox = el("extSnapshotConsentBox");
const lblExtSnapshotSummary = el("lblExtSnapshotSummary");
const lblExtSnapshotTaintWarn = el("lblExtSnapshotTaintWarn");
const btnRevokeExternalAllowlist = el<HTMLButtonElement>("btnRevokeExternalAllowlist");
const btnApproveExternalSnapshots = el<HTMLButtonElement>("btnApproveExternalSnapshots");
const btnApproveAllExternalSnapshots = el<HTMLButtonElement>("btnApproveAllExternalSnapshots");
const listDependencies = el("listDependencies");
const listDepLockFiles = el("listDepLockFiles");
const inspDiagTotal = el("inspDiagTotal");
const btnRunAnalysis = el<HTMLButtonElement>("btnRunAnalysis");
const diagFilterButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-diag-cat]"));
const cntCatALL = el("cntCatALL");
const cntCatPERSISTENT = el("cntCatPERSISTENT");
const cntCatTRANSIENT = el("cntCatTRANSIENT");
const cntCatTIMELINE_CONTROLLED = el("cntCatTIMELINE_CONTROLLED");
const cntCatMEDIA = el("cntCatMEDIA");
const cntCatWARNING_AMBIGUOUS = el("cntCatWARNING_AMBIGUOUS");
const listDiagnostics = el("listDiagnostics");
const diagDetailBox = el("diagDetailBox");
const diagDetailTarget = el("diagDetailTarget");
const diagDetailLoc = el("diagDetailLoc");
const diagDetailConf = el("diagDetailConf");
const diagDetailReason = el("diagDetailReason");
const diagDetailEvidence = el("diagDetailEvidence");
const diagDetailNoFixNote = el("diagDetailNoFixNote");
const diagInspectTelemetry = el("diagInspectTelemetry");
const btnInspectDiagTarget = el<HTMLButtonElement>("btnInspectDiagTarget");
const btnPreviewDiagDiff = el<HTMLButtonElement>("btnPreviewDiagDiff");
const codeDiffDrawer = el("codeDiffDrawer");
const lblDiffTargetFile = el("lblDiffTargetFile");
const lblDiffTitle = el("lblDiffTitle");
const lblDiffHashNote = el("lblDiffHashNote");
const diffLinesView = el("diffLinesView");
const lblDiffApplyStatus = el("lblDiffApplyStatus");
const btnCancelDiff = el<HTMLButtonElement>("btnCancelDiff");
const btnConfirmApplyDiff = el<HTMLButtonElement>("btnConfirmApplyDiff");

// CenterPanel
const scaleButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-scale]"));
const lblViewportScale = el("lblViewportScale");
const lblSeekContract = el("lblSeekContract");
const viewportStage = el("viewportStage");
const viewportMenuBackdrop = el<HTMLImageElement>("viewportMenuBackdrop");
const viewportEmptyNote = el("viewportEmptyNote");
const btnFirstFrame = el<HTMLButtonElement>("btnFirstFrame");
const btnPrevFrame = el<HTMLButtonElement>("btnPrevFrame");
const btnPlayPause = el<HTMLButtonElement>("btnPlayPause");
const btnNextFrame = el<HTMLButtonElement>("btnNextFrame");
const btnLastFrame = el<HTMLButtonElement>("btnLastFrame");
const btnLoopToggle = el<HTMLButtonElement>("btnLoopToggle");
const btnSnapToggle = el<HTMLButtonElement>("btnSnapToggle");
const lblTimecode = el("lblTimecode");
const lblFrameCounter = el("lblFrameCounter");
const lblTimeSec = el("lblTimeSec");
const rngFrameScrubber = el<HTMLInputElement>("rngFrameScrubber");

// RightPanel
const selFormat = el<HTMLSelectElement>("selFormat");
const selQuality = el<HTMLSelectElement>("selQuality");
const selExportFps = el<HTMLSelectElement>("selExportFps");
const crfGroup = el("crfGroup");
const inpCrf = el<HTMLInputElement>("inpCrf");
const proresInfoBox = el("proresInfoBox");
const btnChooseOutput = el<HTMLButtonElement>("btnChooseOutput");
const lblExportDest = el("lblExportDest");
const lblExportValidation = el("lblExportValidation");
const btnRender = el<HTMLButtonElement>("btnRender");
const btnAddToQueue = el<HTMLButtonElement>("btnAddToQueue");
const btnQueueAllValid = el<HTMLButtonElement>("btnQueueAllValid");
const btnCancelRender = el<HTMLButtonElement>("btnCancelRender");
const lblRenderBatchHeader = el("lblRenderBatchHeader");
const lblRenderCompName = el("lblRenderCompName");
const lblRenderStage = el("lblRenderStage");
const lblRenderFrames = el("lblRenderFrames");
const lblRenderElapsed = el("lblRenderElapsed");
const lblRenderThroughput = el("lblRenderThroughput");
const progressFill = el("progressFill");
const lblRenderBatchCounts = el("lblRenderBatchCounts");
const batchLiveBox = el("batchLiveBox");
const lblBatchOverview = el("lblBatchOverview");
const btnCancelBatch = el<HTMLButtonElement>("btnCancelBatch");
const lblBatchCapacityLine = el("lblBatchCapacityLine");
const lblBatchActivityNote = el("lblBatchActivityNote");
const lblRenderOutcome = el("lblRenderOutcome");
const btnOpenOutput = el<HTMLButtonElement>("btnOpenOutput");
const batchSummaryBox = el("batchSummaryBox");
const lblBatchSummaryStats = el("lblBatchSummaryStats");
const listBatchSummaryItems = el("listBatchSummaryItems");
const lblQueueSummaryBadge = el("lblQueueSummaryBadge");
const btnClearCompleted = el<HTMLButtonElement>("btnClearCompleted");
const lblQueueCountsLine = el("lblQueueCountsLine");
const listRenderQueue = el("listRenderQueue");
const lblLogSelectedJob = el("lblLogSelectedJob");
const btnExportJobLog = el<HTMLButtonElement>("btnExportJobLog");
const lblLogIdentity = el("lblLogIdentity");
const lblLogMetaLine = el("lblLogMetaLine");
const lblLogTruncationWarn = el("lblLogTruncationWarn");
const listRenderLogs = el("listRenderLogs");
const lblLogExportStatus = el("lblLogExportStatus");
const lblViolationCountBadge = el("lblViolationCountBadge");
const securityLog = el("securityLog");

// StatusBar
const lblRuntimeVersions = el("lblRuntimeVersions");
const lblStatusTelemetry = el("lblStatusTelemetry");

interface WorkbenchState {
  session: PreviewSessionInfo | null;
  viewportMode: ViewportScaleMode;
  currentFrame: number;
  effectiveFps: FpsFraction;
  totalFrames: number;
  seekSupported: boolean;
  playing: boolean;
  loopEnabled: boolean;
  snapEnabled: boolean;
  exportTicketId: string | undefined;
  selectedOutputDir: string | null;
  activeJobId: string | null;
  completedJobId: string | null;
  renderStartedAtMs: number | null;
  renderSubmitInFlight: boolean;
  violationCount: number;
  analysis: CompositionAnalysisReport | null;
  activeDiagFilter: "ALL" | DiagnosticCategory;
  selectedDiagId: string | null;
  pendingDiff: DiagnosticCodeDiffPreview | null;
  pendingDependencyDiff: { mode: "resolve" | "user_package"; proposalId: string; compositionId: string } | null;
  dependencyStatus: CompositionDependencyStatus | null;
  externalConsentState: ExternalConsentState | null;
  pendingExternalExtraHosts: ProjectExternalAllowlistEntry[];
  pendingConsent: { compositionId: string; consent: DependencyConsentRequest } | null;
  depResolveBusyLabel: string | null;
  depAppliedFeedback: { compositionId: string; message: string; nextStep: string } | null;
  depActionError: { compositionId: string; message: string; pkgLabel?: string } | null;
  parityProgressState: ParityVerificationProgressEvent | null;
  parityRunInFlight: boolean;
  queueSnapshot: RenderQueueSnapshot | null;
  lastQueueVersion: number;
  telemetry: RuntimeTelemetrySnapshot | null;
  lastTelemetrySampledAtMs: number;
  selectedLogJobId: string | null;
  selectedJobLog: RenderJobLogSummary | null;
  logSelectionLockedByUser: boolean;
  activeProgressByJobId: Record<string, { stage: string; framesRendered: number | null; totalFrames: number | null; progress: number }>;
  displayedRenderJobId: string | null;
  batchRenderState: BatchRenderStateSnapshot | null;
  batchRun: {
    active: boolean;
    startedAtMs: number;
    finishedAtMs: number | null;
    jobIds: string[];
    skipped: Array<{ compositionId: string; title: string; reason: string }>;
  } | null;
  lastBatchSummary: {
    totalJobs: number;
    completed: number;
    failed: number;
    cancelled: number;
    skipped: number;
    totalElapsedMs: number;
    jobs: Array<{
      jobId: string;
      compositionTitle: string;
      format: string;
      status: string;
      outputPath: string;
      errorMessage?: string;
    }>;
    skippedItems: Array<{ compositionId: string; title: string; reason: string }>;
  } | null;
  workspace: ProjectWorkspaceSnapshot | null;
  pendingCandidates: HtmlCandidateEntry[];
  project: ProjectSessionSummary | null;
  runtimeInfo: RuntimeInfoSnapshot | null;
  isShowcaseMode: boolean;
  showcaseItems: ShowcaseItemDto[];
  showcaseDefaultAvailable: boolean;
  isDirty: boolean;
  isDisposed: boolean;
}

const state: WorkbenchState = {
  session: null,
  viewportMode: "fit",
  currentFrame: 0,
  effectiveFps: { num: 30, den: 1 },
  totalFrames: 0,
  seekSupported: false,
  playing: false,
  loopEnabled: true,
  snapEnabled: false,
  exportTicketId: undefined,
  selectedOutputDir: null,
  activeJobId: null,
  completedJobId: null,
  renderStartedAtMs: null,
  renderSubmitInFlight: false,
  violationCount: 0,
  analysis: null,
  activeDiagFilter: "ALL",
  selectedDiagId: null,
  pendingDiff: null,
  pendingDependencyDiff: null,
  dependencyStatus: null,
  externalConsentState: null,
  pendingExternalExtraHosts: [],
  pendingConsent: null,
  depResolveBusyLabel: null,
  depAppliedFeedback: null,
  depActionError: null,
  parityProgressState: null,
  parityRunInFlight: false,
  queueSnapshot: null,
  lastQueueVersion: -1,
  telemetry: null,
  lastTelemetrySampledAtMs: -1,
  selectedLogJobId: null,
  selectedJobLog: null,
  logSelectionLockedByUser: false,
  activeProgressByJobId: {},
  displayedRenderJobId: null,
  batchRenderState: null,
  batchRun: null,
  lastBatchSummary: null,
  workspace: null,
  pendingCandidates: [],
  project: null,
  runtimeInfo: null,
  isShowcaseMode: false,
  showcaseItems: [],
  showcaseDefaultAvailable: false,
  isDirty: false,
  isDisposed: false,
};

let rafHandle: number | null = null;
let fallbackTimerHandle: number | null = null;
let lastFrameTimestampMs = 0;
let playAccumulatorSec = 0;
let seekInFlight = false;
let pendingSeekFrame: number | null = null;
let projectWorkspaceSyncEpoch = 0;
const knownQueueJobIds = new Set<string>();

function formatUnknown(val: string | number | null | undefined, suffix = ""): { text: string; isUnknown: boolean } {
  if (val === null || val === undefined || val === "") {
    return { text: UI_STRINGS.leftPanel.inspUnknown, isUnknown: true };
  }
  return { text: `${val}${suffix}`, isUnknown: false };
}

function setFieldValue(target: HTMLElement, text: string, isUnknown = false): void {
  target.textContent = text;
  target.className = isUnknown ? "kv-val unknown" : "kv-val";
}

let windowMaximized = false;

function applyWindowStateToUi(winState: WindowStateSnapshot): void {
  windowMaximized = Boolean(winState.isMaximized);
  btnWinMaximize.title = windowMaximized ? "Restore" : "Maximize";
  btnWinMaximize.setAttribute("aria-label", windowMaximized ? "Restore window" : "Maximize window");
  iconWinMaximize.innerHTML = windowMaximized
    ? '<rect x="5" y="2.5" width="8.5" height="8.5" rx="1"/><path d="M3 5.5v7.5a1 1 0 0 0 1 1h7.5"/>'
    : '<rect x="3" y="3" width="10" height="10" rx="1"/>';
}

let addProjectMenuOpen = false;
let showcaseMenuOpen = false;
let menuOverlaySeq = 0;
let sessionClaimEpoch = 0;

function positionMenuBackdrop(bounds: PreviewBounds | null): void {
  if (!bounds) {
    viewportMenuBackdrop.classList.add("hidden");
    return;
  }
  const stageRect = viewportStage.getBoundingClientRect();
  viewportMenuBackdrop.style.left = `${Math.max(0, Math.round(bounds.x - stageRect.left))}px`;
  viewportMenuBackdrop.style.top = `${Math.max(0, Math.round(bounds.y - stageRect.top))}px`;
  viewportMenuBackdrop.style.width = `${Math.max(1, Math.round(bounds.width))}px`;
  viewportMenuBackdrop.style.height = `${Math.max(1, Math.round(bounds.height))}px`;
}

function setBtnLabel(btn: HTMLElement, text: string): void {
  const lbl = btn.querySelector<HTMLElement>(".btn-label");
  if (lbl) {
    lbl.textContent = text;
  } else {
    btn.textContent = text;
  }
}

function showToast(message: string, tone: "info" | "ok" | "warn" | "err" = "info", durationMs = 2600): void {
  if (state.isDisposed) return;
  const pill = document.createElement("div");
  pill.className = `toast-pill ${tone}`;
  pill.textContent = message;
  toastContainer.appendChild(pill);
  while (toastContainer.children.length > 4 && toastContainer.firstElementChild) {
    toastContainer.removeChild(toastContainer.firstElementChild);
  }
  window.setTimeout(() => {
    pill.remove();
  }, durationMs);
}

type LeftTabId = "project" | "deps" | "analyzer";
type RightTabId = "export" | "queue" | "logs";
let activeLeftTab: LeftTabId = "project";
let activeRightTab: RightTabId = "export";
let leftPanelCollapsed = false;
let rightPanelCollapsed = false;

function setLeftCollapsed(collapsed: boolean): void {
  leftPanelCollapsed = collapsed;
  document.body.classList.toggle("left-collapsed", collapsed);
  btnToggleLeftPanel.classList.toggle("active", !collapsed);
  syncViewportToMain();
  window.setTimeout(() => syncViewportToMain(), 165);
}

function setRightCollapsed(collapsed: boolean): void {
  rightPanelCollapsed = collapsed;
  document.body.classList.toggle("right-collapsed", collapsed);
  btnToggleRightPanel.classList.toggle("active", !collapsed);
  syncViewportToMain();
  window.setTimeout(() => syncViewportToMain(), 165);
}

function setLeftTab(tab: LeftTabId): void {
  activeLeftTab = tab;
  const map: Record<LeftTabId, { btn: HTMLButtonElement; pane: HTMLElement }> = {
    project: { btn: btnTabLeftProject, pane: paneLeftProject },
    deps: { btn: btnTabLeftDeps, pane: paneLeftDeps },
    analyzer: { btn: btnTabLeftAnalyzer, pane: paneLeftAnalyzer },
  };
  for (const key of Object.keys(map) as LeftTabId[]) {
    const active = key === tab;
    map[key].btn.classList.toggle("active", active);
    map[key].btn.setAttribute("aria-selected", active ? "true" : "false");
    map[key].pane.classList.toggle("tab-pane-hidden", !active);
  }
}

function setRightTab(tab: RightTabId): void {
  activeRightTab = tab;
  const map: Record<RightTabId, { btn: HTMLButtonElement; pane: HTMLElement }> = {
    export: { btn: btnTabRightExport, pane: paneRightExport },
    queue: { btn: btnTabRightQueue, pane: paneRightQueue },
    logs: { btn: btnTabRightLogs, pane: paneRightLogs },
  };
  for (const key of Object.keys(map) as RightTabId[]) {
    const active = key === tab;
    map[key].btn.classList.toggle("active", active);
    map[key].btn.setAttribute("aria-selected", active ? "true" : "false");
    map[key].pane.classList.toggle("tab-pane-hidden", !active);
  }
}

let licenseUnlocked = true;

function formatLicenseRemainingLabel(remainingMs: number | null | undefined): string {
  if (typeof remainingMs !== "number" || !Number.isFinite(remainingMs) || remainingMs <= 0) {
    return "Habis";
  }
  const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  if (days >= 1) {
    return remHours > 0 ? `Sisa ${days} hr ${remHours} jam` : `Sisa ${days} hari`;
  }
  if (totalHours >= 1) {
    return `Sisa ${totalHours} jam`;
  }
  return `Sisa ${totalMinutes} menit`;
}

function applyLicenseStatusToUi(status: LicenseStatusSnapshot): void {
  lblLicenseMachineCode.textContent = status.machineCode;
  licenseUnlocked = status.licensed;
  if (status.licensed) {
    licenseLockOverlay.classList.add("hidden");
    lblLicenseExpiredBanner.classList.add("hidden");
    lblLicenseExpiredBanner.textContent = "";
    lblLicenseLockBadge.textContent = "TERKUNCI";
    if (status.licenseKind === "timed_days") {
      const remLabel = formatLicenseRemainingLabel(status.remainingMs);
      lblLicenseStatusBadge.textContent = UI_STRINGS.licensing.statusBarTimed(remLabel);
      lblLicenseStatusBadge.title = status.expiresAtIso
        ? `Aktif (${status.validDays ?? 1} hari) · Berlaku s.d. ${new Date(status.expiresAtIso).toLocaleString("id-ID")}`
        : "";
    } else {
      lblLicenseStatusBadge.textContent = UI_STRINGS.licensing.statusBarLicensed;
      lblLicenseStatusBadge.title = "Lisensi Lifetime Aktif";
    }
    lblLicenseStatusBadge.style.color = "var(--ok)";
    syncPreviewOverlaySuspension();
  } else {
    closeGuidedTour(false);
    setAddProjectMenuOpen(false);
    setShowcaseMenuOpen(false);
    licenseLockOverlay.classList.remove("hidden");
    if (status.expired) {
      lblLicenseLockBadge.textContent = "KADALUWARSA";
      lblLicenseStatusBadge.textContent = UI_STRINGS.licensing.statusBarExpired;
      lblLicenseStatusBadge.style.color = "var(--err)";
      lblLicenseExpiredBanner.classList.remove("hidden");
      lblLicenseExpiredBanner.textContent =
        status.expiredReason === "clock_rollback"
          ? UI_STRINGS.licensing.rollbackBanner
          : UI_STRINGS.licensing.expiredBanner(
              status.validDays,
              status.expiresAtIso ? new Date(status.expiresAtIso).toLocaleString("id-ID") : null
            );
    } else {
      lblLicenseLockBadge.textContent = "TERKUNCI";
      lblLicenseStatusBadge.textContent = UI_STRINGS.licensing.statusBarLocked;
      lblLicenseStatusBadge.style.color = "var(--warn)";
      lblLicenseExpiredBanner.classList.add("hidden");
      lblLicenseExpiredBanner.textContent = "";
    }
    syncPreviewOverlaySuspension();
    txtLicenseCodeInput.focus({ preventScroll: true });
  }
}

function checkAndLaunchFirstRunTour(): void {
  if (!licenseUnlocked || state.isDisposed) return;
  void window.mfStudio.getOnboardingState().then((onboarding) => {
    if (state.isDisposed || !licenseUnlocked) return;
    if (!onboarding.completed && !onboarding.autoLaunchSuppressed) {
      openGuidedTour(0);
    }
  }).catch(() => {});
}

let tutorialActive = false;
let tutorialStepIndex = 0;

function syncPreviewOverlaySuspension(): void {
  const shouldSuspend = addProjectMenuOpen || showcaseMenuOpen || tutorialActive || !licenseUnlocked;
  const seq = ++menuOverlaySeq;

  if (!shouldSuspend) {
    viewportMenuBackdrop.classList.add("hidden");
    viewportMenuBackdrop.removeAttribute("src");
    void window.mfStudio.setPreviewOverlayVisibility({ suspended: false }).catch(() => {});
    return;
  }

  void window.mfStudio
    .setPreviewOverlayVisibility({ suspended: true, captureOnly: true })
    .then(async (res) => {
      if (
        state.isDisposed ||
        seq !== menuOverlaySeq ||
        !(addProjectMenuOpen || showcaseMenuOpen || tutorialActive || !licenseUnlocked)
      ) {
        return;
      }
      if (res.snapshotDataUrl && res.bounds) {
        viewportMenuBackdrop.src = res.snapshotDataUrl;
        positionMenuBackdrop(res.bounds);
        viewportMenuBackdrop.classList.remove("hidden");
        try {
          await viewportMenuBackdrop.decode();
        } catch {
          // Ignore image decode errors; fall back safely
        }
      } else {
        viewportMenuBackdrop.classList.add("hidden");
      }
      if (
        state.isDisposed ||
        seq !== menuOverlaySeq ||
        !(addProjectMenuOpen || showcaseMenuOpen || tutorialActive || !licenseUnlocked)
      ) {
        viewportMenuBackdrop.classList.add("hidden");
        viewportMenuBackdrop.removeAttribute("src");
        return;
      }
      await window.mfStudio.setPreviewOverlayVisibility({ suspended: true });
    })
    .catch(() => {
      // Window closing/disposing
    });
}

function positionToolbarPopover(
  triggerEl: HTMLElement,
  popEl: HTMLElement,
  preferAlign: "left" | "right"
): void {
  const wrapRect = (triggerEl.parentElement ?? triggerEl).getBoundingClientRect();
  popEl.style.left = "auto";
  popEl.style.right = "0px";
  const popWidth = Math.max(popEl.offsetWidth, popEl.getBoundingClientRect().width);
  const margin = 8;
  const maxRight = Math.max(margin + popWidth, window.innerWidth - margin);

  if (preferAlign === "right") {
    const rightAlignedLeft = wrapRect.right - popWidth;
    if (rightAlignedLeft >= margin && wrapRect.right <= window.innerWidth - margin) {
      return;
    }
    const clampedLeft = Math.max(margin, Math.min(rightAlignedLeft, maxRight - popWidth));
    popEl.style.left = `${Math.round(clampedLeft - wrapRect.left)}px`;
    popEl.style.right = "auto";
    return;
  }

  const desiredLeft = wrapRect.left;
  const clampedLeft = Math.max(margin, Math.min(desiredLeft, window.innerWidth - margin - popWidth));
  popEl.style.left = `${Math.round(clampedLeft - wrapRect.left)}px`;
  popEl.style.right = "auto";
}

function setAddProjectMenuOpen(open: boolean): void {
  if (open && showcaseMenuOpen) {
    showcaseMenuOpen = false;
    showcaseMenuPop.classList.add("hidden");
    btnShowcaseMenu.setAttribute("aria-expanded", "false");
  }
  if (addProjectMenuOpen === open && addProjectMenu.classList.contains("hidden") === !open) {
    return;
  }
  addProjectMenuOpen = open;
  addProjectMenu.classList.toggle("hidden", !open);
  btnAddToProject.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    positionToolbarPopover(btnAddToProject, addProjectMenu, "right");
  }
  syncPreviewOverlaySuspension();
}

function setShowcaseMenuOpen(open: boolean): void {
  if (open && addProjectMenuOpen) {
    addProjectMenuOpen = false;
    addProjectMenu.classList.add("hidden");
    btnAddToProject.setAttribute("aria-expanded", "false");
  }
  if (showcaseMenuOpen === open && showcaseMenuPop.classList.contains("hidden") === !open) {
    return;
  }
  showcaseMenuOpen = open;
  showcaseMenuPop.classList.toggle("hidden", !open);
  btnShowcaseMenu.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    positionToolbarPopover(btnShowcaseMenu, showcaseMenuPop, "left");
  }
  syncPreviewOverlaySuspension();
}

function renderShowcaseMenu(): void {
  listShowcaseItemsEl.innerHTML = "";
  btnOpenDefaultShowcase.disabled = !state.showcaseDefaultAvailable;
  if (state.showcaseItems.length === 0) {
    const emptyEl = document.createElement("div");
    emptyEl.style.fontSize = "11px";
    emptyEl.style.color = "var(--text-dim)";
    emptyEl.style.padding = "4px 6px";
    emptyEl.textContent = UI_STRINGS.topBar.showcaseEmptyList;
    listShowcaseItemsEl.appendChild(emptyEl);
    return;
  }
  for (const item of state.showcaseItems) {
    const btn = document.createElement("button");
    btn.className = "showcase-item-btn";
    btn.type = "button";
    btn.dataset.showcaseFile = item.fileName;
    const titleEl = document.createElement("span");
    titleEl.textContent = item.title;
    const metaEl = document.createElement("span");
    metaEl.className = "showcase-item-meta mono";
    const durPart = item.durationSec !== null ? `${item.durationSec}s · ` : "";
    metaEl.textContent = `${durPart}${item.fileName}`;
    btn.appendChild(titleEl);
    btn.appendChild(metaEl);
    btn.addEventListener("click", () => {
      setShowcaseMenuOpen(false);
      void loadShowcaseItem(item.fileName);
    });
    listShowcaseItemsEl.appendChild(btn);
  }
}

async function loadShowcaseCatalog(): Promise<void> {
  try {
    const cat = await window.mfStudio.listShowcaseItems();
    if (state.isDisposed) return;
    state.showcaseItems = cat.galleryItems ?? [];
    state.showcaseDefaultAvailable = Boolean(cat.defaultItem);
    renderShowcaseMenu();
  } catch {
    // Non-fatal if showcase folder missing in minimal test env
  }
}

async function loadShowcaseItem(fileName?: string, isAutoStartup = false): Promise<boolean> {
  const epoch = ++sessionClaimEpoch;
  if (!isAutoStartup && (state.queueSnapshot?.activeCount ?? 0) + (state.queueSnapshot?.queuedCount ?? 0) > 0) {
    if (!(await confirmReplaceCurrentSession("Memuat Contoh Animasi"))) {
      return false;
    }
  }
  try {
    const res = await window.mfStudio.openShowcaseItem(fileName);
    if (state.isDisposed || epoch !== sessionClaimEpoch) {
      return false;
    }
    if (!res.ok || !res.session) {
      if (!isAutoStartup) {
        showToast(res.error ?? UI_STRINGS.topBar.showcaseNotFound, "err");
      }
      return false;
    }
    applySessionToUi(res.session, null, undefined, undefined, {
      project: null,
      workspace: res.workspace ?? null,
      isDirty: false,
      dependencyStatus: res.dependencyStatus ?? null,
      isShowcase: true,
    });
    if (!state.playing && state.totalFrames > 1) {
      togglePlayback();
    }
    return true;
  } catch {
    return false;
  }
}

function maybeAutoStartDefaultShowcase(licStatus: LicenseStatusSnapshot): void {
  if (!licStatus.licensed || licStatus.devBypassedForTest) return;
  if (state.session || sessionClaimEpoch !== 0) return;
  void loadShowcaseItem(undefined, true);
}

function resolveTutorialStepElements(stepIndex: number): HTMLElement[] {
  switch (stepIndex) {
    case 0:
      return [btnCopyPrompt];
    case 1:
      return [btnOpenHtml, btnImportFolder, btnImportZip, btnAddToProject, btnTogglePaste];
    case 2:
      return [listCompositions.closest("section") as HTMLElement].filter(Boolean);
    case 3:
      return [el("dependenciesCard")];
    case 4:
      return [viewportStage, el("timelineBar")];
    case 5:
      return [btnRender.closest("section") as HTMLElement].filter(Boolean);
    case 6:
    default:
      return [btnTutorial];
  }
}

function positionTutorialCard(): void {
  if (!tutorialActive) return;
  const targets = resolveTutorialStepElements(tutorialStepIndex).filter(
    (node) => node && !node.classList.contains("hidden")
  );
  if (targets.length === 0) return;

  targets[0].scrollIntoView({ block: "nearest", inline: "nearest" });

  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;
  for (const t of targets) {
    const r = t.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    minLeft = Math.min(minLeft, r.left);
    minTop = Math.min(minTop, r.top);
    maxRight = Math.max(maxRight, r.right);
    maxBottom = Math.max(maxBottom, r.bottom);
  }
  if (!Number.isFinite(minLeft)) return;

  const pad = 6;
  const spotLeft = Math.max(4, minLeft - pad);
  const spotTop = Math.max(4, minTop - pad);
  const spotRight = Math.min(window.innerWidth - 4, maxRight + pad);
  const spotBottom = Math.min(window.innerHeight - 4, maxBottom + pad);
  const spotWidth = Math.max(24, spotRight - spotLeft);
  const spotHeight = Math.max(24, spotBottom - spotTop);

  tutorialSpotlight.style.left = `${Math.round(spotLeft)}px`;
  tutorialSpotlight.style.top = `${Math.round(spotTop)}px`;
  tutorialSpotlight.style.width = `${Math.round(spotWidth)}px`;
  tutorialSpotlight.style.height = `${Math.round(spotHeight)}px`;

  const cardRect = tutorialCard.getBoundingClientRect();
  const cardW = cardRect.width || 348;
  const cardH = cardRect.height || 185;
  const margin = 12;

  let cardLeft = spotLeft;
  let cardTop = spotBottom + margin;

  if (cardTop + cardH > window.innerHeight - margin) {
    const aboveTop = spotTop - margin - cardH;
    if (aboveTop >= margin) {
      cardTop = aboveTop;
    } else if (spotRight + margin + cardW <= window.innerWidth - margin) {
      cardLeft = spotRight + margin;
      cardTop = Math.max(margin, Math.min(spotTop, window.innerHeight - cardH - margin));
    } else if (spotLeft - margin - cardW >= margin) {
      cardLeft = spotLeft - margin - cardW;
      cardTop = Math.max(margin, Math.min(spotTop, window.innerHeight - cardH - margin));
    } else {
      cardTop = Math.max(margin, window.innerHeight - cardH - margin);
    }
  }

  cardLeft = Math.max(margin, Math.min(cardLeft, window.innerWidth - cardW - margin));
  cardTop = Math.max(margin, Math.min(cardTop, window.innerHeight - cardH - margin));

  tutorialCard.style.left = `${Math.round(cardLeft)}px`;
  tutorialCard.style.top = `${Math.round(cardTop)}px`;
}

function renderTutorialStep(index: number): void {
  const steps = UI_STRINGS.onboarding.steps;
  const total = steps.length;
  tutorialStepIndex = Math.max(0, Math.min(index, total - 1));
  const step = steps[tutorialStepIndex];

  lblTutorialStepBadge.textContent = UI_STRINGS.onboarding.stepCounter(tutorialStepIndex + 1, total);
  lblTutorialTitle.textContent = step.title;
  lblTutorialBody.textContent = step.body;
  btnTutorialSkip.textContent = UI_STRINGS.onboarding.skipBtn;
  btnTutorialPrev.textContent = UI_STRINGS.onboarding.prevBtn;
  btnTutorialPrev.disabled = tutorialStepIndex === 0;
  btnTutorialNext.textContent =
    tutorialStepIndex === total - 1
      ? UI_STRINGS.onboarding.finishBtn
      : UI_STRINGS.onboarding.nextBtn;

  tutorialDots.innerHTML = "";
  for (let i = 0; i < total; i++) {
    const dot = document.createElement("span");
    dot.className = `tutorial-dot${i === tutorialStepIndex ? " active" : ""}`;
    tutorialDots.appendChild(dot);
  }

  // Auto-expand and reveal the active target panel/tab before spotlight positioning
  if (tutorialStepIndex === 2) {
    setLeftCollapsed(false);
    setLeftTab("project");
  } else if (tutorialStepIndex === 3) {
    setLeftCollapsed(false);
    setLeftTab("deps");
  } else if (tutorialStepIndex === 5) {
    setRightCollapsed(false);
    setRightTab("export");
  }

  positionTutorialCard();
  requestAnimationFrame(() => positionTutorialCard());
}

function openGuidedTour(startStep = 0): void {
  setAddProjectMenuOpen(false);
  tutorialActive = true;
  tutorialOverlay.classList.remove("hidden");
  syncPreviewOverlaySuspension();
  renderTutorialStep(startStep);
  btnTutorialNext.focus({ preventScroll: true });
}

function closeGuidedTour(markDone = true): void {
  if (!tutorialActive) return;
  tutorialActive = false;
  tutorialOverlay.classList.add("hidden");
  syncPreviewOverlaySuspension();
  if (markDone) {
    void window.mfStudio.markOnboardingCompleted().catch(() => {});
  }
}

function syncViewportToMain(): void {
  const rect = viewportStage.getBoundingClientRect();
  void window.mfStudio
    .setPreviewViewport({
      sessionId: state.session?.sessionId ?? null,
      mode: state.viewportMode,
      panelRect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    })
    .then((vp) => {
      lblViewportScale.textContent = state.session
        ? `${state.viewportMode === "fit" ? UI_STRINGS.preview.scaleFit : state.viewportMode + "%"} (${Math.round(vp.scaleFactor * 100)}%)`
        : "-";
      if (addProjectMenuOpen && !viewportMenuBackdrop.classList.contains("hidden")) {
        positionMenuBackdrop(vp.bounds);
      }
    })
    .catch(() => {
      // Window closing/initializing
    });
}

function stopPlayback(): void {
  state.playing = false;
  if (rafHandle !== null) {
    cancelAnimationFrame(rafHandle);
    rafHandle = null;
  }
  if (fallbackTimerHandle !== null) {
    window.clearTimeout(fallbackTimerHandle);
    fallbackTimerHandle = null;
  }
  setBtnLabel(btnPlayPause, UI_STRINGS.preview.playBtn);
}

function renderTimeReadout(): void {
  const maxFrameIdx = Math.max(0, state.totalFrames - 1);
  const clamped = clampFrameIndex(state.currentFrame, Math.max(1, state.totalFrames));
  const timeSec = frameToTimeSec(clamped, state.effectiveFps, Math.max(1, state.totalFrames));
  rngFrameScrubber.max = String(maxFrameIdx);
  rngFrameScrubber.value = String(clamped);
  const scrubPct = maxFrameIdx > 0 ? Math.min(100, Math.max(0, (clamped / maxFrameIdx) * 100)) : 0;
  rngFrameScrubber.style.setProperty("--scrub-pct", `${scrubPct.toFixed(2)}%`);
  lblTimecode.textContent = formatTimecode(clamped, state.effectiveFps);
  lblFrameCounter.textContent =
    state.totalFrames > 0
      ? UI_STRINGS.preview.frameCounter(clamped, maxFrameIdx, state.totalFrames)
      : UI_STRINGS.preview.frameCounterEmpty;
  lblTimeSec.textContent = `${timeSec.toFixed(3)}s`;
}

async function flushSeekFrame(frameIndex: number): Promise<void> {
  if (!state.session) return;
  const maxTotal = Math.max(1, state.totalFrames);
  const clamped = clampFrameIndex(frameIndex, maxTotal);
  state.currentFrame = clamped;
  renderTimeReadout();

  if (seekInFlight) {
    pendingSeekFrame = clamped;
    return;
  }

  seekInFlight = true;
  try {
    let nextTarget: number | null = clamped;
    while (nextTarget !== null && state.session) {
      pendingSeekFrame = null;
      const tSec = frameToTimeSec(nextTarget, state.effectiveFps, maxTotal);
      const res = await window.mfStudio.seekPreview(state.session.sessionId, tSec);
      state.seekSupported = res.seekSupported;
      lblSeekContract.textContent = res.seekSupported
        ? UI_STRINGS.preview.seekReady
        : UI_STRINGS.preview.noSeekContract;
      lblSeekContract.className = res.seekSupported ? "text-ok" : "text-warn";
      nextTarget = pendingSeekFrame;
    }
  } finally {
    seekInFlight = false;
  }
}

function stepToFrame(rawFrame: number, allowSnap = false): void {
  if (!state.session || state.totalFrames <= 0) return;
  let target = clampFrameIndex(rawFrame, state.totalFrames);
  if (allowSnap && state.snapEnabled && state.session.markersSec.length > 0) {
    const snapped = snapFrameToMarkers(target, state.session.markersSec, state.effectiveFps, state.totalFrames);
    target = snapped.frame;
  }
  void flushSeekFrame(target);
}

function scheduleNextPlaybackTick(): void {
  if (!state.playing) return;
  if (rafHandle !== null) {
    cancelAnimationFrame(rafHandle);
    rafHandle = null;
  }
  if (fallbackTimerHandle !== null) {
    window.clearTimeout(fallbackTimerHandle);
    fallbackTimerHandle = null;
  }

  const runTick = () => {
    if (rafHandle !== null) {
      cancelAnimationFrame(rafHandle);
      rafHandle = null;
    }
    if (fallbackTimerHandle !== null) {
      window.clearTimeout(fallbackTimerHandle);
      fallbackTimerHandle = null;
    }
    tickPlayback(performance.now());
  };

  rafHandle = requestAnimationFrame(runTick);
  // Backup timer guarantees progress if compositor throttles rAF while minimized/headless
  fallbackTimerHandle = window.setTimeout(runTick, 32);
}

function tickPlayback(nowMs: number): void {
  if (!state.playing || !state.session || state.totalFrames <= 0) return;

  const dtSec = Math.max(0, (nowMs - lastFrameTimestampMs) / 1000);
  lastFrameTimestampMs = nowMs;
  const frameDurSec = state.effectiveFps.den / state.effectiveFps.num;
  playAccumulatorSec += dtSec;

  if (playAccumulatorSec >= frameDurSec) {
    const stepCount = Math.floor(playAccumulatorSec / frameDurSec);
    playAccumulatorSec -= stepCount * frameDurSec;
    const nextRaw = state.currentFrame + stepCount;
    if (nextRaw >= state.totalFrames) {
      if (state.loopEnabled) {
        stepToFrame(nextRaw % state.totalFrames);
      } else {
        stepToFrame(state.totalFrames - 1);
        stopPlayback();
        return;
      }
    } else {
      stepToFrame(nextRaw);
    }
  }

  scheduleNextPlaybackTick();
}

function togglePlayback(): void {
  if (!state.session || state.totalFrames <= 1) return;
  if (state.playing) {
    stopPlayback();
    return;
  }
  if (state.currentFrame >= state.totalFrames - 1) {
    stepToFrame(0);
  }
  state.playing = true;
  lastFrameTimestampMs = performance.now();
  playAccumulatorSec = 0;
  setBtnLabel(btnPlayPause, UI_STRINGS.preview.pauseBtn);
  scheduleNextPlaybackTick();
}

const STANDARD_EXPORT_FPS_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "30/1", label: "30 FPS" },
  { value: "30000/1001", label: "29.97 FPS (30000/1001)" },
  { value: "60/1", label: "60 FPS" },
  { value: "60000/1001", label: "59.94 FPS (60000/1001)" },
];

function populateExportFpsSelector(sourceFps: FpsFraction | null): void {
  selExportFps.innerHTML = "";
  if (!state.session) {
    const emptyOpt = document.createElement("option");
    emptyOpt.value = "";
    emptyOpt.textContent = UI_STRINGS.exportPanel.fpsSelectOption;
    selExportFps.appendChild(emptyOpt);
    selExportFps.disabled = true;
    return;
  }

  const headOpt = document.createElement("option");
  if (sourceFps !== null) {
    headOpt.value = "source";
    headOpt.textContent = UI_STRINGS.exportPanel.fpsSourceOption(formatFpsLabel(sourceFps));
  } else {
    headOpt.value = "";
    headOpt.textContent = `-- ${UI_STRINGS.exportPanel.fpsSelectOption.replace(/^-+\s*|\s*-+$/g, "")} (Wajib) --`;
  }
  headOpt.selected = true;
  selExportFps.appendChild(headOpt);

  for (const preset of STANDARD_EXPORT_FPS_OPTIONS) {
    const opt = document.createElement("option");
    opt.value = preset.value;
    opt.textContent = preset.label;
    selExportFps.appendChild(opt);
  }
  selExportFps.disabled = false;
}

function updateProjectChipAndButtons(): void {
  if (state.isShowcaseMode && state.session) {
    setAddProjectMenuOpen(false);
    btnAddToProject.disabled = true;
    btnSaveProject.disabled = true;
    btnSaveProjectAs.disabled = true;
    chipProjectStatus.textContent = UI_STRINGS.topBar.statusShowcaseDemo;
    chipProjectStatus.className = "chip info";
    chipProjectStatus.title = `${state.session.title} — ${UI_STRINGS.topBar.statusShowcaseDemo}`;
    void window.mfStudio.syncProjectUiState({ isDirty: false, exportSettings: null });
    return;
  }
  const compCount = state.workspace?.compositions.length ?? (state.session ? 1 : 0);
  btnAddToProject.disabled = !state.session && compCount === 0;
  if (!state.session && compCount === 0) {
    setAddProjectMenuOpen(false);
    chipProjectStatus.textContent = UI_STRINGS.topBar.noProject;
    chipProjectStatus.className = "chip";
    chipProjectStatus.title = UI_STRINGS.topBar.noProjectTitle;
    btnSaveProject.disabled = true;
    btnSaveProjectAs.disabled = true;
    void window.mfStudio.syncProjectUiState({ isDirty: false, exportSettings: null });
    return;
  }

  btnSaveProject.disabled = false;
  btnSaveProjectAs.disabled = false;
  const label =
    state.project?.projectFileName ||
    state.workspace?.projectTitle ||
    state.project?.projectTitle ||
    state.session?.title ||
    "Tanpa Judul";
  const compSuffix = compCount > 1 ? UI_STRINGS.topBar.compsSuffix(compCount) : "";
  const hasSaved = Boolean(state.project?.hasSavedTarget || state.workspace?.hasSavedTarget);
  const effectiveDirty = state.isDirty || Boolean(state.workspace?.isDirty);
  const statusLabel = effectiveDirty
    ? UI_STRINGS.topBar.statusUnsavedChanges
    : hasSaved
      ? UI_STRINGS.topBar.statusSaved
      : UI_STRINGS.topBar.statusUnsavedProject;
  chipProjectStatus.textContent = `${UI_STRINGS.topBar.projectChipPrefix}: ${label}${compSuffix} · ${statusLabel}`;
  chipProjectStatus.className = effectiveDirty || !hasSaved ? "chip warn" : "chip ok";
  const warningsText =
    state.project?.saveWarnings && state.project.saveWarnings.length > 0
      ? `\n${state.project.saveWarnings.join("\n")}`
      : "";
  chipProjectStatus.title = `${label}${compSuffix} — ${statusLabel}${warningsText}`;
  void window.mfStudio.syncProjectUiState({
    isDirty: effectiveDirty,
    exportSettings: state.session ? collectCurrentExportSettings() : null,
  });
}

function collectCurrentExportSettings(): ProjectExportSettings {
  const format = selFormat.value === "mov" ? "mov" : "mp4";
  const quality = (selQuality.value === "draft" || selQuality.value === "high" ? selQuality.value : "standard") as ProjectExportSettings["quality"];

  let fpsMode: ProjectExportSettings["fpsMode"] = "unset";
  let fps: FpsFraction | null = null;
  if (selExportFps.value === "source") {
    if (state.session?.fps) {
      fpsMode = "source";
      fps = state.session.fps;
    } else {
      fpsMode = "unset";
      fps = null;
    }
  } else if (selExportFps.value) {
    const parsed = parseFpsValue(selExportFps.value);
    if (parsed) {
      fpsMode = "explicit";
      fps = parsed;
    }
  }

  let crf: number | null = null;
  if (format === "mp4" && inpCrf.value.trim() !== "") {
    const parsedCrf = Number(inpCrf.value.trim());
    if (Number.isInteger(parsedCrf) && parsedCrf >= 0 && parsedCrf <= 51) {
      crf = parsedCrf;
    }
  }

  return { format, quality, fpsMode, fps, crf };
}

function restoreExportSettingsToUi(settings: ProjectExportSettings): void {
  selFormat.value = settings.format;
  selQuality.value = settings.quality;
  updateExportInspectorVisibility();
  inpCrf.value = settings.format === "mp4" && settings.crf !== null ? String(settings.crf) : "";

  if (settings.fpsMode === "source" && selExportFps.querySelector('option[value="source"]')) {
    selExportFps.value = "source";
  } else if (settings.fpsMode === "explicit" && settings.fps) {
    const fractionStr = `${settings.fps.num}/${settings.fps.den}`;
    if (!Array.from(selExportFps.options).some((o) => o.value === fractionStr)) {
      const customOpt = document.createElement("option");
      customOpt.value = fractionStr;
      customOpt.textContent = formatFpsLabel(settings.fps);
      selExportFps.appendChild(customOpt);
    }
    selExportFps.value = fractionStr;
  } else {
    selExportFps.value = "";
  }
  syncExportReadyState();
}

function markProjectDirty(): void {
  if (!state.session) return;
  state.isDirty = true;
  if (state.project) {
    state.project = { ...state.project, isDirty: true };
  }
  updateProjectChipAndButtons();
}

async function triggerSaveProject(saveAs: boolean): Promise<boolean> {
  if (!state.session) return false;
  const saveStartEpoch = ++projectWorkspaceSyncEpoch;
  const res = await window.mfStudio.saveProject({
    sessionId: state.session.sessionId,
    saveAs,
    projectTitle: state.project?.projectTitle,
    exportSettings: collectCurrentExportSettings(),
  });
  if (res.canceled) {
    return false;
  }
  if (!res.ok || !res.project) {
    lblExportValidation.textContent = res.error || UI_STRINGS.mainMessages.failedSaveProject;
    return false;
  }
  state.project = res.project;
  if (saveStartEpoch === projectWorkspaceSyncEpoch) {
    if (res.workspace) {
      state.workspace = res.workspace;
    }
    state.isDirty = false;
    updateProjectChipAndButtons();
  }
  if (res.warnings && res.warnings.length > 0) {
    lblExportValidation.textContent = UI_STRINGS.mainMessages.projectSavedWarning(res.warnings[0]);
    showToast(UI_STRINGS.mainMessages.projectSavedWarning(res.warnings[0]), "warn", 3200);
  } else {
    if (lblExportValidation.textContent !== UI_STRINGS.exportPanel.needExportFpsError) {
      lblExportValidation.textContent = "";
    }
    showToast(UI_STRINGS.workspaceUi.toastProjectSaved, "ok");
  }
  return true;
}

async function confirmReplaceCurrentSession(actionLabel: string): Promise<boolean> {
  const activeOrQueuedCount =
    (state.queueSnapshot?.activeCount ?? 0) + (state.queueSnapshot?.queuedCount ?? 0);
  if (!state.session && activeOrQueuedCount === 0) {
    return true;
  }
  if (state.isShowcaseMode && activeOrQueuedCount === 0) {
    return true;
  }
  if (!state.isDirty && activeOrQueuedCount === 0) {
    return true;
  }
  const decision = await window.mfStudio.confirmReplaceSession({
    actionLabel,
    isDirty: state.isDirty,
    activeOrQueuedCount,
  });
  if (decision.action === "cancel") {
    return false;
  }
  if (decision.action === "save_and_proceed") {
    return await triggerSaveProject(false);
  }
  return true;
}

function resolveSelectedExportFps(): FpsFraction | null {
  if (!state.session) return null;
  if (selExportFps.value === "source") {
    return state.session.fps;
  }
  if (!selExportFps.value) {
    return null;
  }
  return parseFpsValue(selExportFps.value);
}

function persistActiveCompositionExportSettings(): void {
  if (!state.session || !state.workspace?.activeCompositionId) return;
  const syncEpoch = ++projectWorkspaceSyncEpoch;
  const settings = collectCurrentExportSettings();
  void window.mfStudio
    .updateCompositionExportSettings(state.workspace.activeCompositionId, settings)
    .then((ws) => {
      if (!state.isDisposed && syncEpoch === projectWorkspaceSyncEpoch) {
        state.workspace = ws;
        state.isDirty = ws.isDirty;
        updateProjectChipAndButtons();
        renderCompositionList();
        void refreshActiveDependencyStatus();
      }
    })
    .catch(() => {
      // Non-fatal UI sync guard
    });
}

function syncExportReadyState(): void {
  const hasAnyValidWorkspaceComp = Boolean(
    state.workspace?.compositions.some((c) => c.preflightOk)
  );
  btnQueueAllValid.disabled = !hasAnyValidWorkspaceComp;

  if (!state.session) {
    btnRender.disabled = true;
    btnAddToQueue.disabled = true;
    return;
  }
  const resolved = resolveSelectedExportFps();
  const activeOrPending = Boolean(
    state.renderSubmitInFlight ||
      (state.queueSnapshot && (state.queueSnapshot.activeCount > 0 || state.queueSnapshot.queuedCount > 0))
  );
  if (!resolved) {
    btnRender.disabled = true;
    btnAddToQueue.disabled = true;
    lblExportValidation.textContent = UI_STRINGS.exportPanel.needExportFpsError;
  } else {
    btnRender.disabled = activeOrPending;
    btnAddToQueue.disabled = false;
    if (lblExportValidation.textContent === UI_STRINGS.exportPanel.needExportFpsError) {
      lblExportValidation.textContent = "";
    }
  }
}

function renderOutputDirectorySelection(): void {
  if (state.selectedOutputDir) {
    btnChooseOutput.textContent = UI_STRINGS.exportPanel.changeFolderBtn;
    lblExportDest.textContent = state.selectedOutputDir;
    lblExportDest.title = state.selectedOutputDir;
  } else {
    btnChooseOutput.textContent = UI_STRINGS.exportPanel.chooseFolderBtn;
    lblExportDest.textContent = UI_STRINGS.exportPanel.defaultTempFolder;
    lblExportDest.title = UI_STRINGS.exportPanel.defaultTempFolder;
  }
}

function updateExportInspectorVisibility(): void {
  const format = selFormat.value as "mp4" | "mov";
  if (format === "mp4") {
    crfGroup.classList.remove("hidden");
    inpCrf.disabled = false;
    proresInfoBox.classList.add("hidden");
  } else {
    crfGroup.classList.add("hidden");
    inpCrf.disabled = true;
    proresInfoBox.classList.remove("hidden");
  }
  renderOutputDirectorySelection();
  lblExportValidation.textContent = "";
  syncExportReadyState();
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderAssetTreeNodes(container: HTMLElement, nodes: AssetTreeNode[], depth = 0): void {
  for (const node of nodes) {
    const wrap = document.createElement("div");
    wrap.className = "tree-node";

    const row = document.createElement("div");
    row.className = "tree-row";
    row.style.paddingLeft = `${4 + depth * 12}px`;
    row.title = node.diagnosticMessage ? `${node.relativePath}\n${node.diagnosticMessage}` : node.relativePath;

    const label = document.createElement("span");
    label.className = "tree-label";
    label.textContent = node.kind === "directory" ? `▸ ${node.name}/` : node.name;

    const meta = document.createElement("span");
    meta.className = "tree-meta";

    if (node.kind === "file") {
      if (node.sizeBytes !== undefined) {
        const sizeSpan = document.createElement("span");
        sizeSpan.style.color = "var(--text-dim)";
        sizeSpan.textContent = `${node.extension ? node.extension.slice(1).toUpperCase() + " " : ""}${formatBytes(node.sizeBytes)}`;
        meta.appendChild(sizeSpan);
      }
      if (node.validationStatus) {
        const pill = document.createElement("span");
        pill.className = `pill pill-${node.validationStatus}`;
        pill.textContent = node.validationStatus;
        meta.appendChild(pill);
      }
    }

    row.appendChild(label);
    row.appendChild(meta);
    wrap.appendChild(row);

    if (
      node.diagnosticMessage &&
      (node.validationStatus === "missing" ||
        node.validationStatus === "blocked" ||
        node.validationStatus === "unsupported" ||
        node.validationStatus === "ignored")
    ) {
      const diag = document.createElement("div");
      diag.className =
        node.validationStatus === "unsupported" || node.validationStatus === "ignored"
          ? "text-warn"
          : "text-err";
      diag.style.paddingLeft = `${10 + depth * 12}px`;
      diag.style.fontSize = "10px";
      diag.textContent = node.diagnosticMessage;
      wrap.appendChild(diag);
    }

    if (node.kind === "directory" && node.children && node.children.length > 0) {
      renderAssetTreeNodes(wrap, node.children, depth + 1);
    }
    container.appendChild(wrap);
  }
}

const CATEGORY_LABELS: Record<DiagnosticCategory, string> = {
  PERSISTENT: UI_STRINGS.analyzer.filterPersistent,
  TRANSIENT: UI_STRINGS.analyzer.filterTransient,
  TIMELINE_CONTROLLED: UI_STRINGS.analyzer.filterTimeline,
  MEDIA: UI_STRINGS.analyzer.filterMedia,
  WARNING_AMBIGUOUS: UI_STRINGS.analyzer.filterWarning,
};

function closeCodeDiffDrawer(): void {
  state.pendingDiff = null;
  state.pendingDependencyDiff = null;
  codeDiffDrawer.classList.add("hidden");
  diffLinesView.innerHTML = "";
  lblDiffApplyStatus.textContent = "";
}

const UX_STATE_LABELS = UI_STRINGS.deps.uxStateLabels;

const READINESS_LABELS = UI_STRINGS.deps.readinessLabels;

function openDependencyCodeDiff(
  diff: DiagnosticCodeDiffPreview,
  mode: "resolve" | "user_package",
  compositionId: string
): void {
  state.pendingDiff = null;
  state.pendingDependencyDiff = { mode, proposalId: diff.proposalId, compositionId };
  lblDiffTargetFile.textContent = diff.targetFile;
  lblDiffTitle.textContent = diff.title;
  lblDiffHashNote.textContent = UI_STRINGS.analyzer.hashNoteDep(diff.expectedBeforeSha256.slice(0, 12));
  lblDiffApplyStatus.textContent = "";
  diffLinesView.innerHTML = "";
  for (const line of diff.diffText.split(/\r?\n/)) {
    const lineDiv = document.createElement("div");
    if (line.startsWith("+ ")) lineDiv.className = "diff-line-add";
    else if (line.startsWith("- ")) lineDiv.className = "diff-line-del";
    else if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("@@")) lineDiv.className = "diff-line-hdr";
    lineDiv.textContent = line;
    diffLinesView.appendChild(lineDiv);
  }
  btnConfirmApplyDiff.disabled = false;
  setLeftCollapsed(false);
  codeDiffDrawer.classList.remove("hidden");
  renderDependencyStatus(state.dependencyStatus);
  try {
    codeDiffDrawer.scrollIntoView({ behavior: "smooth", block: "nearest" });
    btnConfirmApplyDiff.focus({ preventScroll: true });
  } catch {
    // Ignore focus/scroll errors in headless tests
  }
}

const PARITY_STAGE_LABELS = UI_STRINGS.deps.parityStageLabels;

function updateDependencyWorkflowGuide(status: CompositionDependencyStatus | null): void {
  if (!status) {
    depWorkflowBanner.className = "dep-guide-box hidden";
    depProgressBar.classList.add("hidden");
    depWorkflowActions.classList.add("hidden");
    return;
  }

  const compId = status.compositionId;
  const setGuide = (
    tone: "info" | "warn" | "ok" | "err",
    title: string,
    body: string,
    options: { showProgress?: boolean; showReviewJump?: boolean } = {}
  ): void => {
    depWorkflowBanner.className = `dep-guide-box ${tone}`;
    lblDepWorkflowTitle.textContent = title;
    lblDepWorkflowBody.textContent = body;
    depProgressBar.classList.toggle("hidden", !options.showProgress);
    depWorkflowActions.classList.toggle("hidden", !options.showReviewJump);
  };

  if (state.parityRunInFlight) {
    const pEv = state.parityProgressState && state.parityProgressState.compositionId === compId ? state.parityProgressState : null;
    const stageText = pEv ? (PARITY_STAGE_LABELS[pEv.stage] ?? pEv.stage) : PARITY_STAGE_LABELS.preparing;
    setGuide(
      "info",
      UI_STRINGS.deps.stepTitles.parityRunning(stageText),
      pEv?.message ?? UI_STRINGS.deps.stepBodies.parityDefault,
      { showProgress: true }
    );
    return;
  }

  if (state.depResolveBusyLabel) {
    setGuide(
      "info",
      UI_STRINGS.deps.stepTitles.resolving,
      state.depResolveBusyLabel,
      { showProgress: true }
    );
    return;
  }

  if (state.pendingConsent && state.pendingConsent.compositionId === compId) {
    const cr = state.pendingConsent.consent;
    setGuide(
      "warn",
      UI_STRINGS.deps.stepTitles.consentRequired,
      UI_STRINGS.deps.stepBodies.consentDetail(cr)
    );
    return;
  }

  if (state.pendingDependencyDiff && state.pendingDependencyDiff.compositionId === compId) {
    setGuide(
      "info",
      UI_STRINGS.deps.stepTitles.readyForReview,
      UI_STRINGS.deps.stepBodies.readyForReview,
      { showReviewJump: true }
    );
    return;
  }

  if (state.depActionError && state.depActionError.compositionId === compId) {
    setGuide(
      "err",
      UI_STRINGS.deps.stepTitles.actionFailed,
      UI_STRINGS.deps.stepBodies.actionFailed(
        state.depActionError.message,
        state.depActionError.pkgLabel
      )
    );
    return;
  }

  if (status.lastParityError && status.renderReadiness !== "render_ready") {
    setGuide(
      "err",
      UI_STRINGS.deps.stepTitles.parityFailed,
      UI_STRINGS.deps.stepBodies.parityFailed(status.lastParityError)
    );
    return;
  }

  if (state.depAppliedFeedback && state.depAppliedFeedback.compositionId === compId && status.scan.blockers.length === 0) {
    setGuide(
      "ok",
      UI_STRINGS.deps.stepTitles.appliedSuccess,
      state.depAppliedFeedback.message
    );
    return;
  }

  if (status.candidateActions.length > 0) {
    const primaryAction = status.candidateActions[0];
    if (primaryAction.resolutionChannel === "bundled_catalog") {
      setGuide(
        "warn",
        UI_STRINGS.deps.stepTitles.step1Detected,
        UI_STRINGS.deps.stepBodies.step1Bundled(primaryAction.packageName, primaryAction.resolvedVersion ?? "?")
      );
      return;
    }
    if (primaryAction.resolutionChannel === "main_cache") {
      setGuide(
        "warn",
        UI_STRINGS.deps.stepTitles.step1Cache,
        UI_STRINGS.deps.stepBodies.step1Cache(primaryAction.packageName, primaryAction.resolvedVersion ?? "?")
      );
      return;
    }
    if (primaryAction.resolutionChannel === "on_demand_allowlist") {
      setGuide(
        "warn",
        UI_STRINGS.deps.stepTitles.step1OnDemand,
        UI_STRINGS.deps.stepBodies.step1OnDemand(
          primaryAction.packageName,
          primaryAction.resolvedVersion ?? "?",
          primaryAction.consentHost ?? "CDN terkurasi"
        )
      );
      return;
    }
    if (primaryAction.resolutionChannel === "user_package_only") {
      setGuide(
        "warn",
        UI_STRINGS.deps.stepTitles.step1Deferred,
        UI_STRINGS.deps.stepBodies.step1Deferred(primaryAction.packageName)
      );
      return;
    }
    setGuide(
      "err",
      UI_STRINGS.deps.stepTitles.blockedRef,
      UI_STRINGS.deps.stepBodies.blockedRef
    );
    return;
  }

  if (status.renderReadiness === "unsupported_for_export") {
    setGuide(
      "err",
      UI_STRINGS.deps.stepTitles.unsupportedExport,
      status.parityNote || UI_STRINGS.deps.parityNotes.pixiEsmUnsupported
    );
    return;
  }

  if (status.renderReadiness === "preview_available_export_not_verified") {
    setGuide(
      "warn",
      UI_STRINGS.deps.stepTitles.verifyParityRequired,
      UI_STRINGS.deps.stepBodies.verifyParityPrompt
    );
    return;
  }

  if (status.renderReadiness === "render_ready") {
    setGuide(
      "ok",
      UI_STRINGS.deps.stepTitles.renderReadyOffline,
      UI_STRINGS.deps.stepBodies.renderReadyPrompt
    );
    return;
  }

  depWorkflowBanner.className = "dep-guide-box hidden";
}

function updateDependencyTabBadge(status: CompositionDependencyStatus | null): void {
  if (!status) {
    badgeLeftDeps.textContent = "";
    badgeLeftDeps.className = "tab-badge";
    return;
  }
  const hasExtPending = (state.externalConsentState?.pendingCandidates.length ?? 0) > 0;
  if (status.renderReadiness === "unsupported_for_export" || status.renderReadiness === "blocked") {
    badgeLeftDeps.textContent = "!";
    badgeLeftDeps.className = "tab-badge attn-err";
  } else if (
    status.renderReadiness === "preview_available_export_not_verified" ||
    hasExtPending ||
    status.uxStates.includes("on_demand_download_requires_approval") ||
    status.uxStates.includes("bundled_catalog_available")
  ) {
    badgeLeftDeps.textContent = "!";
    badgeLeftDeps.className = "tab-badge attn-warn";
  } else if (status.scan.findings.length > 0 || (status.lockFile?.dependencies.length ?? 0) > 0) {
    badgeLeftDeps.textContent = "✓";
    badgeLeftDeps.className = "tab-badge attn-ok";
  } else {
    badgeLeftDeps.textContent = "";
    badgeLeftDeps.className = "tab-badge";
  }
}

function renderDependencyStatus(status: CompositionDependencyStatus | null): void {
  state.dependencyStatus = status;
  updateDependencyTabBadge(status);
  if (!status) {
    depRenderReadinessBadge.textContent = "-";
    depRenderReadinessBadge.className = "pill";
    depPrimaryStateBadge.textContent = "-";
    depQuotaInfo.textContent = UI_STRINGS.deps.quotaInitial;
    depParityNote.textContent = "";
    depPromotionBanner.classList.add("hidden");
    depConsentBox.classList.add("hidden");
    updateDependencyWorkflowGuide(null);
    btnAttachLocalPackage.disabled = true;
    btnVerifyExportParity.classList.add("hidden");
    btnVerifyExportParity.disabled = true;
    btnRefreshDeps.disabled = true;
    listDependencies.innerHTML = UI_STRINGS.deps.noDepsScanned;
    listDepLockFiles.innerHTML = UI_STRINGS.deps.noLockedPackages;
    return;
  }

  const readiness = READINESS_LABELS[status.renderReadiness] ?? { text: status.renderReadiness, pillClass: "pill" };
  depRenderReadinessBadge.textContent = readiness.text;
  depRenderReadinessBadge.className = readiness.pillClass;
  depPrimaryStateBadge.textContent = UX_STATE_LABELS[status.primaryUxState] ?? status.primaryUxState;
  depQuotaInfo.textContent = UI_STRINGS.deps.quotaFormat(
    status.quotaFilesUsed,
    status.quotaFilesMax,
    formatBytes(status.quotaBytesUsed),
    formatBytes(status.quotaBytesMax)
  );
  depParityNote.textContent = status.lastParityError
    ? UI_STRINGS.deps.parityNotes.parityFailedPrefix(status.lastParityError)
    : status.parityNote;

  const hasPromoPrompt = status.uxStates.includes("original_file_resolve_requires_promotion");
  depPromotionBanner.classList.toggle("hidden", !hasPromoPrompt);

  const compId = status.compositionId;
  btnRefreshDeps.disabled = state.parityRunInFlight;
  btnAttachLocalPackage.disabled = status.isRenderLocked || state.parityRunInFlight;
  const needsParityVerification = status.renderReadiness === "preview_available_export_not_verified";
  btnVerifyExportParity.classList.toggle("hidden", !needsParityVerification);
  btnVerifyExportParity.disabled = !needsParityVerification || status.isRenderLocked || state.parityRunInFlight;
  btnVerifyExportParity.textContent = state.parityRunInFlight
    ? UI_STRINGS.deps.verifyParityBusyBtn
    : UI_STRINGS.deps.verifyParityBtn;

  if (status.isRenderLocked) {
    depPrimaryStateBadge.textContent = UI_STRINGS.deps.activeQueueLock;
  }

  if (state.pendingConsent && state.pendingConsent.compositionId === compId) {
    const cr = state.pendingConsent.consent;
    lblDepConsentText.textContent = UI_STRINGS.deps.stepBodies.consentDetailBox({
      reason: cr.reason,
      packageName: cr.packageName,
      version: cr.version,
      sizeStr: formatBytes(cr.totalBytes),
      fileCount: cr.fileCount,
      license: cr.license,
      sourceHost: cr.sourceHost,
    });
    depConsentBox.classList.remove("hidden");
  } else {
    depConsentBox.classList.add("hidden");
  }

  updateDependencyWorkflowGuide(status);

  listDependencies.innerHTML = "";
  const cspOverrideWarnings = status.scan.warnings.filter(
    (w) => w.code === "AUTHOR_CSP_META_OVERRIDDEN"
  );
  const actionableOrNotable = status.scan.findings.filter(
    (f) =>
      f.isExternal ||
      f.classification === "local_fetch_asset" ||
      f.isCspHazard ||
      f.classification === "unresolved_dynamic"
  );
  if (actionableOrNotable.length === 0 && cspOverrideWarnings.length === 0) {
    listDependencies.textContent = UI_STRINGS.deps.pureOfflineComposition;
  } else {
    for (const cw of cspOverrideWarnings) {
      const warnRow = document.createElement("div");
      warnRow.className = "log-row text-warn";
      warnRow.style.marginBottom = "4px";
      warnRow.textContent = `[${cw.code}] ${cw.message}`;
      listDependencies.appendChild(warnRow);
    }
    for (const f of actionableOrNotable) {
      const row = document.createElement("div");
      row.className = "log-row";
      row.style.marginBottom = "4px";
      const header = document.createElement("div");
      header.textContent = `[${f.classification}] ${f.rawSpecifier}`;
      header.className =
        f.classification === "local_fetch_asset"
          ? "text-ok"
          : f.classification === "deferred_gsap" || f.isCspHazard
            ? "text-warn"
            : f.isExternal
              ? "text-err"
              : "";
      row.appendChild(header);

      const action = status.candidateActions.find((a) => a.findingId === f.id);
      if (action || f.message) {
        const subDesc = document.createElement("div");
        subDesc.style.fontSize = "10px";
        subDesc.style.color = "var(--text-muted)";
        subDesc.style.marginTop = "2px";
        if (action?.resolutionChannel === "bundled_catalog") {
          subDesc.textContent = UI_STRINGS.deps.findingSourceBundled(action.packageName, action.resolvedVersion);
        } else if (action?.resolutionChannel === "main_cache") {
          subDesc.textContent = UI_STRINGS.deps.findingSourceCache(action.packageName, action.resolvedVersion);
        } else if (action?.resolutionChannel === "on_demand_allowlist") {
          subDesc.textContent = UI_STRINGS.deps.findingSourceOnDemand(action.consentHost ?? "CDN");
        } else if (action?.resolutionChannel === "user_package_only") {
          subDesc.textContent = UI_STRINGS.deps.findingSourceUserPkg;
        } else {
          subDesc.textContent = f.message;
        }
        row.appendChild(subDesc);
      }

      if (action && action.resolutionChannel !== "blocked") {
        const btn = document.createElement("button");
        btn.style.marginTop = "3px";
        btn.style.padding = "2px 7px";
        btn.style.fontSize = "10px";
        btn.disabled = status.isRenderLocked || Boolean(state.depResolveBusyLabel) || state.parityRunInFlight;
        if (action.resolutionChannel === "bundled_catalog") {
          btn.textContent = UI_STRINGS.deps.resolveOfflineBtn(action.packageName, action.resolvedVersion);
          btn.className = "primary";
          btn.addEventListener("click", () => {
            void triggerPreviewDependencyResolve(compId, f.id, false);
          });
        } else if (action.resolutionChannel === "main_cache") {
          btn.textContent = UI_STRINGS.deps.resolveCacheBtn(action.packageName, action.resolvedVersion);
          btn.className = "primary";
          btn.addEventListener("click", () => {
            void triggerPreviewDependencyResolve(compId, f.id, false);
          });
        } else if (action.resolutionChannel === "on_demand_allowlist") {
          btn.textContent = UI_STRINGS.deps.downloadCuratedBtn(action.packageName, action.resolvedVersion);
          btn.addEventListener("click", () => {
            void triggerPreviewDependencyResolve(compId, f.id, false);
          });
        } else if (action.resolutionChannel === "user_package_only") {
          btn.textContent =
            action.packageName === "gsap"
              ? UI_STRINGS.deps.attachGsapBtn
              : UI_STRINGS.deps.attachCustomPkgBtn(action.packageName);
          btn.addEventListener("click", () => {
            void triggerAttachUserPackage(compId, action.packageName === "custom-package" ? undefined : action.packageName);
          });
        }
        row.appendChild(btn);
      }
      listDependencies.appendChild(row);
    }
  }

  listDepLockFiles.innerHTML = "";
  if (!status.lockFile || status.lockFile.dependencies.length === 0) {
    listDepLockFiles.textContent = UI_STRINGS.deps.noLockedPackages;
  } else {
    for (const d of status.lockFile.dependencies) {
      const row = document.createElement("div");
      row.className = "text-ok";
      row.textContent = UI_STRINGS.deps.lockedPackageRow(
        d.packageName,
        d.version,
        d.sourceKind,
        d.license,
        d.files.length
      );
      listDepLockFiles.appendChild(row);
    }
  }
}

async function refreshActiveDependencyStatus(): Promise<void> {
  if (state.isDisposed) return;
  const compId = state.workspace?.activeCompositionId ?? state.session?.compositionId;
  if (!compId) {
    state.externalConsentState = null;
    renderExternalSnapshotBox(null);
    renderDependencyStatus(null);
    return;
  }
  try {
    const [status, extState] = await Promise.all([
      window.mfStudio.getDependencyStatus(compId),
      window.mfStudio.getExternalConsentState(compId).catch(() => null),
    ]);
    if (!state.isDisposed) {
      state.externalConsentState = extState;
      renderExternalSnapshotBox(extState);
      renderDependencyStatus(status);
      const needsAttn =
        Boolean(extState && extState.pendingCandidates.length > 0) ||
        Boolean(
          status &&
            (status.renderReadiness === "unsupported_for_export" ||
              status.renderReadiness === "blocked" ||
              status.renderReadiness === "preview_available_export_not_verified" ||
              status.uxStates.includes("on_demand_download_requires_approval") ||
              status.uxStates.includes("original_file_resolve_requires_promotion"))
        );
      if (needsAttn) {
        setLeftCollapsed(false);
        setLeftTab("deps");
      }
    }
  } catch {
    // Ignore benign IPC teardown errors when window/controllers are disposing
  }
}

function formatExternalHostLabels(
  candidates: ExternalConsentState["pendingCandidates"]
): string {
  return candidates
    .map((c) => `${c.hostname} [${c.resourceTypes.join(", ")}]`)
    .join(", ");
}

function renderExternalSnapshotBox(extState: ExternalConsentState | null): void {
  const projectPendingCount = extState?.projectPendingCompositionsCount ?? 0;
  const projectCandidates = extState?.projectPendingCandidates ?? [];
  const pending = extState?.pendingCandidates ?? [];

  if (
    !extState ||
    (pending.length === 0 &&
      projectPendingCount === 0 &&
      extState.allowlist.length === 0 &&
      !extState.hasSnapshotLock)
  ) {
    extSnapshotConsentBox.classList.add("hidden");
    return;
  }

  extSnapshotConsentBox.classList.remove("hidden");
  const isBusy = Boolean(state.depResolveBusyLabel) || state.parityRunInFlight;
  const showBatchAll =
    projectPendingCount > 1 || (projectPendingCount === 1 && pending.length === 0 && projectCandidates.length > 0);

  if (showBatchAll) {
    const batchCands = projectCandidates.length > 0 ? projectCandidates : pending;
    lblExtSnapshotSummary.textContent = UI_STRINGS.deps.externalSnapshot.pendingProjectLine(
      projectPendingCount,
      batchCands.length,
      formatExternalHostLabels(batchCands)
    );
    btnApproveAllExternalSnapshots.textContent =
      UI_STRINGS.deps.externalSnapshot.approveAllBtn(projectPendingCount);
    btnApproveAllExternalSnapshots.classList.remove("hidden");
    btnApproveAllExternalSnapshots.disabled = isBusy;

    if (pending.length > 0) {
      btnApproveExternalSnapshots.classList.remove("hidden", "primary");
      btnApproveExternalSnapshots.disabled = isBusy;
    } else {
      btnApproveExternalSnapshots.classList.add("hidden");
    }
  } else if (pending.length > 0) {
    lblExtSnapshotSummary.textContent = UI_STRINGS.deps.externalSnapshot.pendingLine(
      pending.length,
      formatExternalHostLabels(pending)
    );
    btnApproveAllExternalSnapshots.classList.add("hidden");
    btnApproveExternalSnapshots.classList.remove("hidden");
    btnApproveExternalSnapshots.classList.add("primary");
    btnApproveExternalSnapshots.disabled = isBusy;
  } else {
    const allowHosts = extState.allowlist
      .map((a) => `${a.hostname} [${a.allowedResourceTypes.join(", ")}]`)
      .join(", ");
    lblExtSnapshotSummary.textContent = UI_STRINGS.deps.externalSnapshot.activeLine(
      extState.snapshotCount,
      allowHosts
    );
    btnApproveAllExternalSnapshots.classList.add("hidden");
    btnApproveExternalSnapshots.classList.add("hidden");
  }

  if (extState.missingAcaoWithCanvasCount > 0) {
    lblExtSnapshotTaintWarn.textContent = UI_STRINGS.deps.externalSnapshot.taintWarnLine(
      extState.missingAcaoWithCanvasCount
    );
    lblExtSnapshotTaintWarn.classList.remove("hidden");
  } else {
    lblExtSnapshotTaintWarn.classList.add("hidden");
  }

  if (extState.allowlist.length > 0) {
    btnRevokeExternalAllowlist.classList.remove("hidden");
  } else {
    btnRevokeExternalAllowlist.classList.add("hidden");
  }
}

async function triggerPreviewDependencyResolve(
  compositionId: string,
  findingId: string,
  userApproved: boolean
): Promise<void> {
  const actionInfo = state.dependencyStatus?.candidateActions.find((a) => a.findingId === findingId);
  const pkgLabel = actionInfo
    ? `${actionInfo.packageName}${actionInfo.resolvedVersion ? ` ${actionInfo.resolvedVersion}` : ""}`
    : "dependency";
  state.depActionError = null;
  state.depAppliedFeedback = null;
  state.depResolveBusyLabel = userApproved
    ? UI_STRINGS.deps.stepBodies.resolvingApproved(pkgLabel)
    : UI_STRINGS.deps.stepBodies.resolvingDefault(pkgLabel);
  renderDependencyStatus(state.dependencyStatus);

  try {
    const res = await window.mfStudio.previewDependencyResolution(compositionId, findingId, userApproved);
    state.depResolveBusyLabel = null;
    if (res.consentRequired && res.consentRequest) {
      state.pendingConsent = { compositionId, consent: res.consentRequest };
      renderDependencyStatus(res.dependencyStatus ?? state.dependencyStatus);
      return;
    }
    state.pendingConsent = null;
    if (!res.ok || !res.preview) {
      const errText = res.error ?? UI_STRINGS.analyzer.diffPreviewFailed;
      state.depActionError = { compositionId, message: errText, pkgLabel };
      renderDependencyStatus(res.dependencyStatus ?? state.dependencyStatus);
      lblDiffApplyStatus.textContent = errText;
      lblDiffApplyStatus.className = "mono text-err";
      codeDiffDrawer.classList.remove("hidden");
      btnConfirmApplyDiff.disabled = true;
      return;
    }
    state.depActionError = null;
    state.dependencyStatus = res.dependencyStatus ?? state.dependencyStatus;
    openDependencyCodeDiff(res.preview, "resolve", compositionId);
  } catch (err: unknown) {
    state.depResolveBusyLabel = null;
    const errText = err instanceof Error ? err.message : String(err);
    state.depActionError = { compositionId, message: errText, pkgLabel };
    renderDependencyStatus(state.dependencyStatus);
  }
}

async function triggerAttachUserPackage(compositionId: string, targetPackageName?: string): Promise<void> {
  state.depActionError = null;
  state.depAppliedFeedback = null;
  const res = await window.mfStudio.attachUserPackageDialog(compositionId, targetPackageName);
  if (res.canceled) return;
  if (!res.ok || !res.preview) {
    const errText = res.error ?? UI_STRINGS.analyzer.attachPkgFailed;
    state.depActionError = {
      compositionId,
      message: errText,
      pkgLabel: targetPackageName ?? "Local Package",
    };
    renderDependencyStatus(res.dependencyStatus ?? state.dependencyStatus);
    lblDiffApplyStatus.textContent = errText;
    lblDiffApplyStatus.className = "mono text-err";
    codeDiffDrawer.classList.remove("hidden");
    btnConfirmApplyDiff.disabled = true;
    return;
  }
  state.dependencyStatus = res.dependencyStatus ?? state.dependencyStatus;
  openDependencyCodeDiff(res.preview, "user_package", compositionId);
}

function renderSelectedDiagnosticDetail(diag: CompositionDiagnostic | null): void {
  if (!diag) {
    diagDetailBox.classList.add("hidden");
    diagInspectTelemetry.textContent = "";
    return;
  }
  diagDetailBox.classList.remove("hidden");
  diagDetailTarget.textContent = diag.elementIdentifier;
  diagDetailLoc.textContent = diag.sourceLocation
    ? `${diag.sourceLocation.file}:${diag.sourceLocation.line}`
    : UI_STRINGS.leftPanel.inspUnknown;
  diagDetailConf.textContent = `${diag.confidence.toUpperCase()} · ${diag.severity.toUpperCase()}`;
  diagDetailConf.className = `kv-val conf-${diag.confidence}`;
  diagDetailReason.textContent = diag.reason;

  diagDetailEvidence.innerHTML = "";
  for (const ev of diag.evidence) {
    const row = document.createElement("div");
    row.textContent = `• ${ev}`;
    diagDetailEvidence.appendChild(row);
  }

  if (diag.canAutoFix && diag.fixCandidateAvailable) {
    diagDetailNoFixNote.textContent = UI_STRINGS.analyzer.noFixHighConfidenceReady;
    diagDetailNoFixNote.className = "text-ok";
  } else {
    diagDetailNoFixNote.textContent = diag.noAutoFixReason ?? UI_STRINGS.analyzer.noFixManualFallback;
    diagDetailNoFixNote.className = diag.severity === "info" ? "" : "text-warn";
  }

  diagInspectTelemetry.textContent = "";
  const canInspectInLivePreview = Boolean(state.session && diag.inspectSelector);
  btnInspectDiagTarget.disabled = !canInspectInLivePreview;
  btnInspectDiagTarget.title = canInspectInLivePreview
    ? UI_STRINGS.analyzer.inspectElementTitle(diag.inspectSelector ?? "")
    : UI_STRINGS.analyzer.inspectElementDisabledTitle;

  const canDiff = Boolean(
    state.session &&
      state.session.sourceMode === "working_copy" &&
      diag.canAutoFix &&
      diag.fixCandidateAvailable
  );
  btnPreviewDiagDiff.disabled = !canDiff;
}

function renderAnalysisReport(report: CompositionAnalysisReport | null): void {
  state.analysis = report;
  closeCodeDiffDrawer();

  if (!report) {
    state.selectedDiagId = null;
    inspDiagTotal.textContent = "0";
    badgeLeftAnalyzer.textContent = "";
    badgeLeftAnalyzer.className = "tab-badge";
    cntCatALL.textContent = "0";
    cntCatPERSISTENT.textContent = "0";
    cntCatTRANSIENT.textContent = "0";
    cntCatTIMELINE_CONTROLLED.textContent = "0";
    cntCatMEDIA.textContent = "0";
    cntCatWARNING_AMBIGUOUS.textContent = "0";
    listDiagnostics.innerHTML = "";
    listDiagnostics.textContent = UI_STRINGS.analyzer.noAnalysisRun;
    renderSelectedDiagnosticDetail(null);
    return;
  }

  const c = report.summary.countsByCategory;
  inspDiagTotal.textContent = String(report.summary.total);
  badgeLeftAnalyzer.textContent = report.summary.total > 0 ? String(report.summary.total) : "";
  badgeLeftAnalyzer.className =
    (c.WARNING_AMBIGUOUS ?? 0) > 0
      ? "tab-badge attn-warn"
      : report.summary.total > 0
        ? "tab-badge attn-info"
        : "tab-badge";
  cntCatALL.textContent = String(report.summary.total);
  cntCatPERSISTENT.textContent = String(c.PERSISTENT ?? 0);
  cntCatTRANSIENT.textContent = String(c.TRANSIENT ?? 0);
  cntCatTIMELINE_CONTROLLED.textContent = String(c.TIMELINE_CONTROLLED ?? 0);
  cntCatMEDIA.textContent = String(c.MEDIA ?? 0);
  cntCatWARNING_AMBIGUOUS.textContent = String(c.WARNING_AMBIGUOUS ?? 0);

  const visible =
    state.activeDiagFilter === "ALL"
      ? report.diagnostics
      : report.diagnostics.filter((d) => d.category === state.activeDiagFilter);

  if (visible.length > 0 && (!state.selectedDiagId || !visible.some((d) => d.id === state.selectedDiagId))) {
    state.selectedDiagId = visible[0].id;
  } else if (visible.length === 0) {
    state.selectedDiagId = null;
  }

  listDiagnostics.innerHTML = "";
  if (visible.length === 0) {
    listDiagnostics.textContent = UI_STRINGS.analyzer.noMatchingDiag;
    renderSelectedDiagnosticDetail(null);
    return;
  }

  for (const d of visible) {
    const item = document.createElement("div");
    item.className = `diag-item${d.id === state.selectedDiagId ? " selected" : ""}`;
    item.dataset.diagId = d.id;

    const head = document.createElement("div");
    head.className = "diag-head";

    const catPill = document.createElement("span");
    catPill.className = `pill pill-${d.category}`;
    catPill.textContent = CATEGORY_LABELS[d.category];

    const badges = document.createElement("span");
    badges.style.display = "flex";
    badges.style.gap = "4px";
    badges.style.alignItems = "center";

    const confPill = document.createElement("span");
    confPill.className = `conf-badge conf-${d.confidence}`;
    confPill.textContent = d.confidence;
    badges.appendChild(confPill);

    const fixBadge = document.createElement("span");
    fixBadge.className = "conf-badge";
    fixBadge.textContent = d.canAutoFix
      ? UI_STRINGS.analyzer.fixBadgeReady
      : UI_STRINGS.analyzer.fixBadgeManual;
    fixBadge.style.color = d.canAutoFix ? "var(--accent)" : "var(--text-dim)";
    badges.appendChild(fixBadge);

    head.appendChild(catPill);
    head.appendChild(badges);

    const title = document.createElement("div");
    title.className = "mono";
    title.style.fontSize = "11px";
    title.textContent = `${d.elementIdentifier}${d.sourceLocation ? ` (${d.sourceLocation.file}:${d.sourceLocation.line})` : ""}`;

    item.appendChild(head);
    item.appendChild(title);

    item.addEventListener("click", () => {
      state.selectedDiagId = d.id;
      for (const elItem of Array.from(listDiagnostics.children)) {
        elItem.classList.toggle("selected", (elItem as HTMLElement).dataset.diagId === d.id);
      }
      renderSelectedDiagnosticDetail(d);
    });

    listDiagnostics.appendChild(item);
  }

  const selected = visible.find((d) => d.id === state.selectedDiagId) ?? null;
  renderSelectedDiagnosticDetail(selected);
}

let pendingImportIdState: string | null = null;
let switchingCompositionInFlight = false;

function renderBatchImportReport(report: BatchImportItemResult[], errorSummary?: string): void {
  if (!report || report.length === 0) {
    if (!errorSummary) return;
  }
  const importedCount = report.filter((r) => r.ok).length;
  const total = Math.max(report.length, 1);
  lblBatchProgressCount.textContent = `${importedCount} / ${report.length}`;
  batchProgressFill.style.width = `${Math.round((importedCount / total) * 100)}%`;
  const hasIssues = Boolean(errorSummary) || report.some((r) => !r.ok);
  lblBatchCurrentLabel.textContent = hasIssues
    ? UI_STRINGS.leftPanel.batchFinishedWithIssues(importedCount, report.length)
    : UI_STRINGS.leftPanel.batchFinishedSuccess(importedCount, report.length);

  listBatchReport.innerHTML = "";
  for (const item of report) {
    const row = document.createElement("div");
    row.className = "log-row";
    const statusClass = item.ok ? "text-ok" : item.status === "quota_exceeded" ? "text-warn" : "text-err";
    const head = document.createElement("div");
    head.className = statusClass;
    head.textContent = `[${item.status.toUpperCase()}] ${item.title ?? item.candidateRelPath}`;
    row.appendChild(head);
    if (item.errorMessage) {
      const msg = document.createElement("div");
      msg.style.color = "var(--text-muted)";
      msg.textContent = item.errorMessage;
      row.appendChild(msg);
    }
    listBatchReport.appendChild(row);
  }
  setLeftCollapsed(false);
  setLeftTab("project");
  batchProgressDrawer.classList.remove("hidden");
}

function renderEntryCandidateChecklist(details: HtmlCandidateEntry[], isAddToProject: boolean): void {
  state.pendingCandidates = details;
  listEntryCandidates.innerHTML = "";
  lblEntryPickerTitle.textContent = isAddToProject
    ? UI_STRINGS.leftPanel.entryPickerAddTitle
    : UI_STRINGS.leftPanel.entryPickerTitle;
  lblEntryPickerHint.textContent = UI_STRINGS.leftPanel.entryPickerFoundCount(details.length);

  for (const cand of details) {
    const row = document.createElement("label");
    row.className = "cand-row";
    row.style.cursor = "pointer";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.dataset.candidateRel = cand.relPath;
    cb.checked = cand.defaultSelected;
    cb.style.marginTop = "2px";

    const body = document.createElement("div");
    body.style.flex = "1";
    body.style.minWidth = "0";

    const top = document.createElement("div");
    top.style.display = "flex";
    top.style.justifyContent = "space-between";
    top.style.gap = "4px";
    top.style.alignItems = "center";

    const pathSpan = document.createElement("span");
    pathSpan.className = "mono tree-label";
    pathSpan.title = cand.relPath;
    pathSpan.textContent = cand.relPath;

    const badge = document.createElement("span");
    if (!cand.preflightOk && cand.needsDependencyResolution) {
      badge.className = "pill pill-unsupported";
      badge.textContent = "PERLU RESOLVE";
    } else if (!cand.preflightOk) {
      badge.className = "pill pill-blocked";
      badge.textContent = "DIBLOKIR";
    } else if (cand.classification === "standalone") {
      badge.className = "pill pill-verified";
      badge.textContent = "STANDALONE";
    } else {
      badge.className = "pill pill-unsupported";
      badge.textContent = "REVIEW";
    }

    top.appendChild(pathSpan);
    top.appendChild(badge);
    body.appendChild(top);

    const metaParts: string[] = [];
    if (cand.width && cand.height) metaParts.push(`${cand.width}x${cand.height}`);
    if (cand.durationSec !== null) metaParts.push(`${cand.durationSec.toFixed(1)}s`);
    if (cand.fps) metaParts.push(formatFpsLabel(cand.fps));
    if (metaParts.length > 0) {
      const metaLine = document.createElement("div");
      metaLine.className = "mono";
      metaLine.style.fontSize = "10px";
      metaLine.style.color = "var(--text-dim)";
      metaLine.textContent = metaParts.join(" · ");
      body.appendChild(metaLine);
    }

    if (cand.reason) {
      const reasonLine = document.createElement("div");
      reasonLine.className = cand.preflightOk ? "text-warn" : "text-err";
      reasonLine.style.fontSize = "10px";
      reasonLine.textContent = cand.reason;
      body.appendChild(reasonLine);
    }

    row.appendChild(cb);
    row.appendChild(body);
    listEntryCandidates.appendChild(row);
  }
  setLeftCollapsed(false);
  setLeftTab("project");
  entryPickerDrawer.classList.remove("hidden");
}

async function switchToWorkspaceComposition(compositionId: string): Promise<void> {
  if (switchingCompositionInFlight) return;
  if (
    state.workspace?.activeCompositionId === compositionId &&
    (state.session?.compositionId === compositionId || state.session === null)
  ) {
    return;
  }
  switchingCompositionInFlight = true;
  try {
    closeCodeDiffDrawer();
    const res = await window.mfStudio.switchActiveComposition(compositionId);
    if (!res.ok) {
      lblExportValidation.textContent = res.error ?? UI_STRINGS.leftPanel.compSwitchFailed;
      return;
    }
    const nextWs = res.workspace ?? state.workspace;
    applySessionToUi(
      res.session ?? null,
      res.session ? null : (res.preflight ?? null),
      res.session ? undefined : res.assetTree,
      res.session ? undefined : res.analysis,
      {
        project: state.project,
        workspace: nextWs,
        isDirty: Boolean(nextWs?.isDirty),
        restoredExportSettings: res.restoredExportSettings,
        dependencyStatus: res.dependencyStatus,
      }
    );
  } finally {
    switchingCompositionInFlight = false;
  }
}

let lastRenderedCompositionKey = "";

function renderCompositionList(): void {
  const ws = state.workspace;
  const nextKey = ws
    ? `${ws.activeCompositionId ?? ""}|${ws.compositions
        .map(
          (c) =>
            `${c.compositionId}:${c.title}:${c.isDirty ? 1 : 0}:${c.preflightOk ? 1 : 0}:${c.renderStatus ?? "ready"}:${c.width ?? ""}:${c.height ?? ""}:${c.durationSec ?? ""}:${c.fps ? `${c.fps.num}/${c.fps.den}` : ""}:${c.analyzerFindingCount}`
        )
        .join(";")}`
    : "EMPTY";
  if (nextKey === lastRenderedCompositionKey) {
    return;
  }
  lastRenderedCompositionKey = nextKey;

  listCompositions.innerHTML = "";
  if (!ws || ws.compositions.length === 0) {
    lblCompCount.textContent = `0 / ${MAX_COMPOSITIONS_PER_PROJECT}`;
    badgeLeftProject.textContent = "";
    listCompositions.textContent = UI_STRINGS.leftPanel.noCompsInProject;
    return;
  }

  lblCompCount.textContent = `${ws.compositions.length} / ${MAX_COMPOSITIONS_PER_PROJECT}`;
  badgeLeftProject.textContent = String(ws.compositions.length);
  for (const comp of ws.compositions) {
    const isActive = comp.compositionId === ws.activeCompositionId;
    const item = document.createElement("div");
    item.className = `comp-item${isActive ? " active" : ""}`;
    item.dataset.compositionId = comp.compositionId;
    item.title = `${comp.title}\n${comp.sourceHint}`;

    const head = document.createElement("div");
    head.className = "queue-row";

    const titleSpan = document.createElement("span");
    titleSpan.className = "tree-label mono";
    titleSpan.style.fontSize = "11px";
    titleSpan.textContent = `${comp.isDirty ? "* " : ""}${comp.title}`;

    const renderStatus = comp.renderStatus ?? "ready";
    item.dataset.renderStatus = renderStatus;

    const pills = document.createElement("span");
    pills.style.display = "flex";
    pills.style.gap = "4px";
    pills.style.alignItems = "center";

    if (!comp.preflightOk) {
      const pPre = document.createElement("span");
      pPre.className = "pill pill-blocked";
      pPre.textContent = "BLOK";
      pills.appendChild(pPre);
    }

    const pRender = document.createElement("span");
    pRender.className = `pill ${renderStatus === "ready" ? "pill-render-ready" : `pill-${renderStatus}`}`;
    pRender.dataset.compStatusPill = comp.compositionId;
    pRender.textContent = UI_STRINGS.leftPanel.renderStatusLabels[renderStatus];
    pills.appendChild(pRender);

    head.appendChild(titleSpan);
    head.appendChild(pills);
    item.appendChild(head);

    const sub = document.createElement("div");
    sub.className = "queue-row";
    sub.style.fontSize = "10px";
    sub.style.color = "var(--text-muted)";

    const dims = comp.width && comp.height ? `${comp.width}x${comp.height}` : "?x?";
    const dur = comp.durationSec !== null ? `${comp.durationSec.toFixed(1)}s` : "?s";
    const fps = comp.fps ? formatFpsLabel(comp.fps) : "FPS Tidak Diketahui";
    const metaSpan = document.createElement("span");
    metaSpan.className = "mono tree-label";
    metaSpan.textContent = `${dims} · ${dur} · ${fps} · Diag:${comp.analyzerFindingCount}`;

    const removeBtn = document.createElement("button");
    removeBtn.textContent = UI_STRINGS.leftPanel.compRemoveBtn;
    removeBtn.style.padding = "1px 5px";
    removeBtn.style.fontSize = "9px";
    removeBtn.dataset.removeCompId = comp.compositionId;
    removeBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      removeBtn.disabled = true;
      const removed = await window.mfStudio.removeComposition(comp.compositionId);
      if (!removed.ok) {
        removeBtn.disabled = false;
        lblExportValidation.textContent = removed.error ?? UI_STRINGS.leftPanel.compRemoveFailed;
        return;
      }
      applySessionToUi(
        removed.session ?? null,
        removed.session ? null : (removed.preflight ?? null),
        removed.session ? undefined : removed.assetTree,
        removed.session ? undefined : removed.analysis,
        {
          project: state.project,
          workspace: removed.workspace ?? null,
          isDirty: Boolean(removed.workspace?.isDirty),
          restoredExportSettings: removed.restoredExportSettings,
          dependencyStatus: removed.dependencyStatus,
        }
      );
    });

    sub.appendChild(metaSpan);
    sub.appendChild(removeBtn);
    item.appendChild(sub);

    item.addEventListener("click", () => {
      void switchToWorkspaceComposition(comp.compositionId);
    });

    listCompositions.appendChild(item);
  }
}

function handleImportPromptResponse(res: ImportProjectPromptResult): void {
  if (res.canceled) return;
  sessionClaimEpoch += 1;

  if (res.needsEntrySelection && res.pendingImportId && res.candidates) {
    pendingImportIdState = res.pendingImportId;
    const details: HtmlCandidateEntry[] =
      res.candidateDetails && res.candidateDetails.length > 0
        ? res.candidateDetails
        : res.candidates.map((relPath) => ({
            relPath,
            proposedTitle: relPath,
            classification: "standalone",
            defaultSelected: relPath === (res.suggestedEntry ?? res.candidates?.[0]),
            preflightOk: true,
            reason: null,
            blockerCodes: [],
            width: null,
            height: null,
            durationSec: null,
            fps: null,
          }));
    renderEntryCandidateChecklist(details, Boolean(res.isAddToProject));
    return;
  }

  entryPickerDrawer.classList.add("hidden");
  pendingImportIdState = null;
  state.pendingCandidates = [];

  if (
    res.batchReport &&
    (res.batchReport.length > 1 || res.isAddToProject || (!res.ok && !res.needsDependencyResolution))
  ) {
    renderBatchImportReport(res.batchReport, res.error);
  }

  if (res.workspace) {
    state.workspace = res.workspace;
  }

  if (res.error) {
    if (res.isAddToProject && state.session) {
      lblExportValidation.textContent = res.error;
      renderCompositionList();
      updateProjectChipAndButtons();
      syncExportReadyState();
    } else {
      applySessionToUi(null, res.preflight ?? {
        blockers: [{ code: "IMPORT_FAILED", message: res.error }],
      }, res.assetTree, res.analysis);
    }
    return;
  }

  if (res.isAddToProject && state.session && !res.session) {
    state.isDirty = Boolean(res.workspace?.isDirty ?? true);
    renderCompositionList();
    updateProjectChipAndButtons();
    syncExportReadyState();
    return;
  }

  applySessionToUi(
    res.ok ? res.session ?? null : null,
    res.ok ? null : res.preflight,
    res.ok ? undefined : res.assetTree,
    res.ok ? undefined : res.analysis,
    {
      project: res.project ?? null,
      workspace: res.workspace ?? null,
      isDirty: Boolean(res.workspace?.isDirty),
      restoredExportSettings: res.restoredExportSettings,
      dependencyStatus: res.dependencyStatus ?? null,
    }
  );
}

function applySessionToUi(
  session: PreviewSessionInfo | null,
  preflightOverride?: any,
  failedAssetTree?: AssetTreeNode[],
  failedAnalysis?: CompositionAnalysisReport,
  projectOptions?: {
    project?: ProjectSessionSummary | null;
    workspace?: ProjectWorkspaceSnapshot | null;
    isDirty?: boolean;
    restoredExportSettings?: ProjectExportSettings;
    dependencyStatus?: CompositionDependencyStatus | null;
    isShowcase?: boolean;
  }
): void {
  stopPlayback();
  const prevSessionId = state.session?.sessionId ?? null;
  const nextSessionId = session?.sessionId ?? null;
  state.session = session;
  state.isShowcaseMode = Boolean(session && projectOptions?.isShowcase);
  if (!session || prevSessionId !== nextSessionId) {
    state.selectedLogJobId = null;
    state.selectedJobLog = null;
    state.logSelectionLockedByUser = false;
    lblLogExportStatus.textContent = "";
    renderSelectedJobLog();
    renderQueueItemsList();
  }
  if (!session) {
    state.exportTicketId = undefined;
    state.selectedOutputDir = null;
  }
  const prevProjectId = state.workspace?.projectId ?? null;
  state.project = session ? (projectOptions?.project ?? null) : null;
  if (projectOptions && "workspace" in projectOptions) {
    state.workspace = projectOptions.workspace ?? null;
  } else if (!session) {
    state.workspace = null;
  }
  const nextProjectId = state.workspace?.projectId ?? null;
  if (!state.workspace || (prevProjectId !== null && prevProjectId !== nextProjectId)) {
    applyBatchRenderState(null);
  }
  state.isDirty = session ? Boolean(projectOptions?.isDirty ?? state.workspace?.isDirty) : false;
  renderOutputDirectorySelection();
  lblExportValidation.textContent = "";
  updateProjectChipAndButtons();
  renderCompositionList();
  if (projectOptions && projectOptions.dependencyStatus !== undefined) {
    renderDependencyStatus(projectOptions.dependencyStatus);
  }
  void refreshActiveDependencyStatus();

  if (!session) {
    state.depResolveBusyLabel = null;
    state.depAppliedFeedback = null;
    state.depActionError = null;
    state.parityProgressState = null;
    state.parityRunInFlight = false;
    viewportEmptyNote.classList.remove("hidden");
    chipCompositionState.textContent = preflightOverride
      ? UI_STRINGS.topBar.preflightRejected
      : UI_STRINGS.topBar.noComposition;
    chipCompositionState.className = preflightOverride ? "chip err" : "chip";
    chipSourceMode.textContent = UI_STRINGS.topBar.sourceEmpty;
    chipSourceMode.className = "chip";
    btnCloseSession.disabled = true;

    setFieldValue(inspName, "-");
    setFieldValue(inspSourceMode, "-");
    setFieldValue(inspDigest, "-");
    setFieldValue(inspOrigin, "-");
    setFieldValue(inspDims, "-");
    setFieldValue(inspFps, "-");
    setFieldValue(inspDuration, "-");
    setFieldValue(inspFrames, "-");
    inspAssetCount.textContent = "0";
    btnRefreshAssets.disabled = true;
    btnRunAnalysis.disabled = true;
    listAssets.innerHTML = "";
    if (failedAssetTree && failedAssetTree.length > 0) {
      renderAssetTreeNodes(listAssets, failedAssetTree);
    } else {
      listAssets.textContent = UI_STRINGS.leftPanel.noProjectLoaded;
    }
    renderAnalysisReport(failedAnalysis ?? null);

    if (preflightOverride) {
      inspPreflightStatus.textContent = UI_STRINGS.leftPanel.preflightBlocked;
      inspPreflightStatus.className = "kv-val text-err";
      listPreflightIssues.innerHTML = "";
      for (const b of preflightOverride.blockers ?? []) {
        const row = document.createElement("div");
        row.className = "text-err";
        row.textContent = `[${b.code}] ${b.message}`;
        listPreflightIssues.appendChild(row);
      }
    } else {
      inspPreflightStatus.textContent = "-";
      inspPreflightStatus.className = "kv-val";
      listPreflightIssues.textContent = UI_STRINGS.leftPanel.noPreflightBlockers;
    }

    state.currentFrame = 0;
    state.totalFrames = 0;
    state.seekSupported = false;
    renderTimeReadout();
    for (const b of [
      btnFirstFrame,
      btnPrevFrame,
      btnPlayPause,
      btnNextFrame,
      btnLastFrame,
      btnLoopToggle,
      btnSnapToggle,
      btnChooseOutput,
      btnRender,
      btnAddToQueue,
    ]) {
      b.disabled = true;
    }
    rngFrameScrubber.disabled = true;
    populateExportFpsSelector(null);
    lblSeekContract.textContent = UI_STRINGS.preview.noComposition;
    lblSeekContract.className = "";
    syncViewportToMain();
    return;
  }

  viewportEmptyNote.classList.add("hidden");
  chipCompositionState.textContent = UI_STRINGS.topBar.previewIsolated;
  chipCompositionState.className = "chip ok";
  const sourceLabel =
    session.sourceMode === "original_file"
      ? UI_STRINGS.topBar.sourceOriginalFile
      : session.workingCopyModified
        ? UI_STRINGS.topBar.sourceWorkingCopyModified
        : UI_STRINGS.topBar.sourceWorkingCopy;
  chipSourceMode.textContent =
    session.sourceMode === "original_file"
      ? `📄 ${UI_STRINGS.topBar.sourcePrefix}: ${sourceLabel}`
      : session.workingCopyModified
        ? `✎ ${UI_STRINGS.topBar.sourcePrefix}: ${sourceLabel}`
        : `🧪 ${UI_STRINGS.topBar.sourcePrefix}: ${sourceLabel}`;
  chipSourceMode.className =
    session.sourceMode === "original_file"
      ? "chip info"
      : session.workingCopyModified
        ? "chip warn"
        : "chip ok";
  btnCloseSession.disabled = false;

  setFieldValue(inspName, session.title);
  setFieldValue(inspSourceMode, sourceLabel);
  if (session.sourceDigestSha256) {
    const modNote = session.workingCopyModified ? UI_STRINGS.leftPanel.inspSourceOriginalSuffix : "";
    setFieldValue(
      inspDigest,
      `${session.sourceDigestSha256.slice(0, 12)}... (${session.sourceFileCount ?? 0}f)${modNote}`
    );
  } else {
    setFieldValue(
      inspDigest,
      session.sourceMode === "original_file"
        ? UI_STRINGS.leftPanel.inspDirectFile
        : UI_STRINGS.leftPanel.inspSessionCopy
    );
  }
  btnRunAnalysis.disabled = false;
  renderAnalysisReport(session.analysis ?? null);
  setFieldValue(inspOrigin, session.origin);

  if (session.width !== null && session.height !== null) {
    setFieldValue(inspDims, `${session.width} x ${session.height}`);
  } else {
    setFieldValue(inspDims, UI_STRINGS.leftPanel.inspUnknown, true);
  }

  if (session.fps !== null) {
    setFieldValue(inspFps, formatFpsLabel(session.fps));
  } else {
    setFieldValue(inspFps, UI_STRINGS.leftPanel.inspUnknown, true);
  }

  const durInfo = formatUnknown(session.durationSec !== null ? session.durationSec.toFixed(3) : null, "s");
  setFieldValue(inspDuration, durInfo.text, durInfo.isUnknown);

  const frameInfo = formatUnknown(session.totalFrames);
  setFieldValue(inspFrames, frameInfo.text, frameInfo.isUnknown);

  inspAssetCount.textContent = String(session.localAssets.length);
  btnRefreshAssets.disabled = false;
  listAssets.innerHTML = "";
  if (session.assetTree && session.assetTree.length > 0) {
    renderAssetTreeNodes(listAssets, session.assetTree);
  } else if (session.localAssets.length === 0) {
    listAssets.textContent = UI_STRINGS.leftPanel.noAssetsFound;
  } else {
    for (const rel of session.localAssets) {
      const item = document.createElement("div");
      item.textContent = rel;
      listAssets.appendChild(item);
    }
  }

  inspPreflightStatus.textContent =
    session.preflight.warnings.length > 0 ? "Terverifikasi (Peringatan)" : "Terverifikasi Offline";
  inspPreflightStatus.className = session.preflight.warnings.length > 0 ? "kv-val text-warn" : "kv-val text-ok";
  listPreflightIssues.innerHTML = "";
  if (session.preflight.warnings.length === 0) {
    listPreflightIssues.textContent = "0 kendala · 0 peringatan";
  } else {
    for (const w of session.preflight.warnings) {
      const row = document.createElement("div");
      row.className = "text-warn";
      row.textContent = `[${w.code}] ${w.message}`;
      listPreflightIssues.appendChild(row);
    }
  }

  // Timeline setup: only compute frame bounds when BOTH duration and source FPS are known (no silent 30fps guess)
  state.effectiveFps = session.fps ?? { num: 30, den: 1 };
  const computedTotal =
    session.totalFrames ?? computeTotalFrames(session.durationSec, session.fps) ?? 0;
  state.totalFrames = computedTotal;
  state.currentFrame = 0;

  const hasInteractiveTimeline = state.totalFrames > 0;
  for (const b of [
    btnFirstFrame,
    btnPrevFrame,
    btnPlayPause,
    btnNextFrame,
    btnLastFrame,
    btnLoopToggle,
  ]) {
    b.disabled = !hasInteractiveTimeline;
  }
  rngFrameScrubber.disabled = !hasInteractiveTimeline;

  // Snap stays disabled unless real markers/keyframes are exposed
  if (session.markersSec.length > 0) {
    btnSnapToggle.disabled = false;
    setBtnLabel(
      btnSnapToggle,
      state.snapEnabled
        ? `${UI_STRINGS.preview.snapOn} (${session.markersSec.length})`
        : `${UI_STRINGS.preview.snapOff} (${session.markersSec.length})`
    );
  } else {
    state.snapEnabled = false;
    btnSnapToggle.disabled = true;
    btnSnapToggle.classList.remove("active");
    setBtnLabel(btnSnapToggle, UI_STRINGS.preview.snapNoMarkers);
  }

  btnChooseOutput.disabled = false;
  populateExportFpsSelector(session.fps);
  if (projectOptions?.restoredExportSettings) {
    restoreExportSettingsToUi(projectOptions.restoredExportSettings);
  } else {
    syncExportReadyState();
  }
  renderTimeReadout();
  syncViewportToMain();

  void window.mfStudio.getTimelineInfo(session.sessionId).then((tl) => {
    state.seekSupported = tl.seekSupported;
    lblSeekContract.textContent = tl.seekSupported
      ? UI_STRINGS.preview.seekReady
      : UI_STRINGS.preview.noSeekContract;
    lblSeekContract.className = tl.seekSupported ? "text-ok" : "text-warn";
  });
}

// Event Wiring
btnOpenProject.addEventListener("click", async () => {
  if (!(await confirmReplaceCurrentSession(UI_STRINGS.dialogs.actionOpenProject))) return;
  sessionClaimEpoch += 1;
  const res = await window.mfStudio.openProjectDialog();
  if (res.canceled) return;
  if (!res.ok || !res.session) {
    if (state.session) {
      // Keep active session intact when untrusted/corrupted .mfproj open is rejected
      lblExportValidation.textContent = res.error ?? UI_STRINGS.mainMessages.failedOpenProject;
    } else {
      applySessionToUi(
        null,
        res.preflight ?? (res.error ? { blockers: [{ code: res.errorCode ?? "PROJECT_OPEN_FAILED", message: res.error }] } : undefined),
        res.assetTree,
        res.analysis
      );
    }
    return;
  }
  applySessionToUi(res.session, null, undefined, undefined, {
    project: res.project ?? null,
    workspace: res.workspace ?? null,
    isDirty: false,
    restoredExportSettings: res.restoredExportSettings,
  });
});

btnSaveProject.addEventListener("click", () => {
  void triggerSaveProject(false);
});

btnSaveProjectAs.addEventListener("click", () => {
  void triggerSaveProject(true);
});

btnTogglePaste.addEventListener("click", () => {
  const willOpen = pasteDrawer.classList.contains("hidden");
  if (willOpen) {
    setLeftCollapsed(false);
    pasteDrawer.classList.remove("hidden");
    txtPasteHtml.focus({ preventScroll: true });
  } else {
    pasteDrawer.classList.add("hidden");
  }
});

btnOpenHtml.addEventListener("click", async () => {
  if (!(await confirmReplaceCurrentSession(UI_STRINGS.dialogs.actionOpenHtml))) return;
  const res = await window.mfStudio.openCompositionDialog();
  handleImportPromptResponse(res);
});

btnImportFolder.addEventListener("click", async () => {
  if (!(await confirmReplaceCurrentSession(UI_STRINGS.dialogs.actionImportFolder))) return;
  const res = await window.mfStudio.openFolderDialog();
  handleImportPromptResponse(res);
});

btnImportZip.addEventListener("click", async () => {
  if (!(await confirmReplaceCurrentSession(UI_STRINGS.dialogs.actionImportZip))) return;
  const res = await window.mfStudio.openZipDialog();
  handleImportPromptResponse(res);
});

btnAddToProject.addEventListener("click", () => {
  if (btnAddToProject.disabled) return;
  setAddProjectMenuOpen(!addProjectMenuOpen);
});

btnAddHtml.addEventListener("click", async () => {
  setAddProjectMenuOpen(false);
  const res = await window.mfStudio.addToProjectDialog("html");
  handleImportPromptResponse(res);
});

btnAddFolder.addEventListener("click", async () => {
  setAddProjectMenuOpen(false);
  const res = await window.mfStudio.addToProjectDialog("folder");
  handleImportPromptResponse(res);
});

btnAddZip.addEventListener("click", async () => {
  setAddProjectMenuOpen(false);
  const res = await window.mfStudio.addToProjectDialog("zip");
  handleImportPromptResponse(res);
});

btnSelectStandaloneEntries.addEventListener("click", () => {
  const byRel = new Map(state.pendingCandidates.map((c) => [c.relPath, c]));
  for (const cb of Array.from(listEntryCandidates.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))) {
    const cand = cb.dataset.candidateRel ? byRel.get(cb.dataset.candidateRel) : undefined;
    cb.checked = Boolean(cand?.defaultSelected);
  }
});

btnSelectAllEntries.addEventListener("click", () => {
  for (const cb of Array.from(listEntryCandidates.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))) {
    cb.checked = true;
  }
});

btnSelectNoneEntries.addEventListener("click", () => {
  for (const cb of Array.from(listEntryCandidates.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))) {
    cb.checked = false;
  }
});

btnCloseBatchReport.addEventListener("click", () => {
  batchProgressDrawer.classList.add("hidden");
});

btnConfirmEntryPick.addEventListener("click", async () => {
  if (!pendingImportIdState) return;
  const selected = Array.from(
    listEntryCandidates.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')
  )
    .map((cb) => cb.dataset.candidateRel)
    .filter((v): v is string => Boolean(v));
  if (selected.length === 0) {
    lblEntryPickerHint.textContent = UI_STRINGS.leftPanel.entryPickerMustSelect;
    return;
  }
  const res = await window.mfStudio.confirmImportCandidates(pendingImportIdState, selected);
  handleImportPromptResponse(res);
});

btnCancelEntryPick.addEventListener("click", async () => {
  if (pendingImportIdState) {
    await window.mfStudio.cancelPendingImport(pendingImportIdState);
  }
  pendingImportIdState = null;
  state.pendingCandidates = [];
  entryPickerDrawer.classList.add("hidden");
});

btnRefreshAssets.addEventListener("click", async () => {
  if (!state.session) return;
  const refreshed = await window.mfStudio.refreshAssetTree(state.session.sessionId);
  state.session.preflight = refreshed.preflight;
  state.session.assetTree = refreshed.assetTree;
  state.session.localAssets = refreshed.localAssets;
  state.session.analysis = refreshed.analysis;
  inspAssetCount.textContent = String(refreshed.localAssets.length);
  listAssets.innerHTML = "";
  renderAssetTreeNodes(listAssets, refreshed.assetTree);
  renderAnalysisReport(refreshed.analysis);
  await refreshActiveDependencyStatus();
});

btnRunAnalysis.addEventListener("click", async () => {
  if (!state.session) return;
  setLeftCollapsed(false);
  setLeftTab("analyzer");
  const report = await window.mfStudio.runStaticAnalysis(state.session.sessionId);
  state.session.analysis = report;
  renderAnalysisReport(report);
});

for (const btn of diagFilterButtons) {
  btn.addEventListener("click", () => {
    const cat = (btn.dataset.diagCat ?? "ALL") as "ALL" | DiagnosticCategory;
    state.activeDiagFilter = cat;
    for (const other of diagFilterButtons) {
      other.classList.toggle("active", other === btn);
    }
    renderAnalysisReport(state.analysis);
  });
}

btnInspectDiagTarget.addEventListener("click", async () => {
  if (!state.session || !state.analysis || !state.selectedDiagId) return;
  const diag = state.analysis.diagnostics.find((d) => d.id === state.selectedDiagId);
  if (!diag?.inspectSelector) return;
  const res = await window.mfStudio.inspectDiagnosticElement(state.session.sessionId, diag.inspectSelector);
  if (res.found && res.rect) {
    diagInspectTelemetry.textContent = UI_STRINGS.analyzer.inspectFound(
      res.tagName ?? "",
      res.rect.x,
      res.rect.y,
      res.rect.width,
      res.rect.height,
      res.computedDisplay ?? "",
      res.computedOpacity ?? ""
    );
    diagInspectTelemetry.className = "mono text-ok";
  } else {
    diagInspectTelemetry.textContent = UI_STRINGS.analyzer.inspectNotFound(res.selector);
    diagInspectTelemetry.className = "mono text-warn";
  }
});

btnPreviewDiagDiff.addEventListener("click", async () => {
  if (!state.session || !state.selectedDiagId) return;
  try {
    const diff = await window.mfStudio.previewDiagnosticDiff(state.session.sessionId, state.selectedDiagId);
    state.pendingDiff = diff;
    lblDiffTargetFile.textContent = diff.targetFile;
    lblDiffTitle.textContent = diff.title;
    lblDiffHashNote.textContent = UI_STRINGS.analyzer.hashNoteStatic(diff.expectedBeforeSha256.slice(0, 12));
    lblDiffApplyStatus.textContent = "";
    diffLinesView.innerHTML = "";
    for (const line of diff.diffText.split(/\r?\n/)) {
      const lineDiv = document.createElement("div");
      if (line.startsWith("+ ")) lineDiv.className = "diff-line-add";
      else if (line.startsWith("- ")) lineDiv.className = "diff-line-del";
      else if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("@@")) lineDiv.className = "diff-line-hdr";
      lineDiv.textContent = line;
      diffLinesView.appendChild(lineDiv);
    }
    btnConfirmApplyDiff.disabled = false;
    setLeftCollapsed(false);
    setLeftTab("analyzer");
    codeDiffDrawer.classList.remove("hidden");
  } catch (err: unknown) {
    lblDiffApplyStatus.textContent = err instanceof Error ? err.message : String(err);
    lblDiffApplyStatus.className = "mono text-err";
    setLeftCollapsed(false);
    setLeftTab("analyzer");
    codeDiffDrawer.classList.remove("hidden");
    btnConfirmApplyDiff.disabled = true;
  }
});

btnCancelDiff.addEventListener("click", async () => {
  if (state.pendingDependencyDiff) {
    await window.mfStudio.cancelDependencyDiff(state.pendingDependencyDiff.proposalId);
  } else if (state.session) {
    await window.mfStudio.cancelDiagnosticDiff(state.session.sessionId);
  }
  closeCodeDiffDrawer();
  renderDependencyStatus(state.dependencyStatus);
});

btnRefreshDeps.addEventListener("click", async () => {
  state.depActionError = null;
  state.depAppliedFeedback = null;
  state.pendingExternalExtraHosts = [];
  btnRefreshDeps.disabled = true;
  try {
    await refreshActiveDependencyStatus();
  } finally {
    btnRefreshDeps.disabled = state.parityRunInFlight;
  }
});

btnAttachLocalPackage.addEventListener("click", () => {
  const compId = state.dependencyStatus?.compositionId ?? state.workspace?.activeCompositionId;
  if (compId) {
    void triggerAttachUserPackage(compId);
  }
});

btnReviewPendingDepDiff.addEventListener("click", () => {
  if (!codeDiffDrawer.classList.contains("hidden")) {
    codeDiffDrawer.scrollIntoView({ behavior: "smooth", block: "nearest" });
    btnConfirmApplyDiff.focus();
  }
});

btnVerifyExportParity.addEventListener("click", async () => {
  const compId = state.dependencyStatus?.compositionId ?? state.workspace?.activeCompositionId;
  if (!compId || state.parityRunInFlight) return;
  state.parityRunInFlight = true;
  state.depActionError = null;
  state.depAppliedFeedback = null;
  state.parityProgressState = {
    compositionId: compId,
    stage: "preparing",
    message: UI_STRINGS.deps.stepBodies.parityDefault,
    timestampMs: Date.now(),
  };
  renderDependencyStatus(state.dependencyStatus);
  try {
    const res = await window.mfStudio.runWebGlParityVerification(compId);
    state.parityRunInFlight = false;
    state.parityProgressState = null;
    if (res.dependencyStatus) {
      renderDependencyStatus(res.dependencyStatus);
    }
    if (!res.ok && res.error) {
      const parityErrMsg = UI_STRINGS.deps.parityNotes.parityFailedPrefix(res.error);
      if (!res.dependencyStatus?.lastParityError) {
        state.depActionError = { compositionId: compId, message: res.error, pkgLabel: "Parity Check" };
      }
      depParityNote.textContent = parityErrMsg;
      renderDependencyStatus(res.dependencyStatus ?? state.dependencyStatus);
    }
  } catch (err: unknown) {
    state.parityRunInFlight = false;
    state.parityProgressState = null;
    const msg = err instanceof Error ? err.message : String(err);
    state.depActionError = { compositionId: compId, message: msg, pkgLabel: "Parity Check" };
    renderDependencyStatus(state.dependencyStatus);
  } finally {
    state.parityRunInFlight = false;
    await refreshActiveDependencyStatus();
  }
});

btnCancelDepConsent.addEventListener("click", () => {
  state.pendingConsent = null;
  renderDependencyStatus(state.dependencyStatus);
});

btnConfirmDepConsent.addEventListener("click", () => {
  if (!state.pendingConsent) return;
  const { compositionId, consent } = state.pendingConsent;
  state.pendingConsent = null;
  void triggerPreviewDependencyResolve(compositionId, consent.findingId, true);
});

function collectApprovedSnapshotHosts(
  candidates: ExternalConsentState["pendingCandidates"],
  extraHosts: ProjectExternalAllowlistEntry[]
): ProjectExternalAllowlistEntry[] {
  const hostMap = new Map<string, Set<"stylesheet" | "font" | "image" | "media">>();
  const addEntry = (hostname: string, types: Array<"stylesheet" | "font" | "image" | "media">) => {
    const key = hostname.trim().toLowerCase();
    let set = hostMap.get(key);
    if (!set) {
      set = new Set();
      hostMap.set(key, set);
    }
    for (const t of types) set.add(t);
  };
  for (const existing of extraHosts) {
    addEntry(existing.hostname, existing.allowedResourceTypes);
  }
  for (const cand of candidates) {
    addEntry(cand.hostname, cand.resourceTypes);
  }
  const nowIso = new Date().toISOString();
  return Array.from(hostMap.entries()).map(([hostname, set]) => ({
    hostname,
    scheme: "https:",
    port: 443,
    allowedResourceTypes: Array.from(set),
    userApprovedAtIso: nowIso,
  }));
}

function mergeRequiredCandidateIntoList(
  candidates: ExternalConsentState["pendingCandidates"],
  reqCand: { hostname: string; resourceTypes: Array<"stylesheet" | "font" | "image" | "media">; url: string }
): ExternalConsentState["pendingCandidates"] {
  const mergedCands = candidates.map((c) => ({
    ...c,
    resourceTypes: [...c.resourceTypes],
    urls: [...c.urls],
    sourceKinds: [...c.sourceKinds],
  }));
  const match = mergedCands.find((c) => c.hostname === reqCand.hostname);
  if (match) {
    for (const rt of reqCand.resourceTypes) {
      if (!match.resourceTypes.includes(rt)) match.resourceTypes.push(rt);
    }
    if (!match.urls.includes(reqCand.url)) match.urls.push(reqCand.url);
  } else {
    mergedCands.push({
      hostname: reqCand.hostname,
      resourceTypes: [...reqCand.resourceTypes],
      urls: [reqCand.url],
      sourceKinds: ["css_url"],
      alreadyAllowlisted: false,
    });
  }
  return mergedCands;
}

btnApproveExternalSnapshots.addEventListener("click", async () => {
  const compId = state.dependencyStatus?.compositionId ?? state.workspace?.activeCompositionId;
  const extState = state.externalConsentState;
  if (!compId || !extState) return;
  if (extState.pendingCandidates.length === 0 && state.pendingExternalExtraHosts.length === 0) return;

  const approvedHosts = collectApprovedSnapshotHosts(
    extState.pendingCandidates,
    state.pendingExternalExtraHosts
  );

  btnApproveExternalSnapshots.disabled = true;
  btnApproveAllExternalSnapshots.disabled = true;
  lblExtSnapshotSummary.textContent = UI_STRINGS.deps.externalSnapshot.busyLine;
  try {
    const res = await window.mfStudio.approveAndSnapshotExternalAssets({
      compositionId: compId,
      approvedHosts,
      persistConsent: true,
    });
    if (res.externalConsentState) {
      state.externalConsentState = res.externalConsentState;
    }
    if (res.ok) {
      state.pendingExternalExtraHosts = [];
      if (res.externalConsentState) renderExternalSnapshotBox(res.externalConsentState);
      state.depActionError = null;
      const activeCompExport = res.workspace?.compositions.find(
        (c) => c.compositionId === (res.workspace?.activeCompositionId ?? compId)
      )?.exportSettings;
      applySessionToUi(
        res.session ?? null,
        res.preflightOk ? null : res.preflight,
        undefined,
        undefined,
        {
          project: state.project ? { ...state.project, isDirty: true } : null,
          workspace: res.workspace ?? state.workspace,
          isDirty: true,
          restoredExportSettings: state.session ? collectCurrentExportSettings() : activeCompExport,
          dependencyStatus: res.dependencyStatus ?? null,
        }
      );
      await refreshActiveDependencyStatus();
    } else if (res.requiredCandidate) {
      state.pendingExternalExtraHosts = approvedHosts;
      if (state.externalConsentState) {
        state.externalConsentState = {
          ...state.externalConsentState,
          pendingCandidates: mergeRequiredCandidateIntoList(
            state.externalConsentState.pendingCandidates,
            res.requiredCandidate
          ),
        };
        renderExternalSnapshotBox(state.externalConsentState);
      }
    } else {
      state.pendingExternalExtraHosts = [];
      if (res.externalConsentState) renderExternalSnapshotBox(res.externalConsentState);
      state.depActionError = {
        compositionId: compId,
        message: res.error ?? "Snapshot failed",
        pkgLabel: "External Snapshot",
      };
      renderDependencyStatus(res.dependencyStatus ?? state.dependencyStatus);
    }
  } finally {
    btnApproveExternalSnapshots.disabled = false;
    btnApproveAllExternalSnapshots.disabled = false;
  }
});

btnApproveAllExternalSnapshots.addEventListener("click", async () => {
  const extState = state.externalConsentState;
  const activeId = state.workspace?.activeCompositionId ?? state.dependencyStatus?.compositionId ?? "comp-1";
  if (!extState) return;
  const baseCandidates =
    (extState.projectPendingCandidates && extState.projectPendingCandidates.length > 0)
      ? extState.projectPendingCandidates
      : extState.pendingCandidates;
  if (baseCandidates.length === 0 && state.pendingExternalExtraHosts.length === 0) return;

  const approvedHosts = collectApprovedSnapshotHosts(
    baseCandidates,
    state.pendingExternalExtraHosts
  );

  btnApproveExternalSnapshots.disabled = true;
  btnApproveAllExternalSnapshots.disabled = true;
  lblExtSnapshotSummary.textContent = UI_STRINGS.deps.externalSnapshot.busyLine;
  try {
    const res = await window.mfStudio.approveAndSnapshotAllExternalAssets({
      approvedHosts,
      persistConsent: true,
    });
    if (res.externalConsentState) {
      state.externalConsentState = res.externalConsentState;
    }

    if (res.succeededCount > 0 || res.ok) {
      state.depActionError = null;
      const nextWs = res.workspace ?? state.workspace;
      const resolvedActiveId = nextWs?.activeCompositionId ?? activeId;
      const activeCompExport = nextWs?.compositions.find(
        (c) => c.compositionId === resolvedActiveId
      )?.exportSettings;
      if (res.failedCount === 0) {
        state.depAppliedFeedback = {
          compositionId: resolvedActiveId,
          message: UI_STRINGS.deps.externalSnapshot.batchCompletedLine(
            res.succeededCount,
            res.totalCount
          ),
          nextStep: UI_STRINGS.deps.stepBodies.appliedNextReady,
        };
      } else if (!res.requiredCandidate) {
        state.depActionError = {
          compositionId: resolvedActiveId,
          message:
            res.error ??
            UI_STRINGS.deps.externalSnapshot.batchPartialLine(
              res.succeededCount,
              res.totalCount,
              res.failedCount
            ),
          pkgLabel: "Batch Snapshot",
        };
      }
      applySessionToUi(
        res.session ?? null,
        res.session ? null : res.preflight,
        res.session ? undefined : res.assetTree,
        res.session ? undefined : res.analysis,
        {
          project: state.project ? { ...state.project, isDirty: true } : null,
          workspace: nextWs,
          isDirty: true,
          restoredExportSettings: state.session ? collectCurrentExportSettings() : activeCompExport,
          dependencyStatus: res.dependencyStatus ?? null,
        }
      );
      await refreshActiveDependencyStatus();
    }

    if (res.requiredCandidate) {
      state.pendingExternalExtraHosts = approvedHosts;
      if (state.externalConsentState) {
        const baseProj =
          state.externalConsentState.projectPendingCandidates &&
          state.externalConsentState.projectPendingCandidates.length > 0
            ? state.externalConsentState.projectPendingCandidates
            : state.externalConsentState.pendingCandidates;
        const mergedProj = mergeRequiredCandidateIntoList(baseProj, res.requiredCandidate);
        const mergedCurr = mergeRequiredCandidateIntoList(
          state.externalConsentState.pendingCandidates,
          res.requiredCandidate
        );
        state.externalConsentState = {
          ...state.externalConsentState,
          pendingCandidates: mergedCurr,
          projectPendingCandidates: mergedProj,
        };
        renderExternalSnapshotBox(state.externalConsentState);
      }
    } else if (res.succeededCount === 0 && !res.ok) {
      state.pendingExternalExtraHosts = [];
      if (res.externalConsentState) renderExternalSnapshotBox(state.externalConsentState);
      state.depActionError = {
        compositionId: activeId,
        message: res.error ?? "Batch snapshot failed",
        pkgLabel: "Batch Snapshot",
      };
      renderDependencyStatus(res.dependencyStatus ?? state.dependencyStatus);
    } else {
      state.pendingExternalExtraHosts = [];
    }
  } finally {
    btnApproveExternalSnapshots.disabled = false;
    btnApproveAllExternalSnapshots.disabled = false;
  }
});

btnRevokeExternalAllowlist.addEventListener("click", async () => {
  state.pendingExternalExtraHosts = [];
  await window.mfStudio.revokeExternalAllowlist();
  await refreshActiveDependencyStatus();
});

btnConfirmApplyDiff.addEventListener("click", async () => {
  if (state.pendingDependencyDiff) {
    const depDiff = state.pendingDependencyDiff;
    btnConfirmApplyDiff.disabled = true;
    lblDiffApplyStatus.textContent = UI_STRINGS.analyzer.diffApplyBusyDep;
    lblDiffApplyStatus.className = "mono";
    const applyRes =
      depDiff.mode === "user_package"
        ? await window.mfStudio.applyUserPackageAttachment(depDiff.proposalId)
        : await window.mfStudio.applyDependencyResolution(depDiff.proposalId);
    if (applyRes.ok) {
      closeCodeDiffDrawer();
      const nextReadiness = applyRes.dependencyStatus?.renderReadiness;
      state.depActionError = null;
      const nextStepText =
        nextReadiness === "render_ready"
          ? UI_STRINGS.deps.stepBodies.appliedNextReady
          : nextReadiness === "preview_available_export_not_verified"
            ? UI_STRINGS.deps.stepBodies.appliedNextParity
            : UI_STRINGS.deps.stepBodies.appliedNextBlocked;
      state.depAppliedFeedback = {
        compositionId: depDiff.compositionId,
        message: UI_STRINGS.deps.stepBodies.appliedSuccess(nextStepText),
        nextStep: nextStepText,
      };
      const activeCompExport = applyRes.workspace?.compositions.find(
        (c) => c.compositionId === (applyRes.workspace?.activeCompositionId ?? depDiff.compositionId)
      )?.exportSettings;
      const effectiveRestoredExport = state.session
        ? collectCurrentExportSettings()
        : activeCompExport && activeCompExport.fpsMode === "unset" && applyRes.session?.fps
          ? { ...activeCompExport, fpsMode: "source" as const, fps: { ...applyRes.session.fps } }
          : activeCompExport;
      applySessionToUi(
        applyRes.session ?? null,
        applyRes.preflightOk ? null : applyRes.preflight,
        undefined,
        undefined,
        {
          project: state.project ? { ...state.project, isDirty: true } : null,
          workspace: applyRes.workspace ?? state.workspace,
          isDirty: true,
          restoredExportSettings: effectiveRestoredExport,
          dependencyStatus: applyRes.dependencyStatus ?? null,
        }
      );
    } else {
      state.depActionError = {
        compositionId: depDiff.compositionId,
        message: applyRes.error ?? UI_STRINGS.analyzer.diffApplyFailed,
      };
      lblDiffApplyStatus.textContent = applyRes.error ?? UI_STRINGS.analyzer.diffApplyFailed;
      lblDiffApplyStatus.className = "mono text-err";
      btnConfirmApplyDiff.disabled = false;
      renderDependencyStatus(state.dependencyStatus);
    }
    return;
  }

  if (!state.session || !state.pendingDiff) return;
  btnConfirmApplyDiff.disabled = true;
  lblDiffApplyStatus.textContent = UI_STRINGS.analyzer.diffApplyBusyFix;
  lblDiffApplyStatus.className = "mono";
  const res = await window.mfStudio.confirmApplyDiagnosticFix(
    state.session.sessionId,
    state.pendingDiff.proposalId
  );
  if (res.ok && res.session) {
    closeCodeDiffDrawer();
    applySessionToUi(res.session, null, undefined, undefined, {
      project: state.project ? { ...state.project, isDirty: true } : null,
      workspace: state.workspace,
      isDirty: true,
      restoredExportSettings: collectCurrentExportSettings(),
    });
  } else {
    lblDiffApplyStatus.textContent = res.error ?? UI_STRINGS.analyzer.diffApplyFailed;
    lblDiffApplyStatus.className = "mono text-err";
    btnConfirmApplyDiff.disabled = false;
  }
});

btnLoadPaste.addEventListener("click", async () => {
  const html = txtPasteHtml.value;
  if (!html.trim()) return;
  if (!(await confirmReplaceCurrentSession(UI_STRINGS.dialogs.actionLoadPaste))) return;
  sessionClaimEpoch += 1;
  const res = await window.mfStudio.loadPastedHtml(html, UI_STRINGS.statusBar.pastedCompDefaultTitle);
  if (res.ok && res.session) {
    pasteDrawer.classList.add("hidden");
  }
  applySessionToUi(
    res.ok ? res.session ?? null : null,
    res.ok ? null : res.preflight,
    undefined,
    res.ok ? undefined : res.analysis,
    res.workspace || res.dependencyStatus
      ? {
          workspace: res.workspace ?? null,
          dependencyStatus: res.dependencyStatus ?? null,
        }
      : undefined
  );
});

btnCloseSession.addEventListener("click", async () => {
  if (!state.session) return;
  if (!(await confirmReplaceCurrentSession(UI_STRINGS.dialogs.actionCloseSession))) return;
  sessionClaimEpoch += 1;
  await window.mfStudio.closeSession(state.session.sessionId);
  applySessionToUi(null);
});

let copyPromptResetTimer: number | null = null;
btnCopyPrompt.addEventListener("click", async () => {
  try {
    const res = await window.mfStudio.copyAiStudioPrompt();
    if (!res?.ok || state.isDisposed) return;
    setBtnLabel(btnCopyPrompt, UI_STRINGS.topBar.copyPromptCopiedBtn);
    btnCopyPrompt.classList.add("active");
    showToast(UI_STRINGS.workspaceUi.toastPromptCopied, "ok");
    if (copyPromptResetTimer !== null) {
      window.clearTimeout(copyPromptResetTimer);
    }
    copyPromptResetTimer = window.setTimeout(() => {
      copyPromptResetTimer = null;
      if (!state.isDisposed) {
        setBtnLabel(btnCopyPrompt, UI_STRINGS.topBar.copyPromptBtn);
        btnCopyPrompt.classList.remove("active");
      }
    }, 2000);
  } catch {
    // Ignore clipboard IPC errors on disposed window
  }
});

for (const btn of scaleButtons) {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.scale as ViewportScaleMode;
    state.viewportMode = mode;
    for (const other of scaleButtons) other.classList.toggle("active", other === btn);
    syncViewportToMain();
  });
}

btnFirstFrame.addEventListener("click", () => {
  stopPlayback();
  stepToFrame(0);
});
btnPrevFrame.addEventListener("click", () => {
  stopPlayback();
  stepToFrame(state.currentFrame - 1);
});
btnPlayPause.addEventListener("click", () => togglePlayback());
btnNextFrame.addEventListener("click", () => {
  stopPlayback();
  stepToFrame(state.currentFrame + 1);
});
btnLastFrame.addEventListener("click", () => {
  stopPlayback();
  stepToFrame(state.totalFrames - 1);
});
btnLoopToggle.addEventListener("click", () => {
  state.loopEnabled = !state.loopEnabled;
  btnLoopToggle.classList.toggle("active", state.loopEnabled);
  setBtnLabel(btnLoopToggle, state.loopEnabled ? UI_STRINGS.preview.loopOn : UI_STRINGS.preview.loopOff);
});
btnSnapToggle.addEventListener("click", () => {
  if (!state.session || state.session.markersSec.length === 0) return;
  state.snapEnabled = !state.snapEnabled;
  btnSnapToggle.classList.toggle("active", state.snapEnabled);
  setBtnLabel(
    btnSnapToggle,
    state.snapEnabled
      ? `${UI_STRINGS.preview.snapOn} (${state.session.markersSec.length})`
      : `${UI_STRINGS.preview.snapOff} (${state.session.markersSec.length})`
  );
});

rngFrameScrubber.addEventListener("input", () => {
  stopPlayback();
  stepToFrame(Number(rngFrameScrubber.value), true);
});

window.addEventListener("keydown", (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
    if (state.session) {
      ev.preventDefault();
      void triggerSaveProject(ev.shiftKey);
    }
    return;
  }
  const activeTag = (document.activeElement?.tagName ?? "").toLowerCase();
  if (activeTag === "textarea" || activeTag === "input" || activeTag === "select") {
    return;
  }
  if (!state.session || state.totalFrames <= 0) return;

  if (ev.code === "Home") {
    ev.preventDefault();
    stopPlayback();
    stepToFrame(0);
  } else if (ev.code === "End") {
    ev.preventDefault();
    stopPlayback();
    stepToFrame(state.totalFrames - 1);
  } else if (ev.code === "ArrowLeft") {
    ev.preventDefault();
    stopPlayback();
    stepToFrame(state.currentFrame - 1);
  } else if (ev.code === "ArrowRight") {
    ev.preventDefault();
    stopPlayback();
    stepToFrame(state.currentFrame + 1);
  } else if (ev.code === "Space") {
    ev.preventDefault();
    togglePlayback();
  }
});

selFormat.addEventListener("change", () => {
  updateExportInspectorVisibility();
  markProjectDirty();
  persistActiveCompositionExportSettings();
});
selQuality.addEventListener("change", () => {
  markProjectDirty();
  persistActiveCompositionExportSettings();
});
selExportFps.addEventListener("change", () => {
  syncExportReadyState();
  markProjectDirty();
  persistActiveCompositionExportSettings();
});
inpCrf.addEventListener("change", () => {
  markProjectDirty();
  persistActiveCompositionExportSettings();
});

btnChooseOutput.addEventListener("click", async () => {
  if (!state.session) return;
  const format = selFormat.value as "mp4" | "mov";
  const res = await window.mfStudio.chooseExportPath({ sessionId: state.session.sessionId, format });
  if (res.canceled) {
    return;
  }
  if (res.ok === false) {
    lblExportValidation.textContent = res.error ?? UI_STRINGS.exportPanel.outputDirInaccessible;
    renderOutputDirectorySelection();
    return;
  }
  lblExportValidation.textContent = "";
  const chosenDir = res.outputDir ?? res.displayFileName;
  if (chosenDir) {
    state.selectedOutputDir = chosenDir;
  }
  if (res.exportTicketId) {
    state.exportTicketId = res.exportTicketId;
  }
  renderOutputDirectorySelection();
});

function collectValidatedExportPayload(): {
  sessionId: string;
  format: "mp4" | "mov";
  quality: "draft" | "standard" | "high";
  fps: FpsFraction;
  crf?: number;
  exportTicketId?: string;
} | null {
  if (!state.session) return null;
  lblExportValidation.textContent = "";

  const exportFps = resolveSelectedExportFps();
  if (!exportFps) {
    lblExportValidation.textContent = UI_STRINGS.exportPanel.needExportFpsError;
    return null;
  }

  const format = selFormat.value as "mp4" | "mov";
  const quality = selQuality.value as "draft" | "standard" | "high";
  let crf: number | undefined;

  if (format === "mp4" && inpCrf.value.trim() !== "") {
    const parsedCrf = Number(inpCrf.value.trim());
    if (!Number.isInteger(parsedCrf) || parsedCrf < 0 || parsedCrf > 51) {
      lblExportValidation.textContent = UI_STRINGS.exportPanel.needValidCrfError;
      return null;
    }
    crf = parsedCrf;
  }

  const ticketId = state.exportTicketId;
  state.exportTicketId = undefined;
  renderOutputDirectorySelection();

  return {
    sessionId: state.session.sessionId,
    format,
    quality,
    fps: exportFps,
    crf,
    exportTicketId: ticketId,
  };
}

function getDisplayQueueStatus(status: RenderQueueItemSnapshot["status"]): string {
  return UI_STRINGS.renderQueue.statusLabels[status] ?? status;
}

function mapRenderStageLabel(rawStage: string | null | undefined, format?: string | null): string {
  const s = (rawStage ?? "").trim().toLowerCase();
  if (!s || s === "queued") return UI_STRINGS.renderProgress.stageQueued;
  if (s === "worker_starting") return UI_STRINGS.renderProgress.stageWorkerStarting;
  if (s === "worker_ready" || s === "worker_init") return UI_STRINGS.renderProgress.stageWorkerReady;
  if (s === "producer_init" || s === "producer initializing") {
    return UI_STRINGS.renderProgress.stageProducerInit;
  }
  if (s === "compile" || s === "compiling composition") {
    return UI_STRINGS.renderProgress.stageCompiling;
  }
  if (s === "browser_launching" || s === "browser launching") {
    return UI_STRINGS.renderProgress.stageBrowserLaunching;
  }
  if (s === "loading_composition" || s === "loading composition") {
    return UI_STRINGS.renderProgress.stageLoadingComposition;
  }
  if (s === "executing_scripts" || s === "executing scripts") {
    return UI_STRINGS.renderProgress.stageExecutingScripts;
  }
  if (s === "registering_timeline" || s === "registering timeline") {
    return UI_STRINGS.renderProgress.stageRegisteringTimeline;
  }
  if (s === "waiting_first_frame" || s === "waiting for first frame") {
    return UI_STRINGS.renderProgress.stageWaitingFirstFrame;
  }
  if (s === "extract_video" || s === "process_audio" || s === "prepare" || s === "preparing") {
    return UI_STRINGS.renderProgress.stagePreparing;
  }
  if (s === "starting" || s === "start_browsers" || s === "starting worker..." || s === "render") {
    return UI_STRINGS.renderProgress.stageStarting;
  }
  if (s === "capture" || s === "capturing" || s === "capturing frames") {
    return UI_STRINGS.renderProgress.stageCapturing;
  }
  if (s === "encode" || s === "encoding") {
    return format
      ? UI_STRINGS.renderProgress.stageEncodingFormat(format.toUpperCase())
      : UI_STRINGS.renderProgress.stageEncoding;
  }
  if (s === "assemble" || s === "finalize" || s === "finalizing") {
    return UI_STRINGS.renderProgress.stageFinalizing;
  }
  if (s === "complete" || s === "completed" || s === "render complete") return UI_STRINGS.renderProgress.stageCompleted;
  if (s === "failed" || s === "error") return UI_STRINGS.renderProgress.stageFailed;
  if (s === "cancelled" || s === "canceled") return UI_STRINGS.renderProgress.stageCancelled;
  return rawStage ?? UI_STRINGS.renderProgress.stagePreparing;
}

function getBatchProgressCounts(snapshot: RenderQueueSnapshot | null): {
  totalJobs: number;
  activeIndex: number;
  completed: number;
  rendering: number;
  queued: number;
  waiting: number;
  failed: number;
  cancelled: number;
} {
  const managed = state.batchRenderState;
  if (managed && managed.totalRequested > 0) {
    // Strictly read every counter from one atomic BatchRenderStateSnapshot so Total = Completed + Rendering + Queued + Waiting + Failed + Cancelled.
    const activeJobIdx = managed.jobs.findIndex((j) => j.status === "rendering");
    const doneOrTerminal = managed.completedCount + managed.failedCount + managed.cancelledCount;
    return {
      totalJobs: managed.totalRequested,
      activeIndex: activeJobIdx >= 0 ? activeJobIdx + 1 : Math.min(managed.totalRequested, doneOrTerminal),
      completed: managed.completedCount,
      rendering: managed.renderingCount,
      queued: managed.queuedCount,
      waiting: managed.waitingForCapacityCount,
      failed: managed.failedCount,
      cancelled: managed.cancelledCount,
    };
  }

  if (!snapshot) {
    return { totalJobs: 0, activeIndex: 0, completed: 0, rendering: 0, queued: 0, waiting: 0, failed: 0, cancelled: 0 };
  }
  const trackedIds = state.batchRun && state.batchRun.jobIds.length > 0 ? new Set(state.batchRun.jobIds) : null;
  const scoped = trackedIds ? snapshot.items.filter((i) => trackedIds.has(i.jobId)) : snapshot.items;
  let completed = 0;
  let rendering = 0;
  let queued = 0;
  let failed = 0;
  let cancelled = 0;
  let activeIdx = 0;

  for (let i = 0; i < scoped.length; i++) {
    const it = scoped[i];
    if (it.status === "complete") completed += 1;
    else if (it.status === "rendering") {
      rendering += 1;
      activeIdx = i + 1;
    } else if (it.status === "queued") queued += 1;
    else if (it.status === "failed") failed += 1;
    else if (it.status === "cancelled") cancelled += 1;
  }

  return {
    totalJobs: scoped.length,
    activeIndex: activeIdx || completed + failed + cancelled,
    completed,
    rendering,
    queued,
    waiting: 0,
    failed,
    cancelled,
  };
}

function updateBatchProgressBanner(snapshot: RenderQueueSnapshot | null): void {
  const counts = getBatchProgressCounts(snapshot);
  const managed = state.batchRenderState;
  if (managed && managed.totalRequested > 0) {
    lblRenderBatchCounts.textContent = UI_STRINGS.renderProgress.unifiedBatchCounts(
      counts.totalJobs,
      counts.completed,
      counts.rendering,
      counts.queued,
      counts.waiting,
      counts.failed,
      counts.cancelled
    );
  } else {
    lblRenderBatchCounts.textContent = UI_STRINGS.renderProgress.batchCounts(
      counts.completed,
      counts.rendering,
      counts.queued,
      counts.failed
    );
  }

  const managedStillRunning =
    managed !== null &&
    (managed.status === "running" ||
      managed.status === "cancelling" ||
      managed.waitingForCapacityCount > 0 ||
      managed.renderingCount > 0 ||
      managed.queuedCount > 0);

  if (counts.rendering > 0 || counts.queued > 0 || counts.waiting > 0 || managedStillRunning) {
    const label =
      counts.totalJobs > 1
        ? UI_STRINGS.renderProgress.batchBannerBatch
        : UI_STRINGS.renderProgress.batchBannerRender;
    const idx = counts.rendering > 0 ? counts.activeIndex : Math.min(Math.max(1, counts.totalJobs), counts.completed + counts.failed + counts.cancelled + 1);
    lblRenderBatchHeader.textContent = `${label} · ${idx}/${Math.max(1, counts.totalJobs)}`;
  } else if (managed && managed.status === "cancelled") {
    lblRenderBatchHeader.textContent = `${UI_STRINGS.renderProgress.batchBannerBatchCancelled} · ${managed.completedCount}/${managed.totalRequested}`;
  } else if (state.lastBatchSummary && state.lastBatchSummary.totalJobs > 0) {
    lblRenderBatchHeader.textContent =
      state.lastBatchSummary.totalJobs > 1
        ? `${UI_STRINGS.renderProgress.batchBannerBatchComplete} · ${state.lastBatchSummary.completed}/${state.lastBatchSummary.totalJobs}`
        : `${UI_STRINGS.renderProgress.batchBannerDone} · ${state.lastBatchSummary.completed}/${state.lastBatchSummary.totalJobs}`;
  } else {
    lblRenderBatchHeader.textContent = UI_STRINGS.renderProgress.headerIdle;
  }
}

function resetProgressBoxForNewActiveJob(activeItem: RenderQueueItemSnapshot): void {
  state.displayedRenderJobId = activeItem.jobId;
  state.activeJobId = activeItem.jobId;
  state.completedJobId = null;
  state.renderStartedAtMs = activeItem.startedAtMs ?? Date.now();
  batchSummaryBox.classList.add("hidden");
  btnOpenOutput.disabled = true;
  progressFill.style.width = "0%";
  lblRenderCompName.textContent = activeItem.compositionTitle || activeItem.title;
  lblRenderStage.textContent = UI_STRINGS.renderProgress.stageStarting;
  lblRenderFrames.textContent = "-";
  lblRenderElapsed.textContent = "0.0s";
  lblRenderThroughput.textContent = UI_STRINGS.renderProgress.throughputEmpty;
  lblRenderOutcome.textContent = UI_STRINGS.renderProgress.renderingItem(activeItem.compositionTitle || activeItem.title);
  lblRenderOutcome.className = "mono";
}

function renderBatchSummaryPanel(snapshot: RenderQueueSnapshot): void {
  const run = state.batchRun;
  if (!run) return;
  const idSet = new Set(run.jobIds);
  const runItems = snapshot.items.filter((i) => idSet.has(i.jobId));
  const finishedAt = run.finishedAtMs ?? Date.now();
  const totalElapsedMs = Math.max(0, finishedAt - run.startedAtMs);
  const completed = runItems.filter((i) => i.status === "complete").length;
  const failed = runItems.filter((i) => i.status === "failed").length;
  const cancelled = runItems.filter((i) => i.status === "cancelled").length;
  const skipped = run.skipped.length;

  state.lastBatchSummary = {
    totalJobs: runItems.length,
    completed,
    failed,
    cancelled,
    skipped,
    totalElapsedMs,
    jobs: runItems.map((i) => ({
      jobId: i.jobId,
      compositionTitle: i.compositionTitle || i.title,
      format: i.format,
      status: i.status,
      outputPath: i.outputPath,
      errorMessage: i.errorMessage,
    })),
    skippedItems: [...run.skipped],
  };

  lblBatchSummaryStats.textContent = UI_STRINGS.renderProgress.batchSummaryLine(
    runItems.length,
    completed,
    failed,
    cancelled,
    skipped,
    (totalElapsedMs / 1000).toFixed(2)
  );

  listBatchSummaryItems.innerHTML = "";
  for (const job of state.lastBatchSummary.jobs) {
    const row = document.createElement("div");
    row.className = "log-row";
    const statusClass =
      job.status === "complete" ? "text-ok" : job.status === "failed" ? "text-err" : "text-warn";
    const head = document.createElement("div");
    head.className = statusClass;
    head.textContent = `[${getDisplayQueueStatus(job.status as RenderQueueItemSnapshot["status"]).toUpperCase()}] ${job.compositionTitle} (${job.format.toUpperCase()})`;
    row.appendChild(head);

    const outLine = document.createElement("div");
    outLine.style.color = "var(--text-muted)";
    outLine.textContent = job.outputPath;
    row.appendChild(outLine);

    if (job.errorMessage) {
      const errLine = document.createElement("div");
      errLine.className = "text-err";
      errLine.textContent = UI_STRINGS.renderProgress.batchErrorLine(job.errorMessage);
      row.appendChild(errLine);
    }
    listBatchSummaryItems.appendChild(row);
  }

  for (const s of state.lastBatchSummary.skippedItems) {
    const row = document.createElement("div");
    row.className = "log-row text-warn";
    row.textContent = UI_STRINGS.renderProgress.batchSkippedLine(s.title, s.reason);
    listBatchSummaryItems.appendChild(row);
  }

  batchSummaryBox.classList.remove("hidden");
  updateBatchProgressBanner(snapshot);
}

function renderBatchSummaryFromManagedState(batchState: BatchRenderStateSnapshot): void {
  const finishedAt = batchState.finishedAtMs ?? Date.now();
  const totalElapsedMs = Math.max(0, finishedAt - batchState.startedAtMs);
  state.lastBatchSummary = {
    totalJobs: batchState.totalRequested,
    completed: batchState.completedCount,
    failed: batchState.failedCount,
    cancelled: batchState.cancelledCount,
    skipped: batchState.skippedCount,
    totalElapsedMs,
    jobs: batchState.jobs.map((j) => ({
      jobId: j.jobId,
      compositionTitle: j.compositionTitle,
      format: j.format,
      status: j.status,
      outputPath: j.outputPath,
      errorMessage: j.errorMessage,
    })),
    skippedItems: batchState.skippedItems.map((s) => ({ ...s })),
  };

  lblBatchSummaryStats.textContent = UI_STRINGS.renderProgress.batchSummaryLine(
    batchState.totalRequested,
    batchState.completedCount,
    batchState.failedCount,
    batchState.cancelledCount,
    batchState.skippedCount,
    (totalElapsedMs / 1000).toFixed(2)
  );

  listBatchSummaryItems.innerHTML = "";
  for (const job of state.lastBatchSummary.jobs) {
    const row = document.createElement("div");
    row.className = "log-row";
    const statusClass =
      job.status === "complete" ? "text-ok" : job.status === "failed" ? "text-err" : "text-warn";
    const head = document.createElement("div");
    head.className = statusClass;
    head.textContent = `[${getDisplayQueueStatus(job.status as RenderQueueItemSnapshot["status"]).toUpperCase()}] ${job.compositionTitle} (${job.format.toUpperCase()})`;
    row.appendChild(head);

    const outLine = document.createElement("div");
    outLine.style.color = "var(--text-muted)";
    outLine.textContent = job.outputPath;
    row.appendChild(outLine);

    if (job.errorMessage) {
      const errLine = document.createElement("div");
      errLine.className = "text-err";
      errLine.textContent = UI_STRINGS.renderProgress.batchErrorLine(job.errorMessage);
      row.appendChild(errLine);
    }
    listBatchSummaryItems.appendChild(row);
  }

  for (const s of state.lastBatchSummary.skippedItems) {
    const row = document.createElement("div");
    row.className = "log-row text-warn";
    row.textContent = UI_STRINGS.renderProgress.batchSkippedLine(s.title, s.reason);
    listBatchSummaryItems.appendChild(row);
  }

  batchSummaryBox.classList.remove("hidden");
  updateBatchProgressBanner(state.queueSnapshot);
}

function applyBatchRenderState(batchState: BatchRenderStateSnapshot | null): void {
  if (state.isDisposed) return;
  state.batchRenderState = batchState;
  if (!batchState) {
    batchLiveBox.classList.add("hidden");
    btnCancelBatch.disabled = true;
    return;
  }

  const isRunning = batchState.status === "running" || batchState.status === "cancelling";
  state.batchRun = {
    active: isRunning,
    startedAtMs: batchState.startedAtMs,
    finishedAtMs: batchState.finishedAtMs,
    jobIds: batchState.jobs.map((j) => j.jobId),
    skipped: batchState.skippedItems.map((s) => ({ ...s })),
  };

  if (batchState.totalRequested > 0 || batchState.skippedCount > 0) {
    batchLiveBox.classList.remove("hidden");
  } else {
    batchLiveBox.classList.add("hidden");
  }

  lblBatchOverview.textContent = UI_STRINGS.renderProgress.batchOverviewLine(batchState.totalRequested);
  lblBatchCapacityLine.textContent = UI_STRINGS.renderProgress.batchCapacityLine(
    batchState.queuedCount,
    batchState.maxQueueCapacity,
    batchState.renderingCount,
    batchState.waitingForCapacityCount
  );
  btnCancelBatch.disabled = !(batchState.status === "running");

  const elapsedSec = (((batchState.finishedAtMs ?? Date.now()) - batchState.startedAtMs) / 1000).toFixed(2);
  if (batchState.status === "completed" || batchState.status === "cancelled") {
    lblBatchActivityNote.textContent = UI_STRINGS.renderProgress.batchSummaryLine(
      batchState.totalRequested,
      batchState.completedCount,
      batchState.failedCount,
      batchState.cancelledCount,
      batchState.skippedCount,
      elapsedSec
    );
    state.displayedRenderJobId = null;
    renderBatchSummaryFromManagedState(batchState);
    if (batchState.status === "cancelled") {
      lblRenderStage.textContent = UI_STRINGS.renderProgress.stageCancelled;
      lblRenderOutcome.textContent = UI_STRINGS.renderProgress.batchCancelledNote(
        batchState.jobs.filter((j) => j.status === "cancelled" && j.errorMessage?.includes("sebelum masuk antrean")).length
      );
      lblRenderOutcome.className = "mono text-warn";
    }
  } else {
    batchSummaryBox.classList.add("hidden");
    const liveCounters = UI_STRINGS.renderProgress.batchLiveCountersLine(
      batchState.completedCount,
      batchState.renderingCount,
      batchState.queuedCount,
      batchState.waitingForCapacityCount,
      batchState.failedCount,
      batchState.cancelledCount
    );
    lblBatchActivityNote.textContent = batchState.lastTransitionNote
      ? `${batchState.lastTransitionNote} · ${liveCounters}`
      : liveCounters;
  }

  updateBatchProgressBanner(state.queueSnapshot);
}

function formatLogTimestamp(iso: string | null | undefined, fallbackText: string): string {
  if (!iso) return fallbackText;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toISOString().replace("T", " ").slice(0, 23) + "Z";
}

function renderSelectedJobLog(): void {
  const log = state.selectedJobLog;
  if (!log) {
    lblLogSelectedJob.textContent = state.selectedLogJobId
      ? state.selectedLogJobId.slice(-14)
      : UI_STRINGS.renderLogs.noneSelected;
    lblLogSelectedJob.title = state.selectedLogJobId ?? "";
    lblLogIdentity.textContent = `${UI_STRINGS.renderLogs.identityComp}: - · ${UI_STRINGS.renderLogs.identityJobId}: ${state.selectedLogJobId ?? "-"} · ${UI_STRINGS.renderLogs.identitySessionId}: -`;
    btnExportJobLog.disabled = true;
    lblLogMetaLine.textContent = state.selectedLogJobId
      ? UI_STRINGS.renderLogs.logUnavailableDetail
      : UI_STRINGS.renderLogs.selectPrompt;
    lblLogTruncationWarn.classList.add("hidden");
    lblLogTruncationWarn.textContent = "";
    listRenderLogs.innerHTML = "";
    listRenderLogs.textContent = state.selectedLogJobId
      ? UI_STRINGS.renderLogs.logUnavailableShort
      : UI_STRINGS.renderLogs.noLogSelected;
    return;
  }

  lblLogSelectedJob.textContent = log.jobId.slice(-14);
  lblLogSelectedJob.title = log.jobId;
  btnExportJobLog.disabled = state.selectedLogJobId !== log.jobId;
  const startText = formatLogTimestamp(log.startedAt ?? log.createdAt, UI_STRINGS.renderLogs.notStarted);
  const endText = formatLogTimestamp(
    log.finishedAt,
    log.status === "rendering" || log.status === "queued"
      ? UI_STRINGS.renderLogs.stillRunning
      : "-"
  );
  lblLogIdentity.textContent =
    `${UI_STRINGS.renderLogs.identityComp}: ${log.title} · ` +
    `${UI_STRINGS.renderLogs.identityJobId}: ${log.jobId} · ` +
    `${UI_STRINGS.renderLogs.identitySessionId}: ${log.sessionId ?? "T/A"}\n` +
    `${UI_STRINGS.renderLogs.identityStatus}: ${getDisplayQueueStatus(log.status).toUpperCase()} · ` +
    `${UI_STRINGS.renderLogs.identityStart}: ${startText} · ` +
    `${UI_STRINGS.renderLogs.identityEnd}: ${endText}`;
  const exitText = log.workerExitCode !== null ? `exit=${log.workerExitCode}` : "exit=T/A";
  const wStderrText = `workerStderr=${log.workerStderrStatus}`;
  const ffStderrText = `ffmpegStderr=${log.ffmpegStderrStatus}`;
  lblLogMetaLine.textContent = `${getDisplayQueueStatus(log.status).toUpperCase()} · ${exitText} · ${wStderrText} · ${ffStderrText}`;

  if (log.truncated) {
    lblLogTruncationWarn.textContent = UI_STRINGS.renderLogs.truncationWarn(
      log.droppedEntryCount,
      log.maxEntriesPerJob
    );
    lblLogTruncationWarn.classList.remove("hidden");
  } else {
    lblLogTruncationWarn.classList.add("hidden");
    lblLogTruncationWarn.textContent = "";
  }

  listRenderLogs.innerHTML = "";
  if (log.entries.length === 0) {
    listRenderLogs.textContent = UI_STRINGS.renderLogs.noEntriesYet;
    return;
  }

  for (const entry of log.entries) {
    const row = document.createElement("div");
    row.className = `log-row log-level-${entry.level}`;
    const timePart = entry.timestamp.slice(11, 23);
    const stagePart = entry.stage ? `[${entry.stage}] ` : "";
    row.textContent = `${timePart} [${entry.level.toUpperCase()}] ${entry.event} ${stagePart}- ${entry.message}`;
    if (entry.metadata && Object.keys(entry.metadata).length > 0) {
      const metaSpan = document.createElement("div");
      metaSpan.style.color = "var(--text-dim)";
      metaSpan.style.paddingLeft = "10px";
      metaSpan.textContent = JSON.stringify(entry.metadata);
      row.appendChild(metaSpan);
    }
    listRenderLogs.appendChild(row);
  }
}

async function selectLogJob(jobId: string, options: { manual?: boolean } = {}): Promise<void> {
  if (state.isDisposed) return;
  if (options.manual !== undefined) {
    state.logSelectionLockedByUser = options.manual;
  }
  state.selectedLogJobId = jobId;
  state.selectedJobLog = state.selectedJobLog?.jobId === jobId ? state.selectedJobLog : null;
  lblLogExportStatus.textContent = "";
  renderQueueItemsList();
  renderSelectedJobLog();

  try {
    const summary = await window.mfStudio.getRenderJobLog(jobId);
    if (state.isDisposed || state.selectedLogJobId !== jobId) return;
    state.selectedJobLog = summary;
    renderSelectedJobLog();
  } catch (err: unknown) {
    if (state.isDisposed || state.selectedLogJobId !== jobId) return;
    state.selectedJobLog = null;
    renderSelectedJobLog();
    lblLogMetaLine.textContent = UI_STRINGS.renderLogs.logUnavailableErr(
      err instanceof Error ? err.message : String(err)
    );
  }
}

function renderQueueItemsList(): void {
  const snap = state.queueSnapshot;
  listRenderQueue.innerHTML = "";
  if (!snap || snap.items.length === 0) {
    listRenderQueue.textContent = UI_STRINGS.renderQueue.emptyText;
    return;
  }

  for (const item of snap.items) {
    const card = document.createElement("div");
    card.className = `queue-item${item.jobId === state.selectedLogJobId ? " selected" : ""}`;
    card.dataset.jobId = item.jobId;

    const topRow = document.createElement("div");
    topRow.className = "queue-row";

    const outName = item.outputPath.split(/[\\/]/).pop() || item.jobId;
    const compPrefix = item.compositionTitle ? `[${item.compositionTitle}] ` : "";
    const titleSpan = document.createElement("span");
    titleSpan.className = "mono tree-label";
    titleSpan.title = `${compPrefix}${item.jobId}\n${outName}`;
    titleSpan.textContent = `${compPrefix}${outName}`;

    const pill = document.createElement("span");
    pill.className = `pill pill-${item.status}`;
    pill.textContent = getDisplayQueueStatus(item.status);

    topRow.appendChild(titleSpan);
    topRow.appendChild(pill);
    card.appendChild(topRow);

    const subRow = document.createElement("div");
    subRow.className = "queue-row";
    subRow.style.fontSize = "10px";
    subRow.style.color = "var(--text-muted)";

    const prog = state.activeProgressByJobId[item.jobId];
    let infoText = `${item.format.toUpperCase()} · ${item.fps.num}/${item.fps.den} fps`;
    if (item.status === "rendering" && prog) {
      if (prog.framesRendered !== null && prog.totalFrames !== null) {
        infoText += ` · ${prog.framesRendered}/${prog.totalFrames}`;
      } else {
        infoText += ` · ${Math.round(prog.progress * 100)}%`;
      }
    } else if (item.status === "failed" && item.errorMessage) {
      infoText += ` · ${item.errorMessage.slice(0, 42)}`;
    } else if (item.status === "cancelled" && item.cancelReason) {
      infoText += ` · ${item.cancelReason}`;
    }

    const infoSpan = document.createElement("span");
    infoSpan.className = "mono tree-label";
    infoSpan.textContent = infoText;
    subRow.appendChild(infoSpan);

    // Terminal items NEVER show an active Cancel button
    if (item.status === "queued" || item.status === "rendering") {
      const cancelBtn = document.createElement("button");
      cancelBtn.textContent = UI_STRINGS.renderQueue.cancelBtn;
      cancelBtn.className = "danger";
      cancelBtn.style.padding = "1px 6px";
      cancelBtn.style.fontSize = "10px";
      cancelBtn.dataset.cancelJobId = item.jobId;
      cancelBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        cancelBtn.disabled = true;
        void window.mfStudio.cancelQueueItem(item.jobId).catch((err) => {
          lblRenderOutcome.textContent = err instanceof Error ? err.message : String(err);
          lblRenderOutcome.className = "mono text-err";
        });
      });
      subRow.appendChild(cancelBtn);
    }

    card.appendChild(subRow);
    card.addEventListener("click", () => {
      setRightCollapsed(false);
      setRightTab("logs");
      void selectLogJob(item.jobId, { manual: true });
    });
    listRenderQueue.appendChild(card);
  }
}

function applyRenderQueueSnapshot(snapshot: RenderQueueSnapshot): void {
  if (state.isDisposed) return;
  if (typeof snapshot.version === "number" && snapshot.version < state.lastQueueVersion) {
    return; // Reject out-of-order / stale queue snapshot
  }
  state.lastQueueVersion = snapshot.version ?? state.lastQueueVersion;
  state.queueSnapshot = snapshot;

  const c = snapshot.counts;
  const activeOrPending = c.queued + c.rendering;
  badgeRightQueue.textContent = String(snapshot.items.length);
  badgeRightQueue.className =
    activeOrPending > 0 ? "tab-badge attn-info" : c.failed > 0 ? "tab-badge attn-err" : "tab-badge";
  lblQueueSummaryBadge.textContent = UI_STRINGS.renderQueue.badgeShort(snapshot.queuedCount, snapshot.activeCount);
  lblQueueCountsLine.textContent = UI_STRINGS.renderQueue.countsLine(
    c.queued,
    c.rendering,
    c.complete,
    c.failed,
    c.cancelled,
    snapshot.maxCapacity
  );
  btnClearCompleted.disabled = c.complete + c.cancelled + c.failed === 0;

  const activeItem = snapshot.items.find((i) => i.status === "rendering") ?? null;
  if (activeItem) {
    if (!state.batchRun || !state.batchRun.active) {
      state.batchRun = {
        active: true,
        startedAtMs: activeItem.startedAtMs ?? Date.now(),
        finishedAtMs: null,
        jobIds: snapshot.items
          .filter((i) => i.status === "rendering" || i.status === "queued")
          .map((i) => i.jobId),
        skipped: [],
      };
    } else if (!state.batchRun.jobIds.includes(activeItem.jobId)) {
      state.batchRun.jobIds.push(activeItem.jobId);
    }
    for (const qItem of snapshot.items) {
      if (qItem.status === "queued" && !state.batchRun.jobIds.includes(qItem.jobId)) {
        state.batchRun.jobIds.push(qItem.jobId);
      }
    }

    if (state.displayedRenderJobId !== activeItem.jobId) {
      resetProgressBoxForNewActiveJob(activeItem);
    } else {
      state.activeJobId = activeItem.jobId;
      lblRenderCompName.textContent = activeItem.compositionTitle || activeItem.title;
      if (
        lblRenderOutcome.textContent === UI_STRINGS.renderProgress.readyText ||
        lblRenderOutcome.textContent.startsWith("Completed (")
      ) {
        lblRenderOutcome.textContent = UI_STRINGS.renderProgress.renderingItem(
          activeItem.compositionTitle || activeItem.title
        );
        lblRenderOutcome.className = "mono";
      }
    }
    btnCancelRender.disabled = false;
  } else {
    if (!state.renderSubmitInFlight) {
      state.activeJobId = null;
      btnCancelRender.disabled = true;
    }
    const nextQueued = snapshot.items.find((i) => i.status === "queued") ?? null;
    if (nextQueued) {
      if (!state.batchRun || !state.batchRun.active) {
        state.batchRun = {
          active: true,
          startedAtMs: Date.now(),
          finishedAtMs: null,
          jobIds: snapshot.items.filter((i) => i.status === "queued").map((i) => i.jobId),
          skipped: [],
        };
      } else if (!state.batchRun.jobIds.includes(nextQueued.jobId)) {
        state.batchRun.jobIds.push(nextQueued.jobId);
      }
      if (state.displayedRenderJobId === null || lblRenderStage.textContent === UI_STRINGS.renderProgress.stageCompleted) {
        batchSummaryBox.classList.add("hidden");
        lblRenderCompName.textContent = nextQueued.compositionTitle || nextQueued.title;
        lblRenderStage.textContent = UI_STRINGS.renderProgress.stageQueued;
        lblRenderFrames.textContent = "-";
        progressFill.style.width = "0%";
        lblRenderOutcome.textContent = UI_STRINGS.renderProgress.outcomeQueued(
          nextQueued.compositionTitle || nextQueued.title
        );
        lblRenderOutcome.className = "mono";
      }
    } else if (state.batchRun && state.batchRun.active && snapshot.activeCount === 0 && snapshot.queuedCount === 0) {
      const managedPending =
        state.batchRenderState !== null &&
        (state.batchRenderState.status === "running" ||
          state.batchRenderState.status === "cancelling" ||
          state.batchRenderState.waitingForCapacityCount > 0);
      if (!managedPending) {
        state.batchRun.active = false;
        state.batchRun.finishedAtMs = Date.now();
        state.displayedRenderJobId = null;
        if (state.batchRenderState) {
          renderBatchSummaryFromManagedState(state.batchRenderState);
        } else {
          renderBatchSummaryPanel(snapshot);
        }
      }
    }
  }

  updateBatchProgressBanner(snapshot);

  const newlyAppearedItems = snapshot.items.filter((it) => !knownQueueJobIds.has(it.jobId));
  for (const it of snapshot.items) {
    knownQueueJobIds.add(it.jobId);
  }
  const activeSessionId = state.session?.sessionId ?? null;
  const newestItem =
    newlyAppearedItems.length > 0 ? newlyAppearedItems[newlyAppearedItems.length - 1] : null;
  const currentSessionLatest = activeSessionId
    ? [...snapshot.items].reverse().find((it) => it.sessionId === activeSessionId) ?? null
    : null;

  let nextAutoLogJobId: string | null = null;
  if (
    newestItem &&
    (!state.logSelectionLockedByUser || (activeSessionId !== null && newestItem.sessionId === activeSessionId))
  ) {
    nextAutoLogJobId = newestItem.jobId;
  } else if (activeItem && !state.logSelectionLockedByUser && state.selectedLogJobId !== activeItem.jobId) {
    nextAutoLogJobId = activeItem.jobId;
  } else if (!state.selectedLogJobId && currentSessionLatest) {
    nextAutoLogJobId = currentSessionLatest.jobId;
  }

  if (nextAutoLogJobId && nextAutoLogJobId !== state.selectedLogJobId) {
    void selectLogJob(nextAutoLogJobId, { manual: false });
  } else {
    renderQueueItemsList();
  }
  syncExportReadyState();
}

function formatThroughputPair(
  ar: RuntimeTelemetrySnapshot["activeRender"]
): { rateText: string; etaText: string } {
  if (!ar) {
    return { rateText: "T/A", etaText: "T/A" };
  }
  const parts: string[] = [];
  if (ar.captureFps !== null) parts.push(UI_STRINGS.statusBar.captureFps(ar.captureFps));
  if (ar.encodeFps !== null) parts.push(UI_STRINGS.statusBar.encodeFps(ar.encodeFps));
  if (parts.length === 0) {
    parts.push(ar.throughputFps !== null ? `${ar.throughputFps} fps` : "T/A");
  }
  return {
    rateText: parts.join(" · "),
    etaText: formatTelemetryMetric(ar.etaSeconds, "s"),
  };
}

function applyRuntimeTelemetry(snap: RuntimeTelemetrySnapshot): void {
  if (state.isDisposed) return;
  if (snap.sampledAtMs < state.lastTelemetrySampledAtMs) {
    return; // Ignore older telemetry packet
  }
  state.lastTelemetrySampledAtMs = snap.sampledAtMs;
  state.telemetry = snap;

  const electronMem =
    snap.memoryStatus === "available" && snap.totalWorkingSetMB !== null
      ? `${snap.totalWorkingSetMB} MB (${snap.processCount}p)`
      : "T/A";
  const rate = formatThroughputPair(snap.activeRender);

  lblStatusTelemetry.textContent = UI_STRINGS.statusBar.telemetryFormat(
    electronMem,
    rate.rateText,
    rate.etaText,
    snap.queue.activeCount,
    snap.queue.queuedCount
  );
  lblRenderThroughput.textContent = UI_STRINGS.statusBar.renderThroughputFormat(rate.rateText, rate.etaText);
}

function applyTerminalResultToProgressBox(res: RenderJobResult): void {
  lblRenderElapsed.textContent = `${(res.wallMs / 1000).toFixed(2)}s`;
  lblRenderThroughput.textContent = UI_STRINGS.renderProgress.throughputEmpty;

  const snapItem = state.queueSnapshot?.items.find((i) => i.jobId === res.jobId);
  if (snapItem) {
    lblRenderCompName.textContent = snapItem.compositionTitle || snapItem.title;
  }

  if (res.status === "complete") {
    state.completedJobId = res.jobId;
    progressFill.style.width = "100%";
    lblRenderStage.textContent = UI_STRINGS.renderProgress.stageCompleted;
    if (res.framesRendered !== null && res.totalFrames !== null) {
      lblRenderFrames.textContent = `${res.framesRendered} / ${res.totalFrames}`;
    }
    lblRenderOutcome.textContent = UI_STRINGS.renderProgress.outcomeCompleted(res.outcome);
    lblRenderOutcome.className = "mono text-ok";
    btnOpenOutput.disabled = false;
  } else if (res.status === "cancelled") {
    lblRenderStage.textContent = UI_STRINGS.renderProgress.stageCancelled;
    lblRenderOutcome.textContent = UI_STRINGS.renderProgress.outcomeCancelled(
      res.errorReason ?? res.errorName ?? "pengguna"
    );
    lblRenderOutcome.className = "mono text-warn";
  } else {
    lblRenderStage.textContent = UI_STRINGS.renderProgress.stageFailed;
    lblRenderOutcome.textContent = UI_STRINGS.renderProgress.outcomeFailed(
      res.errorName ?? UI_STRINGS.renderProgress.stageError,
      res.errorMessage ?? ""
    );
    lblRenderOutcome.className = "mono text-err";
  }
}

let enqueueRequestInFlight = false;

btnRender.addEventListener("click", async () => {
  if (state.renderSubmitInFlight || enqueueRequestInFlight) return;
  const payload = collectValidatedExportPayload();
  if (!payload) return;

  state.renderSubmitInFlight = true;
  setRightCollapsed(false);
  setRightTab("export");
  state.completedJobId = null;
  state.displayedRenderJobId = null;
  state.logSelectionLockedByUser = false;
  state.selectedLogJobId = null;
  state.selectedJobLog = null;
  renderSelectedJobLog();
  renderQueueItemsList();
  state.renderStartedAtMs = Date.now();
  if (state.batchRenderState && (state.batchRenderState.status === "completed" || state.batchRenderState.status === "cancelled")) {
    applyBatchRenderState(null);
  }
  if (!state.batchRun || !state.batchRun.active) {
    state.batchRun = { active: true, startedAtMs: Date.now(), finishedAtMs: null, jobIds: [], skipped: [] };
  }
  batchSummaryBox.classList.add("hidden");
  btnRender.disabled = true;
  btnCancelRender.disabled = false;
  btnOpenOutput.disabled = true;
  progressFill.style.width = "0%";
  lblRenderCompName.textContent = state.workspace?.compositions.find((c) => c.compositionId === state.workspace?.activeCompositionId)?.title ?? state.session?.title ?? "-";
  lblRenderStage.textContent = UI_STRINGS.renderProgress.stageStarting;
  lblRenderFrames.textContent = "-";
  lblRenderElapsed.textContent = "0.0s";
  lblRenderThroughput.textContent = UI_STRINGS.renderProgress.throughputEmpty;
  lblRenderOutcome.textContent = UI_STRINGS.renderProgress.outcomeStarting;
  lblRenderOutcome.className = "mono";

  try {
    const res = await window.mfStudio.startSessionRender(payload);
    if (!state.isDisposed) {
      applyTerminalResultToProgressBox(res);
      if (res?.jobId && (!state.logSelectionLockedByUser || state.selectedLogJobId === res.jobId)) {
        void selectLogJob(res.jobId, { manual: false });
      }
    }
  } catch (err: unknown) {
    if (!state.isDisposed) {
      lblRenderStage.textContent = UI_STRINGS.renderProgress.stageError;
      lblRenderOutcome.textContent = err instanceof Error ? err.message : String(err);
      lblRenderOutcome.className = "mono text-err";
    }
  } finally {
    state.renderSubmitInFlight = false;
    state.activeJobId = null;
    if (!state.isDisposed) {
      syncExportReadyState();
      btnCancelRender.disabled = !(state.queueSnapshot && state.queueSnapshot.activeCount > 0);
    }
  }
});

btnAddToQueue.addEventListener("click", async () => {
  if (enqueueRequestInFlight) return;
  const payload = collectValidatedExportPayload();
  if (!payload) return;

  enqueueRequestInFlight = true;
  btnAddToQueue.disabled = true;
  btnRender.disabled = true;

  try {
    const item = await window.mfStudio.enqueueRenderJob(payload);
    if (!state.isDisposed) {
      if (state.batchRenderState && (state.batchRenderState.status === "completed" || state.batchRenderState.status === "cancelled")) {
        applyBatchRenderState(null);
      }
      if (!state.batchRun || !state.batchRun.active) {
        state.batchRun = { active: true, startedAtMs: Date.now(), finishedAtMs: null, jobIds: [item.jobId], skipped: [] };
        batchSummaryBox.classList.add("hidden");
      } else if (!state.batchRun.jobIds.includes(item.jobId)) {
        state.batchRun.jobIds.push(item.jobId);
      }
      if (!state.activeJobId) {
        lblRenderCompName.textContent = item.compositionTitle || item.title;
        lblRenderStage.textContent = UI_STRINGS.renderProgress.stageQueued;
        lblRenderOutcome.textContent = UI_STRINGS.renderProgress.outcomeQueued(
          item.compositionTitle || item.title
        );
        lblRenderOutcome.className = "mono";
      }
      void selectLogJob(item.jobId);
      lblExportValidation.textContent = "";
    }
  } catch (err: unknown) {
    if (!state.isDisposed) {
      lblExportValidation.textContent = err instanceof Error ? err.message : String(err);
    }
  } finally {
    enqueueRequestInFlight = false;
    if (!state.isDisposed) {
      syncExportReadyState();
    }
  }
});

btnQueueAllValid.addEventListener("click", async () => {
  if (enqueueRequestInFlight) return;
  enqueueRequestInFlight = true;
  btnQueueAllValid.disabled = true;
  try {
    const res = await window.mfStudio.enqueueBatchRender("all_valid");
    if (state.isDisposed) return;

    if (res.batchState) {
      applyBatchRenderState(res.batchState);
    } else if (!state.batchRun || !state.batchRun.active) {
      state.batchRun = {
        active: res.enqueuedItems.length > 0,
        startedAtMs: Date.now(),
        finishedAtMs: res.enqueuedItems.length > 0 ? null : Date.now(),
        jobIds: res.enqueuedItems.map((i) => i.jobId),
        skipped: [...res.skipped],
      };
    } else {
      for (const it of res.enqueuedItems) {
        if (!state.batchRun.jobIds.includes(it.jobId)) state.batchRun.jobIds.push(it.jobId);
      }
      state.batchRun.skipped.push(...res.skipped);
    }

    if (res.enqueuedItems.length > 0) {
      batchSummaryBox.classList.add("hidden");
      if (!state.activeJobId) {
        const first = res.enqueuedItems[0];
        lblRenderCompName.textContent = first.compositionTitle || first.title;
        lblRenderStage.textContent = UI_STRINGS.renderProgress.stageQueued;
        lblRenderOutcome.textContent = res.batchState
          ? UI_STRINGS.renderProgress.queuedSummaryStaged(
              res.batchState.totalRequested,
              res.batchState.queuedCount,
              res.batchState.maxQueueCapacity,
              res.batchState.waitingForCapacityCount
            )
          : UI_STRINGS.renderProgress.queuedSummaryCount(res.enqueuedItems.length);
        lblRenderOutcome.className = "mono";
      }
      void selectLogJob(res.enqueuedItems[0].jobId);
    } else if (res.skipped.length > 0 && state.queueSnapshot && !res.batchState) {
      renderBatchSummaryPanel(state.queueSnapshot);
    }

    if (res.skipped.length > 0) {
      lblExportValidation.textContent = UI_STRINGS.renderProgress.queuedSummarySkipped(
        res.batchState ? res.batchState.totalRequested : res.enqueuedItems.length,
        res.skipped.length,
        res.skipped[0].title,
        res.skipped[0].reason
      );
    } else if (res.batchState && res.batchState.totalRequested > 0) {
      lblExportValidation.textContent = UI_STRINGS.renderProgress.queuedSummaryStaged(
        res.batchState.totalRequested,
        res.batchState.queuedCount,
        res.batchState.maxQueueCapacity,
        res.batchState.waitingForCapacityCount
      );
    } else {
      lblExportValidation.textContent =
        res.enqueuedItems.length > 0
          ? UI_STRINGS.renderProgress.queuedSummaryCount(res.enqueuedItems.length)
          : UI_STRINGS.renderProgress.noValidToQueue;
    }
  } catch (err: unknown) {
    if (!state.isDisposed) {
      lblExportValidation.textContent = err instanceof Error ? err.message : String(err);
    }
  } finally {
    enqueueRequestInFlight = false;
    if (!state.isDisposed) {
      syncExportReadyState();
    }
  }
});

btnCancelBatch.addEventListener("click", async () => {
  const batchId = state.batchRenderState?.batchId;
  if (!batchId) return;
  btnCancelBatch.disabled = true;
  try {
    const res = await window.mfStudio.cancelBatchRender(batchId);
    if (!state.isDisposed && res?.batchState) {
      applyBatchRenderState(res.batchState);
    }
  } catch (err: unknown) {
    if (!state.isDisposed) {
      lblExportValidation.textContent = err instanceof Error ? err.message : String(err);
    }
  }
});

btnCancelRender.addEventListener("click", async () => {
  const targetJob = state.activeJobId ?? state.queueSnapshot?.items.find((i) => i.status === "rendering")?.jobId;
  if (!targetJob) return;
  await window.mfStudio.cancelQueueItem(targetJob);
});

btnClearCompleted.addEventListener("click", async () => {
  await window.mfStudio.clearFinishedQueueItems();
});

btnExportJobLog.addEventListener("click", async () => {
  const targetJobId = state.selectedLogJobId;
  if (!targetJobId || !state.selectedJobLog || state.selectedJobLog.jobId !== targetJobId) {
    btnExportJobLog.disabled = true;
    lblLogExportStatus.textContent = UI_STRINGS.renderLogs.explicitSelectionRequired;
    lblLogExportStatus.className = "mono text-warn";
    return;
  }
  btnExportJobLog.disabled = true;
  lblLogExportStatus.textContent = UI_STRINGS.renderLogs.openingSaveDialog;
  lblLogExportStatus.className = "mono";
  try {
    const res = await window.mfStudio.exportRenderJobLog(targetJobId);
    if (state.isDisposed) return;
    if (res.canceled) {
      lblLogExportStatus.textContent = UI_STRINGS.renderLogs.exportCanceled;
      lblLogExportStatus.className = "mono text-warn";
    } else if (res.ok) {
      lblLogExportStatus.textContent = UI_STRINGS.renderLogs.exportSuccess(
        res.exportedFileName ?? "render-log.json"
      );
      lblLogExportStatus.className = "mono text-ok";
    } else {
      lblLogExportStatus.textContent = UI_STRINGS.renderLogs.exportFailed(
        res.error ?? UI_STRINGS.leftPanel.inspUnknown
      );
      lblLogExportStatus.className = "mono text-err";
    }
  } catch (err: unknown) {
    if (!state.isDisposed) {
      lblLogExportStatus.textContent = UI_STRINGS.renderLogs.exportError(
        err instanceof Error ? err.message : String(err)
      );
      lblLogExportStatus.className = "mono text-err";
    }
  } finally {
    if (!state.isDisposed) {
      btnExportJobLog.disabled = !state.selectedJobLog || state.selectedJobLog.jobId !== state.selectedLogJobId;
    }
  }
});

btnOpenOutput.addEventListener("click", async () => {
  if (!state.completedJobId) return;
  await window.mfStudio.openOutputLocation(state.completedJobId);
});

const activeCleanupFns: Array<() => void> = [];

function disposeUiListeners(): void {
  state.isDisposed = true;
  while (activeCleanupFns.length > 0) {
    const fn = activeCleanupFns.pop();
    try {
      fn?.();
    } catch {
      // Best-effort cleanup
    }
  }
}

function bindStudioListeners(): void {
  while (activeCleanupFns.length > 0) {
    const fn = activeCleanupFns.pop();
    try {
      fn?.();
    } catch {
      // Ignore cleanup failures
    }
  }
  state.isDisposed = false;

  activeCleanupFns.push(
    window.mfStudio.onRenderProgress((ev: RenderProgressEvent) => {
      if (state.isDisposed) return;
      const queueItem = state.queueSnapshot?.items.find((i) => i.jobId === ev?.jobId) ?? null;
      const mappedStage = mapRenderStageLabel(ev?.stageCode ?? ev?.currentStage, queueItem?.format);

      if (ev?.jobId) {
        if (state.displayedRenderJobId !== ev.jobId) {
          state.displayedRenderJobId = ev.jobId;
          state.activeJobId = ev.jobId;
          state.completedJobId = null;
          state.renderStartedAtMs = queueItem?.startedAtMs ?? Date.now();
          batchSummaryBox.classList.add("hidden");
          progressFill.style.width = "0%";
          lblRenderFrames.textContent = "-";
        }
        state.activeProgressByJobId[ev.jobId] = {
          stage: mappedStage,
          framesRendered: typeof ev.framesRendered === "number" ? ev.framesRendered : null,
          totalFrames: typeof ev.totalFrames === "number" && ev.totalFrames > 0 ? ev.totalFrames : null,
          progress: typeof ev.progress === "number" ? ev.progress : 0,
        };
      }
      if (state.renderStartedAtMs === null) {
        state.renderStartedAtMs = queueItem?.startedAtMs ?? Date.now();
      }
      const compName = queueItem?.compositionTitle || queueItem?.title || state.session?.title || "-";
      lblRenderCompName.textContent = compName;
      lblRenderStage.textContent = mappedStage;
      lblRenderOutcome.textContent = UI_STRINGS.renderProgress.renderingStage(compName, mappedStage);
      lblRenderOutcome.className = "mono";

      const doneF = typeof ev?.framesRendered === "number" ? ev.framesRendered : null;
      const totalF = typeof ev?.totalFrames === "number" && ev.totalFrames > 0 ? ev.totalFrames : null;
      if (doneF !== null && totalF !== null) {
        const pct = Math.max(0, Math.min(100, Math.round((doneF / totalF) * 100)));
        lblRenderFrames.textContent = `${doneF} / ${totalF} (${pct}%)`;
        progressFill.style.width = `${pct}%`;
      } else if (typeof ev?.progress === "number") {
        const pct = Math.max(0, Math.min(100, Math.round(ev.progress * 100)));
        progressFill.style.width = `${pct}%`;
      }
      if (state.renderStartedAtMs !== null) {
        lblRenderElapsed.textContent = `${((Date.now() - state.renderStartedAtMs) / 1000).toFixed(1)}s`;
      }
      updateBatchProgressBanner(state.queueSnapshot);
      renderQueueItemsList();
    }),
    window.mfStudio.onRenderComplete((res: RenderJobResult) => {
      if (state.isDisposed || !res) return;
      delete state.activeProgressByJobId[res.jobId];
      state.renderStartedAtMs = null;
      const terminalStatus: RenderQueueItemStatus =
        res.status === "complete" ? "complete" : res.status === "cancelled" ? "cancelled" : "failed";
      if (state.queueSnapshot) {
        const idx = state.queueSnapshot.items.findIndex((i) => i.jobId === res.jobId);
        if (idx !== -1 && state.queueSnapshot.items[idx].status === "rendering") {
          const items = [...state.queueSnapshot.items];
          items[idx] = { ...items[idx], status: terminalStatus, finishedAtMs: Date.now(), result: res };
          state.queueSnapshot = {
            ...state.queueSnapshot,
            activeCount: items.filter((i) => i.status === "rendering").length,
            queuedCount: items.filter((i) => i.status === "queued").length,
            counts: {
              queued: items.filter((i) => i.status === "queued").length,
              rendering: items.filter((i) => i.status === "rendering").length,
              complete: items.filter((i) => i.status === "complete").length,
              cancelled: items.filter((i) => i.status === "cancelled").length,
              failed: items.filter((i) => i.status === "failed").length,
            },
            items,
          };
        }
      }
      const hasRemainingQueue = Boolean(
        state.queueSnapshot &&
          state.queueSnapshot.items.some(
            (i) => i.jobId !== res.jobId && (i.status === "queued" || i.status === "rendering")
          )
      ) || Boolean(
        state.batchRenderState &&
          state.batchRenderState.status === "running" &&
          state.batchRenderState.queuedCount + state.batchRenderState.waitingForCapacityCount > 0
      );
      if (!state.displayedRenderJobId || state.displayedRenderJobId === res.jobId) {
        applyTerminalResultToProgressBox(res);
        if (hasRemainingQueue) {
          lblRenderOutcome.textContent = UI_STRINGS.renderProgress.outcomeAdvancing;
          lblRenderOutcome.className = "mono";
        }
      }
      if (!hasRemainingQueue) {
        if (res.status === "complete") {
          showToast(UI_STRINGS.renderProgress.outcomeCompleted(res.outcome), "ok", 3000);
        } else if (res.status === "failed") {
          showToast(UI_STRINGS.renderProgress.stageFailed, "err", 3500);
        }
      }
      if (res.jobId === state.selectedLogJobId) {
        void selectLogJob(res.jobId);
      }
    }),
    window.mfStudio.onQueueUpdated((snapshot: RenderQueueSnapshot) => {
      applyRenderQueueSnapshot(snapshot);
    }),
    window.mfStudio.onRuntimeTelemetry((snapshot: RuntimeTelemetrySnapshot) => {
      applyRuntimeTelemetry(snapshot);
    }),
    window.mfStudio.onRenderLogUpdated((payload: { jobId: string; entry: RenderLogEntry }) => {
      if (state.isDisposed || !payload || payload.jobId !== state.selectedLogJobId) return;
      if (!state.selectedJobLog) {
        void selectLogJob(payload.jobId);
        return;
      }
      const entries = state.selectedJobLog.entries;
      const last = entries[entries.length - 1];
      if (
        last &&
        last.timestampMs === payload.entry.timestampMs &&
        last.event === payload.entry.event &&
        last.message === payload.entry.message
      ) {
        return;
      }
      if (entries.length >= state.selectedJobLog.maxEntriesPerJob) {
        entries.shift();
        state.selectedJobLog.truncated = true;
        state.selectedJobLog.droppedEntryCount += 1;
      }
      entries.push(payload.entry);
      renderSelectedJobLog();
      if (payload.entry.event === "final_render_summary") {
        void selectLogJob(payload.jobId);
      }
    }),
    window.mfStudio.onWorkspaceUpdated((workspaceSnap: ProjectWorkspaceSnapshot | null) => {
      if (state.isDisposed) return;
      state.workspace = workspaceSnap;
      if (workspaceSnap) {
        state.isDirty = workspaceSnap.isDirty;
      }
      updateProjectChipAndButtons();
      renderCompositionList();
      syncExportReadyState();
      const activeId = workspaceSnap?.activeCompositionId ?? null;
      const activeComp = workspaceSnap?.compositions.find((c) => c.compositionId === activeId) ?? null;
      if (!activeComp) {
        renderDependencyStatus(null);
      } else {
        void refreshActiveDependencyStatus();
      }
    }),
    window.mfStudio.onParityProgress((ev: ParityVerificationProgressEvent) => {
      if (state.isDisposed || !ev) return;
      state.parityProgressState = ev;
      if (ev.stage === "verified" || ev.stage === "failed") {
        state.parityRunInFlight = false;
      }
      if (state.dependencyStatus && state.dependencyStatus.compositionId === ev.compositionId) {
        updateDependencyWorkflowGuide(state.dependencyStatus);
      }
    }),
    window.mfStudio.onBatchImportProgress((ev: BatchImportProgressEvent) => {
      if (state.isDisposed || !ev) return;
      const total = Math.max(ev.total, 1);
      lblBatchProgressCount.textContent = `${ev.completed} / ${ev.total}`;
      batchProgressFill.style.width = `${Math.round((ev.completed / total) * 100)}%`;
      lblBatchCurrentLabel.textContent = UI_STRINGS.leftPanel.batchProcessing(ev.currentLabel);
      setLeftCollapsed(false);
      batchProgressDrawer.classList.remove("hidden");
    }),
    window.mfStudio.onExternalSnapshotBatchProgress((ev: ExternalSnapshotBatchProgressEvent) => {
      if (state.isDisposed || !ev) return;
      lblExtSnapshotSummary.textContent = UI_STRINGS.deps.externalSnapshot.batchBusyLine(
        ev.completed,
        ev.total,
        ev.currentTitle
      );
    }),
    window.mfStudio.onBatchRenderUpdated((batchState: BatchRenderStateSnapshot) => {
      applyBatchRenderState(batchState);
    }),
    window.mfStudio.onSecurityViolation((ev: any) => {
      if (state.isDisposed) return;
      state.violationCount += 1;
      lblViolationCountBadge.textContent = String(state.violationCount);
      badgeRightLogs.textContent = String(state.violationCount);
      badgeRightLogs.className = "tab-badge attn-err";
      if (state.violationCount === 1) {
        securityLog.innerHTML = "";
      }
      const row = document.createElement("div");
      row.className = "text-err";
      row.textContent = `[${ev?.source ?? "security"}] ${ev?.reason ?? "diblokir"}: ${ev?.url ?? ""}`;
      securityLog.prepend(row);
      showToast(`[Keamanan] ${ev?.reason ?? "Permintaan diblokir"}`, "warn", 3200);
      setRightCollapsed(false);
      setRightTab("logs");
    }),
    window.mfStudio.onLicenseStatusChanged((licStatus: unknown) => {
      if (state.isDisposed || !licStatus) return;
      const typedStatus = licStatus as LicenseStatusSnapshot;
      applyLicenseStatusToUi(typedStatus);
      if (typedStatus.licensed) {
        void loadShowcaseCatalog();
        maybeAutoStartDefaultShowcase(typedStatus);
      }
    }),
    window.mfStudio.onWindowStateChanged((winState: unknown) => {
      if (state.isDisposed || !winState) return;
      applyWindowStateToUi(winState as WindowStateSnapshot);
    })
  );

  const ro = new ResizeObserver(() => {
    syncViewportToMain();
    if (tutorialActive) positionTutorialCard();
  });
  ro.observe(viewportStage);
  const onResize = () => {
    syncViewportToMain();
    if (addProjectMenuOpen) positionToolbarPopover(btnAddToProject, addProjectMenu, "right");
    if (showcaseMenuOpen) positionToolbarPopover(btnShowcaseMenu, showcaseMenuPop, "left");
    if (tutorialActive) positionTutorialCard();
  };
  window.addEventListener("resize", onResize);
  const onDocumentClick = (ev: MouseEvent) => {
    const target = ev.target as Node | null;
    if (target && !btnAddToProject.contains(target) && !addProjectMenu.contains(target)) {
      setAddProjectMenuOpen(false);
    }
    if (target && !btnShowcaseMenu.contains(target) && !showcaseMenuPop.contains(target)) {
      setShowcaseMenuOpen(false);
    }
  };
  const onDocumentKeyDown = (ev: KeyboardEvent) => {
    if (tutorialActive) {
      if (ev.key === "Escape") {
        closeGuidedTour(true);
        return;
      }
      if (ev.key === "ArrowRight") {
        ev.preventDefault();
        if (tutorialStepIndex >= UI_STRINGS.onboarding.steps.length - 1) {
          closeGuidedTour(true);
        } else {
          renderTutorialStep(tutorialStepIndex + 1);
        }
        return;
      }
      if (ev.key === "ArrowLeft" && tutorialStepIndex > 0) {
        ev.preventDefault();
        renderTutorialStep(tutorialStepIndex - 1);
        return;
      }
    }
    if (ev.key === "Escape") {
      if (addProjectMenuOpen) setAddProjectMenuOpen(false);
      if (showcaseMenuOpen) setShowcaseMenuOpen(false);
    }
  };
  const onShowcaseBtnClick = () => {
    const next = !showcaseMenuOpen;
    setShowcaseMenuOpen(next);
    if (next && state.showcaseItems.length === 0) {
      void loadShowcaseCatalog();
    }
  };
  const onOpenDefaultShowcaseClick = () => {
    setShowcaseMenuOpen(false);
    void loadShowcaseItem();
  };
  const onTutorialBtnClick = () => openGuidedTour(0);
  const onTutorialPrevClick = () => {
    if (tutorialStepIndex > 0) renderTutorialStep(tutorialStepIndex - 1);
  };
  const onTutorialNextClick = () => {
    if (tutorialStepIndex >= UI_STRINGS.onboarding.steps.length - 1) {
      closeGuidedTour(true);
    } else {
      renderTutorialStep(tutorialStepIndex + 1);
    }
  };
  const onTutorialSkipClick = () => closeGuidedTour(true);

  const onCopyMachineClick = async () => {
    const res = await window.mfStudio.copyMachineCode();
    if (res?.ok) {
      lblMachineCopyFeedback.textContent = UI_STRINGS.licensing.machineCopied;
      showToast(UI_STRINGS.workspaceUi.toastMachineCopied, "ok");
      setTimeout(() => {
        if (!state.isDisposed) lblMachineCopyFeedback.textContent = "Klik Salin";
      }, 1800);
    }
  };
  const onCopyMachineKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      void onCopyMachineClick();
    }
  };
  const onCopyWaClick = async () => {
    await window.mfStudio.copyAdminWhatsapp();
    setBtnLabel(btnCopyAdminWa, UI_STRINGS.licensing.copyWaDone);
    showToast(UI_STRINGS.workspaceUi.toastWaCopied, "ok");
    setTimeout(() => {
      if (!state.isDisposed) setBtnLabel(btnCopyAdminWa, `${UI_STRINGS.licensing.copyWaBtn} (085157522768)`);
    }, 1800);
  };
  const onOpenWaClick = async () => {
    await window.mfStudio.openAdminWhatsapp();
  };
  const onActivateLicenseClick = async () => {
    const code = txtLicenseCodeInput.value.trim();
    lblLicenseError.textContent = "";
    btnActivateLicense.disabled = true;
    setBtnLabel(btnActivateLicense, UI_STRINGS.licensing.activatingBtn);
    try {
      const res = await window.mfStudio.activateLicense(code);
      if (res.ok) {
        txtLicenseCodeInput.value = "";
        applyLicenseStatusToUi(res.status);
        void loadShowcaseCatalog();
        maybeAutoStartDefaultShowcase(res.status);
        checkAndLaunchFirstRunTour();
      } else {
        lblLicenseError.textContent = res.error ?? "Kode lisensi tidak valid.";
      }
    } catch (err: unknown) {
      lblLicenseError.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      btnActivateLicense.disabled = false;
      setBtnLabel(btnActivateLicense, UI_STRINGS.licensing.activateBtn);
    }
  };

  const onToggleLeftClick = () => setLeftCollapsed(!leftPanelCollapsed);
  const onToggleRightClick = () => setRightCollapsed(!rightPanelCollapsed);
  const onLeftTabProjectClick = () => setLeftTab("project");
  const onLeftTabDepsClick = () => setLeftTab("deps");
  const onLeftTabAnalyzerClick = () => setLeftTab("analyzer");
  const onRightTabExportClick = () => setRightTab("export");
  const onRightTabQueueClick = () => setRightTab("queue");
  const onRightTabLogsClick = () => setRightTab("logs");
  const onHeroPasteClick = () => {
    setLeftCollapsed(false);
    pasteDrawer.classList.remove("hidden");
    txtPasteHtml.focus({ preventScroll: true });
  };
  const onHeroOpenHtmlClick = () => btnOpenHtml.click();
  const onHeroCopyPromptClick = () => btnCopyPrompt.click();

  const onStageDragOver = (ev: DragEvent) => {
    if (!licenseUnlocked) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
    viewportStage.classList.add("drag-over");
  };
  const onStageDragLeave = () => viewportStage.classList.remove("drag-over");
  const onStageDrop = async (ev: DragEvent) => {
    ev.preventDefault();
    viewportStage.classList.remove("drag-over");
    if (!licenseUnlocked) return;
    const files = Array.from(ev.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    const htmlFile = files.find((f) => /\.(html|htm)$/i.test(f.name));
    if (!htmlFile) {
      showToast(UI_STRINGS.workspaceUi.toastDropUnsupported, "warn", 3600);
      return;
    }
    try {
      if (!(await confirmReplaceCurrentSession(UI_STRINGS.dialogs.actionOpenHtml))) return;
      sessionClaimEpoch += 1;
      const htmlText = await htmlFile.text();
      const res = await window.mfStudio.loadPastedHtml(htmlText, htmlFile.name);
      if (res.ok && res.session) {
        applySessionToUi(res.session, null, undefined, undefined, {
          project: state.project,
          workspace: res.workspace ?? state.workspace,
          isDirty: Boolean(res.workspace?.isDirty ?? true),
          dependencyStatus: res.dependencyStatus ?? null,
        });
      } else {
        applySessionToUi(null, res.preflight, undefined, res.analysis);
      }
    } catch {
      showToast(UI_STRINGS.workspaceUi.toastDropReadError, "err");
    }
  };

  let activeDragSide: "left" | "right" | null = null;
  const onLeftSplitterDown = (ev: PointerEvent) => {
    if (leftPanelCollapsed) return;
    ev.preventDefault();
    activeDragSide = "left";
    leftSplitter.classList.add("dragging");
    document.body.classList.add("resizing-panels");
  };
  const onRightSplitterDown = (ev: PointerEvent) => {
    if (rightPanelCollapsed) return;
    ev.preventDefault();
    activeDragSide = "right";
    rightSplitter.classList.add("dragging");
    document.body.classList.add("resizing-panels");
  };
  const onSplitterMove = (ev: PointerEvent) => {
    if (!activeDragSide) return;
    if (activeDragSide === "left") {
      const nextW = Math.max(230, Math.min(520, Math.round(ev.clientX)));
      document.documentElement.style.setProperty("--left-col-w", `${nextW}px`);
    } else {
      const nextW = Math.max(240, Math.min(520, Math.round(window.innerWidth - ev.clientX)));
      document.documentElement.style.setProperty("--right-col-w", `${nextW}px`);
    }
    syncViewportToMain();
  };
  const onSplitterUp = () => {
    if (!activeDragSide) return;
    activeDragSide = null;
    leftSplitter.classList.remove("dragging");
    rightSplitter.classList.remove("dragging");
    document.body.classList.remove("resizing-panels");
    syncViewportToMain();
  };
  const onLeftSplitterDblClick = () => {
    document.documentElement.style.removeProperty("--left-col-w");
    syncViewportToMain();
  };
  const onRightSplitterDblClick = () => {
    document.documentElement.style.removeProperty("--right-col-w");
    syncViewportToMain();
  };

  const onWinMinimizeClick = () => {
    void window.mfStudio.windowMinimize();
  };
  const onWinMaximizeClick = () => {
    void window.mfStudio.windowToggleMaximize().then((ws) => {
      if (!state.isDisposed && ws) applyWindowStateToUi(ws);
    });
  };
  const onWinCloseClick = () => {
    void window.mfStudio.windowClose();
  };

  btnWinMinimize.addEventListener("click", onWinMinimizeClick);
  btnWinMaximize.addEventListener("click", onWinMaximizeClick);
  btnWinClose.addEventListener("click", onWinCloseClick);
  btnToggleLeftPanel.addEventListener("click", onToggleLeftClick);
  btnToggleRightPanel.addEventListener("click", onToggleRightClick);
  btnTabLeftProject.addEventListener("click", onLeftTabProjectClick);
  btnTabLeftDeps.addEventListener("click", onLeftTabDepsClick);
  btnTabLeftAnalyzer.addEventListener("click", onLeftTabAnalyzerClick);
  btnTabRightExport.addEventListener("click", onRightTabExportClick);
  btnTabRightQueue.addEventListener("click", onRightTabQueueClick);
  btnTabRightLogs.addEventListener("click", onRightTabLogsClick);
  btnHeroPaste.addEventListener("click", onHeroPasteClick);
  btnHeroOpenHtml.addEventListener("click", onHeroOpenHtmlClick);
  btnHeroCopyPrompt.addEventListener("click", onHeroCopyPromptClick);
  viewportStage.addEventListener("dragover", onStageDragOver);
  viewportStage.addEventListener("dragleave", onStageDragLeave);
  viewportStage.addEventListener("drop", onStageDrop);
  leftSplitter.addEventListener("pointerdown", onLeftSplitterDown);
  rightSplitter.addEventListener("pointerdown", onRightSplitterDown);
  leftSplitter.addEventListener("dblclick", onLeftSplitterDblClick);
  rightSplitter.addEventListener("dblclick", onRightSplitterDblClick);
  window.addEventListener("pointermove", onSplitterMove);
  window.addEventListener("pointerup", onSplitterUp);

  btnCopyMachineCode.addEventListener("click", onCopyMachineClick);
  btnCopyMachineCode.addEventListener("keydown", onCopyMachineKeyDown);
  btnCopyAdminWa.addEventListener("click", onCopyWaClick);
  btnOpenAdminWa.addEventListener("click", onOpenWaClick);
  btnActivateLicense.addEventListener("click", onActivateLicenseClick);
  btnTutorial.addEventListener("click", onTutorialBtnClick);
  btnShowcaseMenu.addEventListener("click", onShowcaseBtnClick);
  btnOpenDefaultShowcase.addEventListener("click", onOpenDefaultShowcaseClick);
  btnTutorialPrev.addEventListener("click", onTutorialPrevClick);
  btnTutorialNext.addEventListener("click", onTutorialNextClick);
  btnTutorialSkip.addEventListener("click", onTutorialSkipClick);
  document.addEventListener("click", onDocumentClick);
  document.addEventListener("keydown", onDocumentKeyDown);
  activeCleanupFns.push(
    () => ro.disconnect(),
    () => window.removeEventListener("resize", onResize),
    () => btnWinMinimize.removeEventListener("click", onWinMinimizeClick),
    () => btnWinMaximize.removeEventListener("click", onWinMaximizeClick),
    () => btnWinClose.removeEventListener("click", onWinCloseClick),
    () => btnToggleLeftPanel.removeEventListener("click", onToggleLeftClick),
    () => btnToggleRightPanel.removeEventListener("click", onToggleRightClick),
    () => btnTabLeftProject.removeEventListener("click", onLeftTabProjectClick),
    () => btnTabLeftDeps.removeEventListener("click", onLeftTabDepsClick),
    () => btnTabLeftAnalyzer.removeEventListener("click", onLeftTabAnalyzerClick),
    () => btnTabRightExport.removeEventListener("click", onRightTabExportClick),
    () => btnTabRightQueue.removeEventListener("click", onRightTabQueueClick),
    () => btnTabRightLogs.removeEventListener("click", onRightTabLogsClick),
    () => btnHeroPaste.removeEventListener("click", onHeroPasteClick),
    () => btnHeroOpenHtml.removeEventListener("click", onHeroOpenHtmlClick),
    () => btnHeroCopyPrompt.removeEventListener("click", onHeroCopyPromptClick),
    () => viewportStage.removeEventListener("dragover", onStageDragOver),
    () => viewportStage.removeEventListener("dragleave", onStageDragLeave),
    () => viewportStage.removeEventListener("drop", onStageDrop),
    () => leftSplitter.removeEventListener("pointerdown", onLeftSplitterDown),
    () => rightSplitter.removeEventListener("pointerdown", onRightSplitterDown),
    () => leftSplitter.removeEventListener("dblclick", onLeftSplitterDblClick),
    () => rightSplitter.removeEventListener("dblclick", onRightSplitterDblClick),
    () => window.removeEventListener("pointermove", onSplitterMove),
    () => window.removeEventListener("pointerup", onSplitterUp),
    () => btnCopyMachineCode.removeEventListener("click", onCopyMachineClick),
    () => btnCopyMachineCode.removeEventListener("keydown", onCopyMachineKeyDown),
    () => btnCopyAdminWa.removeEventListener("click", onCopyWaClick),
    () => btnOpenAdminWa.removeEventListener("click", onOpenWaClick),
    () => btnActivateLicense.removeEventListener("click", onActivateLicenseClick),
    () => btnTutorial.removeEventListener("click", onTutorialBtnClick),
    () => btnShowcaseMenu.removeEventListener("click", onShowcaseBtnClick),
    () => btnOpenDefaultShowcase.removeEventListener("click", onOpenDefaultShowcaseClick),
    () => btnTutorialPrev.removeEventListener("click", onTutorialPrevClick),
    () => btnTutorialNext.removeEventListener("click", onTutorialNextClick),
    () => btnTutorialSkip.removeEventListener("click", onTutorialSkipClick),
    () => document.removeEventListener("click", onDocumentClick),
    () => document.removeEventListener("keydown", onDocumentKeyDown)
  );
}

bindStudioListeners();
window.addEventListener("beforeunload", disposeUiListeners);
updateExportInspectorVisibility();

void window.mfStudio.getWindowState().then((ws) => {
  if (!state.isDisposed && ws) applyWindowStateToUi(ws);
}).catch(() => {});

void window.mfStudio.getLicenseStatus().then((licStatus) => {
  if (state.isDisposed) return;
  applyLicenseStatusToUi(licStatus);
  if (licStatus.licensed) {
    void loadShowcaseCatalog();
    maybeAutoStartDefaultShowcase(licStatus);
    checkAndLaunchFirstRunTour();
  }
}).catch(() => {});

void window.mfStudio.getRuntimeInfo().then((info) => {
  if (state.isDisposed) return;
  state.runtimeInfo = info;
  const p = info.pinnedRuntime;
  lblRuntimeVersions.textContent = UI_STRINGS.statusBar.versionsFormat(
    p.hyperframesEngineVersion,
    p.hyperframesProducerVersion,
    info.electronVersion ?? p.electronVersion,
    p.chromeHeadlessShellVersion
  );
});

void window.mfStudio.getRenderQueueSnapshot().then((snap) => {
  applyRenderQueueSnapshot(snap);
});

void window.mfStudio.getBatchRenderState().then((batchState) => {
  if (batchState) applyBatchRenderState(batchState);
});

void window.mfStudio.getRuntimeTelemetry().then((snap) => {
  applyRuntimeTelemetry(snap);
});

// Expose read-only UI test inspection hooks strictly without exposing Node/FS
(window as unknown as Record<string, unknown>).__mfWorkbenchUi = {
  getState: () => ({
    sessionId: state.session?.sessionId ?? null,
    viewportMode: state.viewportMode,
    currentFrame: state.currentFrame,
    totalFrames: state.totalFrames,
    effectiveFps: state.effectiveFps,
    seekSupported: state.seekSupported,
    loopEnabled: state.loopEnabled,
    snapEnabled: state.snapEnabled,
    completedJobId: state.completedJobId,
    renderStageText: lblRenderStage.textContent,
    renderOutcomeText: lblRenderOutcome.textContent,
    renderBatchHeaderText: lblRenderBatchHeader.textContent,
    batchRenderState: state.batchRenderState,
    lastBatchSummary: state.lastBatchSummary,
    analysisSummary: state.analysis?.summary ?? null,
    selectedDiagId: state.selectedDiagId,
    activeDiagFilter: state.activeDiagFilter,
    queueSnapshot: state.queueSnapshot,
    selectedLogJobId: state.selectedLogJobId,
    selectedJobLog: state.selectedJobLog,
    logIdentityText: lblLogIdentity.textContent,
    logExportDisabled: btnExportJobLog.disabled,
    startupQueueCapacity: state.runtimeInfo?.queueCapacityPolicy ?? null,
    telemetry: state.telemetry,
    project: state.project,
    workspace: state.workspace,
    dependencyStatus: state.dependencyStatus,
    isDirty: state.isDirty,
    isShowcaseMode: state.isShowcaseMode,
    showcaseItemsCount: state.showcaseItems.length,
    chipProjectStatusText: chipProjectStatus.textContent,
    windowMaximized,
    titleBarVisible: Boolean(titleBar && titleBar.getBoundingClientRect().height > 0),
    activeListenerCount: activeCleanupFns.length,
    isDisposed: state.isDisposed,
  }),
  applySessionStateForTest: (payload: {
    session: PreviewSessionInfo | null;
    project?: ProjectSessionSummary | null;
    workspace?: ProjectWorkspaceSnapshot | null;
    isDirty?: boolean;
    restoredExportSettings?: ProjectExportSettings;
  }) => {
    sessionClaimEpoch += 1;
    applySessionToUi(payload.session, null, undefined, undefined, {
      project: payload.project ?? null,
      workspace: payload.workspace ?? null,
      isDirty: Boolean(payload.isDirty),
      restoredExportSettings: payload.restoredExportSettings,
    });
  },
  rebindListenersForTest: () => bindStudioListeners(),
  disposeListenersForTest: () => disposeUiListeners(),
};
