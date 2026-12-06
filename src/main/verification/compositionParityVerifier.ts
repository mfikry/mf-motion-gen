import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  WebGlParityEvidenceRecord,
  WebGlParitySampleSummary,
} from "../../shared/dependencyContracts.js";
import type {
  ParityVerificationProgressEvent,
  ParityVerificationStage,
} from "../../shared/previewContracts.js";
import type { ProjectExportSettings } from "../../shared/projectContracts.js";
import type { CompositionSourceMode } from "../../shared/previewContracts.js";
import { PINNED_RUNTIME, type FpsFraction, type PreflightResult } from "../../shared/renderContracts.js";
import { UI_STRINGS } from "../../shared/uiStrings.js";
import { computeFileSha256Sync, computeManifestDigestSha256, purgeSessionDirectorySync } from "../import/sessionFsUtils.js";
import {
  collectReferencedRelativePaths,
  validateCompositionPreflight,
} from "../validation/hostPreflightValidator.js";
import type { PreviewContainerManager } from "../preview/previewContainerManager.js";
import type { RenderCoordinator } from "../render/renderCoordinator.js";
import {
  APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR,
  computeFfmpegSsimAndPsnr,
  computeParitySamplePlan,
  computeRgbFrameDifference,
  decodeVideoFrameToPng,
  evaluateParityGateDetails,
  extractRawRgbBuffer,
  normalizePngToResolution,
  probeVideoDetailed,
  type ParityApprovedThreshold,
  type ParityGateEvaluation,
} from "./visualParity.js";

export interface CompositionParityBinding {
  projectId: string;
  compositionId: string;
  sourceContentSha256: string;
  depsLockSha256: string;
  runtimeProfileFingerprint: string;
}

/**
 * Computes a deterministic SHA-256 digest over all composition source/asset files
 * excluding `.mf-deps/` (tracked separately by `depsLockSha256`).
 */
export function computeCompositionSourceContentSha256(
  stageDir: string,
  options?: {
    sourceMode?: CompositionSourceMode;
    entryFile?: string;
    preflight?: PreflightResult;
  }
): string {
  if (!stageDir || !fs.existsSync(stageDir)) {
    return crypto.createHash("sha256").update("missing-stage").digest("hex");
  }
  const realRoot = fs.realpathSync(stageDir);
  const entries: Array<[string, string]> = [];

  // For original_file (single HTML opened directly from a possibly huge folder like Downloads/),
  // hash ONLY the entry HTML + preflight-verified referenced assets — NEVER sweep unrelated sibling files.
  if (options?.sourceMode === "original_file" && options.entryFile) {
    const preflight =
      options.preflight ?? validateCompositionPreflight(realRoot, { entryFile: options.entryFile });
    const relPaths = collectReferencedRelativePaths(realRoot, options.entryFile, preflight)
      .filter((rel) => rel !== ".mf-deps" && !rel.startsWith(".mf-deps/"))
      .sort((a, b) => a.localeCompare(b));
    for (const rel of relPaths) {
      const full = path.resolve(realRoot, ...rel.split("/"));
      if (fs.existsSync(full)) {
        entries.push([rel, computeFileSha256Sync(full)]);
      }
    }
    return computeManifestDigestSha256(entries);
  }

  const walk = (dir: string, prefix: string[]): void => {
    const dirents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of dirents) {
      if (ent.isSymbolicLink()) continue;
      if (prefix.length === 0 && ent.name === ".mf-deps") continue;
      const full = path.join(dir, ent.name);
      const relParts = [...prefix, ent.name];
      if (ent.isDirectory()) {
        walk(full, relParts);
      } else if (ent.isFile()) {
        entries.push([relParts.join("/"), computeFileSha256Sync(full)]);
      }
    }
  };
  walk(realRoot, []);
  return computeManifestDigestSha256(entries);
}

/**
 * Computes the SHA-256 of `.mf-deps/deps.lock.json` on disk (or `"no-deps-lock"` when absent).
 */
export function computeDepsLockSha256(stageDir: string): string {
  if (!stageDir) return "no-deps-lock";
  const lockPath = path.join(stageDir, ".mf-deps", "deps.lock.json");
  if (!fs.existsSync(lockPath)) return "no-deps-lock";
  return computeFileSha256Sync(lockPath);
}

/**
 * Binds parity evidence to the active runtime binaries and composition export configuration.
 */
