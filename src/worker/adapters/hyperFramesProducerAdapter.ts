import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyCaptureFailure,
  isFatalCaptureFailure,
  onTrackedChildProcess,
  resolveConfig,
  resolveHeadlessShellPath,
} from "@hyperframes/engine";
import {
  createRenderJob,
  executeRenderJob,
  type ProducerLogger,
  RenderCancelledError,
  RenderQualityError,
} from "@hyperframes/producer";
import {
  ALPHA_REFERENCE_LIMITATION_NOTE,
  PINNED_RUNTIME,
  type AssetProcessingMetrics,
  type RenderJobRequest,
  type RenderJobResult,
  type RenderLogLevel,
  type RenderProgressEvent,
} from "../../shared/renderContracts.js";
import {
  EXPORT_RUNTIME_CSP_META,
  EXPORT_RUNTIME_CSP_VALUE,
  EXPORT_WORKER_SCRIPT_HTTP_CSP,
  injectHtmlHeadPrefix,
  WORKER_LOCKDOWN_SCRIPT_TAG,
} from "../../shared/workerSecurityContracts.js";
import {
  installExportHttpCspHook,
  withExportHttpCspContext,
} from "../security/exportHttpCspInterceptor.js";
import {
  resolveFfmpegBinaryPath,
  resolveFfprobeBinaryPath,
  resolvePinnedChromeCandidates,
} from "../../shared/runtimePaths.js";
import { purgeSessionDirectorySync } from "../../main/import/sessionFsUtils.js";
import {
  collectReferencedRelativePaths,
  validateCompositionPreflight,
} from "../../main/validation/hostPreflightValidator.js";

export interface ProducerRenderCallbacks {
  assertWorkerJobActive: (jobId: string) => void;
  onProgress: (event: RenderProgressEvent) => void;
  onChildProcessTracked?: (pid: number, command?: string) => void;
  onDiagnosticLog?: (level: RenderLogLevel, line: string, stageHint?: string | null) => void;
}

export interface IMotionProducerAdapter {
  readonly pinnedEngineVersion: string;
  readonly pinnedProducerVersion: string;
  render(
    request: RenderJobRequest,
    abortSignal: AbortSignal,
    callbacks: ProducerRenderCallbacks
  ): Promise<RenderJobResult>;
}

/**
 * Resolves the pinned chrome-headless-shell@158.0.8127.36 binary path,
 * preferring an explicit path, MF_CHROME_PATH, the pinned HyperFrames cache location,
 * and finally @hyperframes/engine's own discovery helper.
 */
export function resolvePinnedChromePath(overridePath?: string): string {
  const candidates = resolvePinnedChromeCandidates(overridePath);

  const engineDetected = resolveHeadlessShellPath();
  if (engineDetected) candidates.push(engineDetected);

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Pinned chrome-headless-shell@${PINNED_RUNTIME.chromeHeadlessShellVersion} not found. Checked: ${candidates.join(", ")}`
  );
}

export {
  EXPORT_RUNTIME_CSP_META,
  EXPORT_RUNTIME_CSP_VALUE,
  EXPORT_WORKER_SCRIPT_HTTP_CSP,
};

/**
 * Strips author-supplied CSP meta tags so an untrusted HTML composition cannot weaken
 * or override MF Motion Gen's export runtime CSP, then enforces EXPORT_RUNTIME_CSP_META
 * alongside the synchronous SharedWorker/ServiceWorker lockdown shim.
 */
export function enforceExportRuntimeCspInHtml(html: string): string {
  const withoutAuthorCsp = html.replace(
    /<meta\b[^>]*http-equiv\s*=\s*(?:"Content-Security-Policy"|'Content-Security-Policy'|Content-Security-Policy)[^>]*>/gi,
    ""
  );
  return injectHtmlHeadPrefix(
    withoutAuthorCsp,
    `${EXPORT_RUNTIME_CSP_META}\n  ${WORKER_LOCKDOWN_SCRIPT_TAG}`
  );
}

async function yieldEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

const EXCLUDED_WORKING_COPY_SUBDIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  ".cache",
  "export-stage",
  ".mf-temp",
  "__pycache__",
]);

async function prepareExportIsolatedStage(
  sourceStageDir: string,
  entryFile: string,
  jobId: string,
  options: {
    sourceMode?: "original_file" | "working_copy";
    stagedAssetRelPaths?: string[];
  } = {}
): Promise<{
  isolatedStageDir: string;
  metrics: AssetProcessingMetrics;
  cleanup: () => void;
}> {
  const safeId = jobId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const isolatedStageDir = path.join(os.tmpdir(), "mf-motion-gen", "export-stage", `${safeId}_${Date.now()}`);
  const tStage0 = Date.now();
  let scanDurationMs = 0;

  const realSourceRoot = fs.realpathSync(sourceStageDir);
  let relPathsToCopy = options.stagedAssetRelPaths;

  if (!relPathsToCopy && options.sourceMode !== "working_copy") {
    const tScan0 = Date.now();
    const preflight = validateCompositionPreflight(realSourceRoot, { entryFile });
    relPathsToCopy = collectReferencedRelativePaths(realSourceRoot, entryFile, preflight);
    scanDurationMs = Date.now() - tScan0;
  }

  let stagedFileCount = 0;
  let totalStagedBytes = 0;
  let largestBytes = 0;
  let largestRel: string | null = null;

  try {
    await fs.promises.mkdir(isolatedStageDir, { recursive: true });

    if (relPathsToCopy && relPathsToCopy.length > 0) {
      // Selective referenced-asset staging: copy ONLY entry HTML + verified dependencies/assets.
      const seenLower = new Set<string>();
      for (const rawRel of relPathsToCopy) {
        const cleanRel = rawRel.replace(/\\/g, "/").replace(/^\/+/, "");
        if (!cleanRel || cleanRel.startsWith("..") || path.isAbsolute(cleanRel)) continue;
        const low = cleanRel.toLowerCase();
        if (seenLower.has(low)) continue;
        seenLower.add(low);

        const segs = cleanRel.split("/").filter(Boolean);
        const srcPath = path.resolve(realSourceRoot, ...segs);
        const lstat = await fs.promises.lstat(srcPath);
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          throw new Error(`Unsafe non-regular or symlinked asset rejected during export staging: "${cleanRel}"`);
        }
        const realSrc = await fs.promises.realpath(srcPath);
        const checkRel = path.relative(realSourceRoot, realSrc);
        if (!checkRel || checkRel.startsWith("..") || path.isAbsolute(checkRel)) {
          throw new Error(`Escaped asset path rejected during export staging: "${cleanRel}"`);
        }

        const dstPath = path.join(isolatedStageDir, ...segs);
        await fs.promises.mkdir(path.dirname(dstPath), { recursive: true });
        await fs.promises.copyFile(realSrc, dstPath);

        stagedFileCount += 1;
        totalStagedBytes += lstat.size;
        if (lstat.size >= largestBytes) {
          largestBytes = lstat.size;
          largestRel = cleanRel;
        }
        if (stagedFileCount % 16 === 0) {
          await yieldEventLoop();
        }
      }
    } else {
      // Bounded working_copy staging fallback (excluding any transient/cache folders if present)
      await fs.promises.cp(realSourceRoot, isolatedStageDir, {
        recursive: true,
        dereference: false,
        filter: (src) => {
          const base = path.basename(src).toLowerCase();
          return !EXCLUDED_WORKING_COPY_SUBDIRS.has(base);
        },
      });
      await yieldEventLoop();
      const countStaged = (dir: string, prefix: string[]): void => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          const relParts = [...prefix, ent.name];
          if (ent.isDirectory()) {
            countStaged(full, relParts);
          } else if (ent.isFile()) {
            const sz = fs.statSync(full).size;
            stagedFileCount += 1;
            totalStagedBytes += sz;
            if (sz >= largestBytes) {
              largestBytes = sz;
              largestRel = relParts.join("/");
            }
          }
        }
      };
      countStaged(isolatedStageDir, []);
    }

    const entryPath = path.join(isolatedStageDir, entryFile);
    if (fs.existsSync(entryPath)) {
      const originalHtml = await fs.promises.readFile(entryPath, "utf8");
      const hardenedHtml = enforceExportRuntimeCspInHtml(originalHtml);
      // Source working copy is read-only (0o444); temporarily unlock only this staged entry copy to inject CSP.
      await fs.promises.chmod(entryPath, 0o666);
      await fs.promises.writeFile(entryPath, hardenedHtml, "utf8");
      await fs.promises.chmod(entryPath, 0o444);
    }

    const stagingDurationMs = Date.now() - tStage0;
    const metrics: AssetProcessingMetrics = {
      sourceDirSizeBytesEstimate: null,
      discoveredFileCount: stagedFileCount,
      referencedAssetCount: Math.max(0, stagedFileCount - 1),
      scannedFileCount: stagedFileCount,
      hashedFileCount: 0,
      stagedFileCount,
      totalStagedBytes,
      ignoredDirectoryCount: 0,
      ignoredFileCount: 0,
      scanDurationMs,
      hashDurationMs: 0,
      stagingDurationMs,
      largestProcessedAssetBytes: largestBytes,
      largestProcessedAssetRelPath: largestRel,
      lastCompletedStage: "producer_init",
    };

    return {
      isolatedStageDir,
      metrics,
      cleanup: () => {
        try {
          purgeSessionDirectorySync(isolatedStageDir);
        } catch {
          // Best-effort cleanup
        }
      },
    };
  } catch (err) {
    try {
      purgeSessionDirectorySync(isolatedStageDir);
    } catch {
      // Best-effort cleanup on failure
    }
    throw err;
  }
}

function inferStageFromProducerLog(message: string): string | null {
  const lower = message.toLowerCase();
  if (lower.includes("launching browser") || lower.includes("creating capture session")) {
    return "browser_launching";
  }
  if (lower.includes("waiting for composition to initialize") || lower.includes("opening the film in the browser")) {
    return "loading_composition";
  }
  if (lower.includes("still waiting for browser initialization") || lower.includes("beginframe liveness probe")) {
    return "executing_scripts";
  }
  if (lower.includes("composition ready") || lower.includes("discovering composition duration") || lower.includes("probed composition duration")) {
    return "registering_timeline";
  }
  if (lower.includes("calibrating") || lower.includes("waiting for first frame")) {
    return "waiting_first_frame";
  }
  return null;
}

function mapRawProgressStageCode(
  rawCode: string | null,
  currentStageText: string,
  framesRendered: number
): string | null {
  const code = (rawCode || "").toLowerCase();
  const stageText = currentStageText.toLowerCase();
  if (code === "assemble") return "finalizing";
  if (code === "encode") return "encode";
  if (code === "capture" && framesRendered === 0) return "waiting_first_frame";
  if (!code && (stageText.includes("calibrating") || stageText.includes("startup"))) {
    return "waiting_first_frame";
  }
  return rawCode;
}

function formatProducerLogLine(level: "ERROR" | "WARN" | "INFO" | "DEBUG", message: string, meta?: Record<string, unknown>): string {
  let metaSuffix = "";
  if (meta && Object.keys(meta).length > 0) {
    try {
      metaSuffix = ` ${JSON.stringify(meta)}`;
    } catch {
      metaSuffix = "";
    }
  }
  return `[${level}] ${message}${metaSuffix}`;
}

/**
 * Internal adapter isolating @hyperframes/engine & @hyperframes/producer (pinned 0.9.93)
 * behind MF Motion Gen's own contract. Worker-active assertions remain internal to
 * the worker wrapper and are NEVER passed as an extra argument to executeRenderJob().
 */
export class HyperFramesProducerAdapter implements IMotionProducerAdapter {
  readonly pinnedEngineVersion = PINNED_RUNTIME.hyperframesEngineVersion;
  readonly pinnedProducerVersion = PINNED_RUNTIME.hyperframesProducerVersion;

  async render(
    request: RenderJobRequest,
    abortSignal: AbortSignal,
    callbacks: ProducerRenderCallbacks
  ): Promise<RenderJobResult> {
    const startedAt = Date.now();
    const entryFile = request.entryFile ?? "index.html";
    let lastKnownStage = "producer_init";
    let lastFrames = 0;
    let lastTotalFrames: number | null = null;
    let lastProgressPct = 0;

    const emitStageProgress = (stageCode: string, currentStage: string, progress?: number) => {
      lastKnownStage = stageCode;
      if (typeof progress === "number") {
        lastProgressPct = Math.max(lastProgressPct, progress);
      }
      callbacks.onProgress({
        jobId: request.jobId,
        stageCode,
        stageDone: null,
        stageTotal: null,
        framesRendered: lastFrames,
        totalFrames: lastTotalFrames,
        progress: lastProgressPct,
        currentStage,
        timestampMs: Date.now(),
      });
    };

    callbacks.assertWorkerJobActive(request.jobId);
    emitStageProgress("producer_init", "Producer Initializing", 0.01);
    await yieldEventLoop();

    const resolvedFfmpeg = resolveFfmpegBinaryPath();
    if (path.isAbsolute(resolvedFfmpeg) && fs.existsSync(resolvedFfmpeg) && !process.env.HYPERFRAMES_FFMPEG_PATH) {
      process.env.HYPERFRAMES_FFMPEG_PATH = resolvedFfmpeg;
    }
    const resolvedFfprobe = resolveFfprobeBinaryPath();
    if (path.isAbsolute(resolvedFfprobe) && fs.existsSync(resolvedFfprobe) && !process.env.HYPERFRAMES_FFPROBE_PATH) {
      process.env.HYPERFRAMES_FFPROBE_PATH = resolvedFfprobe;
    }

    const chromePath = resolvePinnedChromePath(request.chromePath);
    const stagedExport = await prepareExportIsolatedStage(request.stageDir, entryFile, request.jobId, {
      sourceMode: request.sourceMode,
      stagedAssetRelPaths: request.stagedAssetRelPaths,
    });
    callbacks.onDiagnosticLog?.(
      "info",
      `[INFO] Staged ${stagedExport.metrics.stagedFileCount} owned asset(s) (${stagedExport.metrics.totalStagedBytes} B) in ${stagedExport.metrics.stagingDurationMs}ms (largest=${stagedExport.metrics.largestProcessedAssetRelPath ?? "none"}:${stagedExport.metrics.largestProcessedAssetBytes}B)`,
      "producer_init"
    );

    const engineConfig = resolveConfig({
      chromePath,
      useDrawElement: false,
      enableBrowserPool: false,
    });

    const format = request.format ?? "mp4";
    const resolvedCrf =
      format === "mp4" && typeof request.crf === "number" && Number.isInteger(request.crf)
        ? request.crf
        : undefined;
    const resolvedProresProfile =
      format === "mov" ? (request.proresProfile ?? "4444") : undefined;

    const bridgedLogger: ProducerLogger = {
      error: (message, meta) => {
        const line = formatProducerLogLine("ERROR", message, meta);
        console.error(line);
        callbacks.onDiagnosticLog?.("error", line, lastKnownStage);
      },
      warn: (message, meta) => {
        const line = formatProducerLogLine("WARN", message, meta);
        console.warn(line);
        callbacks.onDiagnosticLog?.("warning", line, lastKnownStage);
      },
      info: (message, meta) => {
        const line = formatProducerLogLine("INFO", message, meta);
        console.error(line);
        const inferred = inferStageFromProducerLog(message);
        if (inferred && inferred !== lastKnownStage) {
          emitStageProgress(inferred, message);
        }
        callbacks.onDiagnosticLog?.("info", line, inferred ?? lastKnownStage);
      },
      debug: (message, meta) => {
        if (process.env.HF_DEBUG_RENDER === "1") {
          const line = formatProducerLogLine("DEBUG", message, meta);
          console.error(line);
        }
      },
      isLevelEnabled: (lvl) => (lvl === "debug" ? process.env.HF_DEBUG_RENDER === "1" : true),
    };

    const job = createRenderJob({
      fps: request.fps ?? { num: 30, den: 1 },
      quality: request.quality ?? "standard",
      format,
      crf: resolvedCrf,
      workers: request.workers,
      maxRenderMs: request.maxRenderMs,
      strictness: request.strictness ?? "strict",
      entryFile,
      proresProfile: resolvedProresProfile,
      producerConfig: engineConfig,
      logger: bridgedLogger,
    });

    const unsubscribeTracker = onTrackedChildProcess((child) => {
      if (typeof child?.pid === "number") {
        const cmd = Array.isArray(child.spawnargs) ? child.spawnargs.join(" ") : undefined;
        callbacks.onChildProcessTracked?.(child.pid, cmd);
      }
    });

    try {
      callbacks.assertWorkerJobActive(request.jobId);
      installExportHttpCspHook();

      // Exact documented 5-argument public Producer contract: abortSignal is 5th and final argument.
      const { result: completedJob, telemetry: cspTelemetry } = await withExportHttpCspContext(
        async () =>
          executeRenderJob(
            job,
            stagedExport.isolatedStageDir,
            request.outputPath,
            (updatedJob, message) => {
              callbacks.assertWorkerJobActive(request.jobId);
              const framesRendered = updatedJob?.framesRendered ?? 0;
              const totalFrames = updatedJob?.totalFrames ?? null;
              lastFrames = framesRendered;
              if (totalFrames !== null) lastTotalFrames = totalFrames;
              const rawStageText = updatedJob?.currentStage || message || "";
              const stageCode = mapRawProgressStageCode(
                updatedJob?.stageProgress?.code ?? null,
                rawStageText,
                framesRendered
              );
              if (stageCode) lastKnownStage = stageCode;
              lastProgressPct = updatedJob?.progress ?? lastProgressPct;
              callbacks.onProgress({
                jobId: request.jobId,
                stageCode,
                stageDone: updatedJob?.stageProgress?.done ?? null,
                stageTotal: updatedJob?.stageProgress?.total ?? null,
                framesRendered,
                totalFrames,
                progress: lastProgressPct,
                currentStage: rawStageText,
                timestampMs: Date.now(),
              });
            },
            abortSignal
          )
      );

      callbacks.onDiagnosticLog?.(
        "info",
        `[worker][csp] export HTTP headers applied (script=${cspTelemetry.injectedScriptCspCount}, html=${cspTelemetry.injectedHtmlCspCount}, wasm=${cspTelemetry.injectedWasmMimeCount})`,
        lastKnownStage
      );

      const finalJob = completedJob ?? job;
      const outcome = finalJob.outcome ?? "completed";
      const result: RenderJobResult = {
        jobId: request.jobId,
        status: "complete",
        outcome: outcome === "completed_with_warnings" ? "completed_with_warnings" : "completed",
        outputPath: request.outputPath,
        wallMs: Date.now() - startedAt,
        framesRendered: finalJob.framesRendered ?? null,
        totalFrames: finalJob.totalFrames ?? null,
        warnings: (finalJob.warnings ?? []).map((w) => ({
          code: w.code,
          message: w.message,
          stage: w.stage,
        })),
        assetMetrics: {
          ...stagedExport.metrics,
          lastCompletedStage: lastKnownStage,
        },
      };
      if (request.format === "mov") {
        result.alphaLimitationNote = ALPHA_REFERENCE_LIMITATION_NOTE;
      }
      return result;
    } catch (err: unknown) {
      const e = err instanceof Error ? err : new Error(String(err));
      const isCancelled =
        e instanceof RenderCancelledError ||
        e.name === "RenderCancelledError" ||
        abortSignal.aborted;

      const classified = classifyCaptureFailure(err);
      const isFatal = isFatalCaptureFailure(classified);
      const reason =
        e instanceof RenderCancelledError ? e.reason : isCancelled ? "aborted" : undefined;

      return {
        jobId: request.jobId,
        status: isCancelled ? "cancelled" : "failed",
        outcome: isCancelled ? "cancelled" : "failed",
        outputPath: request.outputPath,
        wallMs: Date.now() - startedAt,
        framesRendered: job.framesRendered ?? null,
        totalFrames: job.totalFrames ?? null,
        warnings: (job.warnings ?? []).map((w) => ({
          code: w.code,
          message: w.message,
          stage: w.stage,
        })),
        errorName: e instanceof RenderQualityError ? "RenderQualityError" : e.name,
        errorReason: reason,
        errorMessage: e.message,
        classifiedFailureKind: classified.kind,
        isFatalFailure: isFatal,
        assetMetrics: {
          ...stagedExport.metrics,
          lastCompletedStage: lastKnownStage,
        },
      };
    } finally {
      unsubscribeTracker();
      stagedExport.cleanup();
    }
  }
}