export function computeExportRuntimeProfileFingerprint(params: {
  width: number | null;
  height: number | null;
  exportSettings: ProjectExportSettings;
  allowlistDigestSha256?: string | null;
}): string {
  const payload = {
    runtime: PINNED_RUNTIME,
    width: params.width ?? null,
    height: params.height ?? null,
    format: params.exportSettings.format,
    quality: params.exportSettings.quality,
    fpsMode: params.exportSettings.fpsMode,
    fps: params.exportSettings.fps
      ? { num: params.exportSettings.fps.num, den: params.exportSettings.fps.den }
      : null,
    crf: params.exportSettings.crf ?? null,
    allowlistDigestSha256: params.allowlistDigestSha256 ?? null,
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function computeCompositionParityBinding(params: {
  projectId: string;
  compositionId: string;
  stageDir: string;
  sourceMode?: CompositionSourceMode;
  entryFile?: string;
  preflight?: PreflightResult;
  width: number | null;
  height: number | null;
  exportSettings: ProjectExportSettings;
  allowlistDigestSha256?: string | null;
}): CompositionParityBinding {
  return {
    projectId: params.projectId,
    compositionId: params.compositionId,
    sourceContentSha256: computeCompositionSourceContentSha256(params.stageDir, {
      sourceMode: params.sourceMode,
      entryFile: params.entryFile,
      preflight: params.preflight,
    }),
    depsLockSha256: computeDepsLockSha256(params.stageDir),
    runtimeProfileFingerprint: computeExportRuntimeProfileFingerprint({
      width: params.width,
      height: params.height,
      exportSettings: params.exportSettings,
      allowlistDigestSha256: params.allowlistDigestSha256,
    }),
  };
}

function selectApprovedThresholdForFormat(
  format: ProjectExportSettings["format"],
  overrideThreshold?: ParityApprovedThreshold
): ParityApprovedThreshold {
  if (overrideThreshold) return overrideThreshold;
  return format === "mov"
    ? APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR.MOV_PRORES_4444
    : APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR.MP4_H264;
}

/**
 * Constructs a verified evidence record ONLY from an actual passing automated parity gate evaluation.
 */
export function mintVerifiedParityEvidence(params: {
  binding: CompositionParityBinding;
  samples: WebGlParitySampleSummary[];
  approvedThreshold: ParityApprovedThreshold;
}): { evidence: WebGlParityEvidenceRecord; evaluation: ParityGateEvaluation } {
  if (!Array.isArray(params.samples) || params.samples.length < 3) {
    throw new Error("PARITY_EVIDENCE_INVALID: At least 3 sampled frames (first, middle, last) are required.");
  }
  const labels = new Set(params.samples.map((s) => s.label));
  if (!labels.has("first") || !labels.has("middle") || !labels.has("last")) {
    throw new Error("PARITY_EVIDENCE_INVALID: Evidence must include first, middle, and last frame samples.");
  }

  const evaluation = evaluateParityGateDetails(params.samples, params.approvedThreshold);
  if (evaluation.status !== "PASS") {
    throw new Error(`PARITY_GATE_FAILED: ${evaluation.reason}`);
  }

  const finitePsnrs = params.samples
    .map((s) => s.psnrDb)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const minSsim = Math.min(...params.samples.map((s) => s.ssimAll));
  const maxMae = Math.max(...params.samples.map((s) => s.maePerChannel));
  const minPsnrDb = finitePsnrs.length > 0 ? Math.min(...finitePsnrs) : null;

  return {
    evaluation,
    evidence: {
      evidenceId: crypto.randomUUID(),
      verifiedAtIso: new Date().toISOString(),
      projectId: params.binding.projectId,
      compositionId: params.binding.compositionId,
      sourceContentSha256: params.binding.sourceContentSha256,
      depsLockSha256: params.binding.depsLockSha256,
      runtimeProfileFingerprint: params.binding.runtimeProfileFingerprint,
      thresholdProfileId: params.approvedThreshold.thresholdProfileId,
      gateStatus: "PASS",
      sampleCount: params.samples.length,
      minSsim,
      minPsnrDb,
      maxMaePerChannel: maxMae,
      samples: params.samples.map((s) => ({ ...s })),
    },
  };
}

/**
 * Cryptographically & structurally validates whether stored parity evidence remains valid
 * for the composition's current files, dependency lock, and export runtime configuration.
 */
export function isWebGlParityEvidenceValid(
  evidence: WebGlParityEvidenceRecord | null | undefined,
  currentBinding: CompositionParityBinding,
  exportFormat: ProjectExportSettings["format"]
): boolean {
  if (!evidence || evidence.gateStatus !== "PASS") return false;
  if (
    evidence.projectId !== currentBinding.projectId ||
    evidence.compositionId !== currentBinding.compositionId ||
    evidence.sourceContentSha256 !== currentBinding.sourceContentSha256 ||
    evidence.depsLockSha256 !== currentBinding.depsLockSha256 ||
    evidence.runtimeProfileFingerprint !== currentBinding.runtimeProfileFingerprint
  ) {
    return false;
  }
  if (!Array.isArray(evidence.samples) || evidence.samples.length < 3) {
    return false;
  }
  const threshold = selectApprovedThresholdForFormat(exportFormat);
  if (evidence.thresholdProfileId !== threshold.thresholdProfileId) {
    return false;
  }
  const recheck = evaluateParityGateDetails(evidence.samples, threshold);
  return recheck.status === "PASS";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function captureNormalizedPreviewFrame(
  previewManager: PreviewContainerManager,
  sessionId: string,
  timeSec: number,
  outPngPath: string,
  width: number,
  height: number
): Promise<string> {
  const session = previewManager.getActiveSession();
  if (!session || session.sessionId !== sessionId) {
    throw new Error("Active preview session changed during automated parity verification.");
  }
  if (typeof session.view.webContents.setBackgroundThrottling === "function") {
    session.view.webContents.setBackgroundThrottling(false);
  }
  previewManager.setViewport({ x: 0, y: 0, width, height }, "100");
  await previewManager.seekPreview(session.sessionId, timeSec);
  await session.view.webContents.executeJavaScript(
    `new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(true); } };
      setTimeout(finish, 90);
      requestAnimationFrame(() => requestAnimationFrame(finish));
    })`
  );
  await sleep(30);
  const img = await session.view.webContents.capturePage();
  const rawPath = `${outPngPath}.raw.png`;
  fs.mkdirSync(path.dirname(outPngPath), { recursive: true });
  fs.writeFileSync(rawPath, img.toPNG());
  normalizePngToResolution(rawPath, outPngPath, width, height);
  fs.rmSync(rawPath, { force: true });
  return outPngPath;
}

/**
 * Executes genuine Main-owned Preview vs Export visual parity verification
 * inside a dedicated offscreen hidden BrowserWindow so the visible Studio
 * Preview layout, bounds, scroll, and timeline position NEVER move or flicker.
 * Returns a cryptographically bound WebGlParityEvidenceRecord on PASS.
 */
export async function runAutomatedCompositionParityVerification(params: {
  projectId: string;
  compositionId: string;
  stageDir: string;
  entryFile: string;
  width: number | null;
  height: number | null;
  compFps: FpsFraction | null;
  exportSettings: ProjectExportSettings;
  previewManager: PreviewContainerManager;
  renderCoordinator: RenderCoordinator;
  approvedThresholdOverride?: ParityApprovedThreshold;
  onStageProgress?: (ev: ParityVerificationProgressEvent) => void;
}): Promise<{
  ok: boolean;
  evidence?: WebGlParityEvidenceRecord;
  evaluation?: ParityGateEvaluation;
  error?: string;
}> {
  const emitStage = (
    stage: ParityVerificationStage,
    message: string,
    sampleLabel?: "first" | "middle" | "last"
  ): void => {
    params.onStageProgress?.({
      compositionId: params.compositionId,
      stage,
      message,
      sampleLabel,
      timestampMs: Date.now(),
    });
  };

  const activeSession = params.previewManager.getActiveSession();
  if (!activeSession || activeSession.compositionId !== params.compositionId) {
    const errMsg = UI_STRINGS.mainMessages.parityNeedsMount;
    emitStage("failed", errMsg);
    return {
      ok: false,
      error: errMsg,
    };
  }

  const effectiveFps: FpsFraction = params.exportSettings.fps ?? params.compFps ?? { num: 30, den: 1 };
  const targetWidth = params.width ?? activeSession.width ?? 640;
  const targetHeight = params.height ?? activeSession.height ?? 360;
  const threshold = selectApprovedThresholdForFormat(
    params.exportSettings.format,
    params.approvedThresholdOverride
  );

  emitStage("preparing", UI_STRINGS.mainMessages.parityPreparingStage);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-parity-gate-"));
  let offscreenHostWindow: import("electron").BrowserWindow | null = null;
  let offscreenPreviewManager: PreviewContainerManager | null = null;

  try {
    emitStage(
      "rendering_export",
      UI_STRINGS.mainMessages.parityExportRenderStage(params.exportSettings.format.toUpperCase())
    );
    const ext = params.exportSettings.format === "mov" ? "mov" : "mp4";
    const outVideoPath = path.join(workDir, `verify.${ext}`);
    const renderRun = await params.renderCoordinator.render({
      jobId: `parity_${params.compositionId}_${Date.now()}`,
      projectId: params.projectId,
      compositionId: params.compositionId,
      stageDir: params.stageDir,
      entryFile: params.entryFile,
      outputPath: outVideoPath,
      format: params.exportSettings.format,
      quality: params.exportSettings.quality,
      fps: effectiveFps,
      crf: params.exportSettings.crf ?? undefined,
      proresProfile: params.exportSettings.format === "mov" ? "4444" : undefined,
      strictness: "strict",
    });

    if (renderRun.execution.result.status !== "complete") {
      const errMsg =
        renderRun.execution.result.errorMessage ??
        UI_STRINGS.mainMessages.parityExportIncomplete(renderRun.execution.result.status);
      emitStage("failed", errMsg);
      return {
        ok: false,
        error: errMsg,
      };
    }

    const probed = probeVideoDetailed(outVideoPath);
    const plan = computeParitySamplePlan(probed.actualFrameCount, effectiveFps);

    emitStage("capturing_preview", UI_STRINGS.mainMessages.parityCaptureSurfaceStage);
    const [{ BrowserWindow }, { PreviewContainerManager: OffscreenPreviewManager }] = await Promise.all([
      import("electron"),
      import("../preview/previewContainerManager.js"),
    ]);

    offscreenHostWindow = new BrowserWindow({
      width: targetWidth,
      height: targetHeight,
      useContentSize: true,
      show: false,
      paintWhenInitiallyHidden: true,
      backgroundColor: "#000000",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        backgroundThrottling: false,
      },
    });

    offscreenPreviewManager = new OffscreenPreviewManager();
    offscreenPreviewManager.attachHostWindow(offscreenHostWindow);
    const mounted = await offscreenPreviewManager.openVerifiedDirectory(params.stageDir, {
      projectId: params.projectId,
      compositionId: params.compositionId,
      entryFile: params.entryFile,
      sourceMode: "working_copy",
      ownsTempDirLifecycle: false,
    });
    if (!mounted.ok) {
      const errMsg = UI_STRINGS.mainMessages.parityCapturePreflightFailed;
      emitStage("failed", errMsg);
      return {
        ok: false,
        error: errMsg,
      };
    }

    const offscreenSession = offscreenPreviewManager.getActiveSession();
    if (!offscreenSession) {
      const errMsg = UI_STRINGS.mainMessages.parityCaptureSessionInitFailed;
      emitStage("failed", errMsg);
      return {
        ok: false,
        error: errMsg,
      };
    }

    offscreenPreviewManager.setViewport({ x: 0, y: 0, width: targetWidth, height: targetHeight }, "100");
    await sleep(60);

    const samples: WebGlParitySampleSummary[] = [];
    for (const point of [plan.samples.first, plan.samples.middle, plan.samples.last]) {
      emitStage(
        "capturing_preview",
        UI_STRINGS.mainMessages.parityCaptureFrameStage(point.label, point.frameIndex),
        point.label
      );
      const prevPng = await captureNormalizedPreviewFrame(
        offscreenPreviewManager,
        offscreenSession.sessionId,
        point.timeSec,
        path.join(workDir, `prev_${point.label}.png`),
        targetWidth,
        targetHeight
      );
      emitStage(
        "comparing_frames",
        UI_STRINGS.mainMessages.parityCompareFrameStage(point.label, point.frameIndex),
        point.label
      );
      const expPng = path.join(workDir, `exp_${point.label}.png`);
      decodeVideoFrameToPng(outVideoPath, point.frameIndex, expPng, "rgb24");

      const rawPrev = extractRawRgbBuffer(prevPng);
      const rawExp = extractRawRgbBuffer(expPng);
      const rgb = computeRgbFrameDifference(rawPrev.data, rawExp.data, targetWidth, targetHeight);
      const ff = computeFfmpegSsimAndPsnr(prevPng, expPng);

      samples.push({
        label: point.label,
        frameIndex: point.frameIndex,
        timeSec: point.timeSec,
        maePerChannel: rgb.maePerChannel,
        rmsePerChannel: rgb.rmsePerChannel,
        pctWithinTol2: rgb.pctWithinTol2,
        pctWithinTol5: rgb.pctWithinTol5,
        ssimAll: ff.ssimAll,
        psnrDb: ff.psnrDb,
        psnrInfinite: ff.psnrInfinite,
      });
    }

    const binding = computeCompositionParityBinding({
      projectId: params.projectId,
      compositionId: params.compositionId,
      stageDir: params.stageDir,
      width: params.width,
      height: params.height,
      exportSettings: params.exportSettings,
    });
    const minted = mintVerifiedParityEvidence({
      binding,
      samples,
      approvedThreshold: threshold,
    });
    emitStage("verified", UI_STRINGS.mainMessages.parityVerifiedStage);
    return {
      ok: true,
      evidence: minted.evidence,
      evaluation: minted.evaluation,
    };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    emitStage("failed", errMsg);
    return {
      ok: false,
      error: errMsg,
    };
  } finally {
    if (offscreenPreviewManager) {
      await offscreenPreviewManager.disposeActiveSession({ preserveWorkingCopy: true }).catch(() => {});
    }
    if (offscreenHostWindow && !offscreenHostWindow.isDestroyed()) {
      try {
        offscreenHostWindow.destroy();
      } catch {
        // Ignore teardown errors
      }
    }
    purgeSessionDirectorySync(workDir);
  }
}
