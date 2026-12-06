import path from "node:path";
import { fileURLToPath } from "node:url";
import { MessageChannelMain, utilityProcess } from "electron";
import { buildWorkerRuntimeEnv } from "../../shared/runtimePaths.js";
import type {
  MainToWorkerMessage,
  RenderJobRequest,
  RenderJobResult,
  RenderLifecycleEventName,
  RenderLogLevel,
  RenderProgressEvent,
  RenderStageHistoryEntry,
  WorkerToMainMessage,
} from "../../shared/renderContracts.js";
import {
  findSurvivingMediaProcesses,
  queryMediaAndWorkerProcesses,
  terminateWindowsProcessTree,
  type KillActionRecord,
} from "./windowsProcessTree.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORKER_ENTRY = path.resolve(__dirname, "..", "..", "worker", "renderWorker.js");

export interface RenderWorkerHostOptions {
  workerEntryPath?: string;
  workerReadyTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  hangTimeoutMs?: number;
  startupTimeoutMs?: number;
  captureStallTimeoutMs?: number;
  cancelGraceTimeoutMs?: number;
}

export interface WorkerDiagnosticSignal {
  jobId: string;
  level: RenderLogLevel;
  event: RenderLifecycleEventName;
  stage?: string | null;
  message: string;
  metadata?: Record<string, unknown>;
}

export interface WorkerRenderExecution {
  result: RenderJobResult;
  workerPid: number | null;
  trackedChildPids: number[];
  cleanupActions: KillActionRecord[];
  survivingOrphans: number;
  stderrTail: string | null;
  ffmpegStderrTail: string | null;
  workerExitCode: number | null;
  watchdogReason: string | null;
  stageHistory: RenderStageHistoryEntry[];
}

interface PendingJobState {
  request: RenderJobRequest;
  baselinePids: Set<number>;
  trackedChildPids: Set<number>;
  stagePattern: string;
  startedAt: number;
  lastHeartbeatAt: number;
  lastPongAt: number;
  lastProgressAt: number;
  lastAdvanceAt: number;
  lastFramesRendered: number;
  hasCapturedFirstFrame: boolean;
  startupTimeoutMs: number;
  captureStallTimeoutMs: number;
  onProgress?: (event: RenderProgressEvent) => void;
  onDiagnostic?: (signal: WorkerDiagnosticSignal) => void;
  jobStderrTail: string;
  workerExitCode: number | null;
  watchdogReason: string | null;
  stageHistory: RenderStageHistoryEntry[];
  lastStage: string | null;
  cleanupActions: KillActionRecord[];
  settled: boolean;
  cancelTimer: NodeJS.Timeout | null;
  resolve: (value: WorkerRenderExecution) => void;
}

function extractFfmpegStderrTail(stderrTail: string, errorMessage?: string): string | null {
  const combined = [stderrTail, errorMessage ?? ""].filter(Boolean).join("\n");
  if (!combined.trim()) return null;
  const matched = combined
    .split(/\r?\n/)
    .filter((line) => /\b(?:ffmpeg|libx264|prores|avfilter|encoder|muxer)\b|pipe:0/i.test(line));
  if (matched.length === 0) return null;
  return matched.join("\n").slice(-4000);
}

export class RenderWorkerHost {
  private readonly workerEntryPath: string;
  private readonly workerReadyTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly hangTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly captureStallTimeoutMs: number;
  private readonly cancelGraceTimeoutMs: number;

  private child: Electron.UtilityProcess | null = null;
  private port: Electron.MessagePortMain | null = null;
  private workerPid: number | null = null;
  private workerSpawnedInfo: {
    nodeVersion: string;
    electronVersion: string | null;
  } | null = null;
  private stderrTail = "";
  private activeJob: PendingJobState | null = null;
  private preparingJob: { jobId: string; cancelReason: string | null } | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private pingSeq = 0;
  private intentionalTerminate = false;

  constructor(options: RenderWorkerHostOptions = {}) {
    this.workerEntryPath = options.workerEntryPath ?? DEFAULT_WORKER_ENTRY;
    this.workerReadyTimeoutMs = options.workerReadyTimeoutMs ?? 20_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 2_000;
    this.hangTimeoutMs = options.hangTimeoutMs ?? 15_000;
    this.startupTimeoutMs = options.startupTimeoutMs ?? Math.max(60_000, this.hangTimeoutMs);
    this.captureStallTimeoutMs = options.captureStallTimeoutMs ?? Math.max(45_000, this.hangTimeoutMs);
    this.cancelGraceTimeoutMs = options.cancelGraceTimeoutMs ?? 4_500;
  }

  get pid(): number | null {
    return this.workerPid;
  }

  get runtimeInfo(): { nodeVersion: string; electronVersion: string | null } | null {
    return this.workerSpawnedInfo;
  }

  get lastStderrTail(): string {
    return this.stderrTail;
  }

  async ensureWorkerReady(): Promise<{ pid: number; nodeVersion: string; electronVersion: string | null }> {
    if (this.child && this.port && this.workerPid !== null && this.workerSpawnedInfo) {
      return { pid: this.workerPid, ...this.workerSpawnedInfo };
    }
    return this.spawnWorker();
  }

  private async spawnWorker(): Promise<{ pid: number; nodeVersion: string; electronVersion: string | null }> {
    this.cleanupWorkerProcessTree();

    const { port1, port2 } = new MessageChannelMain();
    const cleanEnv = buildWorkerRuntimeEnv(process.env);

    this.intentionalTerminate = false;
    this.stderrTail = "";
    this.port = port1;

    const child = utilityProcess.fork(this.workerEntryPath, [], {
      stdio: "pipe",
      env: cleanEnv,
      serviceName: "mf-motion-render-worker",
    });
    this.child = child;

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      this.stderrTail = (this.stderrTail + text).slice(-4000);
      if (this.activeJob) {
        this.activeJob.jobStderrTail = (this.activeJob.jobStderrTail + text).slice(-4000);
      }
    });
    child.stdout?.on("data", (_chunk: Buffer) => {
      // Captured passively to avoid pipe backpressure in worker stdout
    });

    const pidPromise = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for utilityProcess spawn")), this.workerReadyTimeoutMs);
      child.once("spawn", () => {
        clearTimeout(timer);
        this.workerPid = child.pid ?? null;
        if (this.workerPid === null) {
          reject(new Error("utilityProcess spawned without OS PID"));
        } else {
          resolve(this.workerPid);
        }
      });
    });

    const readyPromise = new Promise<{ pid: number; nodeVersion: string; electronVersion: string | null }>(
      (resolve, reject) => {
        let settledReady = false;
        const failReady = (err: Error) => {
          if (settledReady) return;
          settledReady = true;
          clearTimeout(timer);
          reject(err);
        };
        const timer = setTimeout(
          () => {
            const tail = this.stderrTail.trim();
            failReady(
              new Error(
                `Timed out waiting for worker ready (${this.workerReadyTimeoutMs}ms)${tail ? ` | stderr: ${tail.slice(-500)}` : ""}`
              )
            );
          },
          this.workerReadyTimeoutMs
        );

        child.once("exit", (code) => {
          const tail = this.stderrTail.trim();
          failReady(
            new Error(
              `Render worker exited before ready (code=${code})${tail ? ` | stderr: ${tail.slice(-500)}` : ""}`
            )
          );
        });

        port1.on("message", (ev) => {
          const msg = ev.data as WorkerToMainMessage;
          if (msg?.type === "ready" && !settledReady) {
            settledReady = true;
            clearTimeout(timer);
            this.workerSpawnedInfo = {
              nodeVersion: msg.nodeVersion,
              electronVersion: msg.electronVersion,
            };
            resolve({ pid: msg.pid, ...this.workerSpawnedInfo });
          }
          this.handleWorkerMessage(msg);
        });
        port1.start();
      }
    );

    const bootedPromise = new Promise<void>((resolve) => {
      let resolved = false;
      const done = () => {
        if (resolved) return;
        resolved = true;
        resolve();
      };
      child.on("message", (data: unknown) => {
        if (data && typeof data === "object" && (data as { type?: string }).type === "booted") {
          done();
        }
      });
      child.once("spawn", () => {
        setTimeout(done, 2_500);
      });
    });

    child.once("exit", (code) => {
      this.handleUnexpectedOrPostExit(code, child);
    });

    await pidPromise;
    await bootedPromise;
    if (this.child === child) {
      child.postMessage({ type: "init" }, [port2]);
    }
    return readyPromise;
  }

  private recordStageTransition(job: PendingJobState, stage: string | null | undefined, timestampMs: number): boolean {
    if (!stage || stage === job.lastStage) return false;
    job.lastStage = stage;
    job.stageHistory.push({
      stage,
      timestamp: new Date(timestampMs).toISOString(),
      elapsedMs: Math.max(0, timestampMs - job.startedAt),
    });
    return true;
  }

  private handleWorkerMessage(msg: WorkerToMainMessage): void {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "pong") {
      if (this.activeJob) {
        const now = Date.now();
        this.activeJob.lastPongAt = now;
        this.activeJob.lastHeartbeatAt = now;
        if (msg.stage) {
          this.recordStageTransition(this.activeJob, msg.stage, now);
        }
      }
      return;
    }

    if (msg.type === "workerDiagnosticLog") {
      const lineText = `${msg.line}\n`;
      this.stderrTail = (this.stderrTail + lineText).slice(-4000);
      if (this.activeJob && this.activeJob.request.jobId === msg.jobId) {
        this.activeJob.jobStderrTail = (this.activeJob.jobStderrTail + lineText).slice(-4000);
        if (msg.stageHint) {
          this.recordStageTransition(this.activeJob, msg.stageHint, msg.timestampMs);
        }
        if (msg.level === "error" || msg.level === "warning") {
          this.activeJob.onDiagnostic?.({
            jobId: msg.jobId,
            level: msg.level,
            event: "worker_stderr",
            stage: msg.stageHint ?? this.activeJob.lastStage,
            message: msg.line,
          });
        }
      }
      return;
    }

    if (msg.type === "childProcessTracked") {
      if (this.activeJob && this.activeJob.request.jobId === msg.jobId) {
        this.activeJob.trackedChildPids.add(msg.childPid);
      }
      return;
    }

    if (msg.type === "progress") {
      if (this.activeJob && this.activeJob.request.jobId === msg.event.jobId) {
        const job = this.activeJob;
        const now = Date.now();
        job.lastHeartbeatAt = now;
        job.lastProgressAt = now;
        const stage = msg.event.stageCode || msg.event.currentStage || null;
        const stageChanged = this.recordStageTransition(job, stage, msg.event.timestampMs);
        const frames = typeof msg.event.framesRendered === "number" ? msg.event.framesRendered : 0;
        if (frames >= 1 || stage === "capture" || stage === "encode" || stage === "finalizing") {
          job.hasCapturedFirstFrame = true;
        }
        if (stageChanged || frames > job.lastFramesRendered || msg.event.stageDone !== null) {
          job.lastFramesRendered = Math.max(job.lastFramesRendered, frames);
          job.lastAdvanceAt = now;
        }
        job.onProgress?.(msg.event);
      }
      return;
    }

    if (msg.type === "complete" || msg.type === "failed") {
      if (this.activeJob && this.activeJob.request.jobId === msg.result.jobId) {
        this.settleActiveJob(msg.result);
      }
      return;
    }

    if (msg.type === "workerInternalError") {
      const errText = `\n[WorkerInternalError] ${msg.message}\n${msg.stack ?? ""}`;
      this.stderrTail = (this.stderrTail + errText).slice(-4000);
      if (this.activeJob) {
        this.activeJob.jobStderrTail = (this.activeJob.jobStderrTail + errText).slice(-4000);
        this.activeJob.onDiagnostic?.({
          jobId: this.activeJob.request.jobId,
          level: "error",
          event: "worker_stderr",
          stage: this.activeJob.lastStage,
          message: `Worker internal error recorded: ${msg.message}`,
        });
      }
    }
  }

  private handleUnexpectedOrPostExit(exitCode: number, exitedChild?: Electron.UtilityProcess): void {
    if (exitedChild && this.child && this.child !== exitedChild) {
      // Stale exit event from a previously terminated worker must never clobber a newly spawned worker.
      return;
    }
    this.stopHeartbeatMonitor();
    const exitedPid = this.workerPid;
    const job = this.activeJob;
    this.child = null;
    this.port = null;
    this.workerPid = null;
    this.workerSpawnedInfo = null;

    if (job && !job.settled) {
      job.workerExitCode = Number.isFinite(exitCode) ? exitCode : null;
      job.onDiagnostic?.({
        jobId: job.request.jobId,
        level: this.intentionalTerminate ? "info" : "error",
        event: "worker_exit",
        stage: job.lastStage,
        message: `Worker process exited (code=${exitCode})`,
        metadata: { workerPid: exitedPid, workerExitCode: exitCode },
      });
      const cleanupActions = terminateWindowsProcessTree(
        exitedPid,
        job.trackedChildPids,
        job.stagePattern
      );
      job.cleanupActions.push(...cleanupActions);
      this.settleActiveJob({
        jobId: job.request.jobId,
        status: this.intentionalTerminate ? "cancelled" : "failed",
        outcome: this.intentionalTerminate ? "cancelled" : "failed",
        outputPath: job.request.outputPath,
        wallMs: Date.now() - job.startedAt,
        framesRendered: null,
        totalFrames: null,
        warnings: [],
        errorName: this.intentionalTerminate ? "WorkerTerminatedError" : "WorkerCrashedError",
        errorMessage: `Render worker exited unexpectedly (code=${exitCode})`,
      });
    }
  }

  private startHeartbeatMonitor(): void {
    this.stopHeartbeatMonitor();
    this.heartbeatTimer = setInterval(() => {
      const job = this.activeJob;
      if (!job || job.settled || !this.port) return;

      const now = Date.now();
      const pongSilentMs = now - job.lastPongAt;
      if (pongSilentMs > this.hangTimeoutMs) {
        this.forceTerminateForWatchdog(
          job.request.jobId,
          `Worker unresponsive to heartbeat ping for ${pongSilentMs}ms (limit ${this.hangTimeoutMs}ms, stage=${job.lastStage ?? "worker_ready"}, pingSeq=${this.pingSeq})`
        );
        return;
      }

      if (!job.hasCapturedFirstFrame && job.startupTimeoutMs > 0) {
        const startupElapsedMs = now - job.startedAt;
        if (startupElapsedMs > job.startupTimeoutMs) {
          this.forceTerminateForWatchdog(
            job.request.jobId,
            `Render startup/first-frame exceeded ${job.startupTimeoutMs}ms at stage "${job.lastStage ?? "worker_ready"}" (elapsed=${startupElapsedMs}ms, workerPongAge=${pongSilentMs}ms)`
          );
          return;
        }
      }

      if (job.hasCapturedFirstFrame && job.captureStallTimeoutMs > 0) {
        const stallMs = now - job.lastAdvanceAt;
        if (stallMs > job.captureStallTimeoutMs) {
          this.forceTerminateForWatchdog(
            job.request.jobId,
            `Render capture/encode stalled for ${stallMs}ms at stage "${job.lastStage ?? "capture"}" (limit=${job.captureStallTimeoutMs}ms, framesRendered=${job.lastFramesRendered})`
          );
          return;
        }
      }

      this.pingSeq += 1;
      const pingMsg: MainToWorkerMessage = {
        type: "ping",
        seq: this.pingSeq,
        sentAtMs: now,
      };
      this.port.postMessage(pingMsg);
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeatMonitor(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private forceTerminateForWatchdog(jobId: string, reasonMessage: string): void {
    const job = this.activeJob;
    if (!job || job.settled || job.request.jobId !== jobId) return;

    this.intentionalTerminate = true;
    this.stopHeartbeatMonitor();
    job.watchdogReason = reasonMessage;
    job.onDiagnostic?.({
      jobId,
      level: "error",
      event: "watchdog_timeout",
      stage: job.lastStage,
      message: reasonMessage,
    });
    const pid = this.workerPid;
    const cleanupActions = terminateWindowsProcessTree(pid, job.trackedChildPids, job.stagePattern);
    job.cleanupActions.push(...cleanupActions);

    try {
      this.child?.kill();
    } catch {
      // Worker may already be dead from taskkill /T /F
    }
    this.child = null;
    this.port = null;
    this.workerPid = null;
    this.workerSpawnedInfo = null;

    this.settleActiveJob({
      jobId,
      status: "failed",
      outcome: "failed",
      outputPath: job.request.outputPath,
      wallMs: Date.now() - job.startedAt,
      framesRendered: null,
      totalFrames: null,
      warnings: [],
      errorName: "WorkerWatchdogTimeoutError",
      errorMessage: reasonMessage,
    });
  }

  private settleActiveJob(result: RenderJobResult): void {
    const job = this.activeJob;
    if (!job || job.settled) return;

    job.settled = true;
    if (job.cancelTimer) {
      clearTimeout(job.cancelTimer);
      job.cancelTimer = null;
    }
    this.stopHeartbeatMonitor();
    this.activeJob = null;

    const survivors = findSurvivingMediaProcesses(
      job.baselinePids,
      job.trackedChildPids,
      this.workerPid,
      job.stagePattern
    );
    if (survivors.length > 0 && result.status !== "complete") {
      const sweep = terminateWindowsProcessTree(null, survivors.map((s) => s.ProcessId), job.stagePattern);
      job.cleanupActions.push(...sweep);
    }

    const remaining = findSurvivingMediaProcesses(
      job.baselinePids,
      job.trackedChildPids,
      this.workerPid,
      job.stagePattern
    );

    const stderrTail = job.jobStderrTail.trim() ? job.jobStderrTail : null;
    const ffmpegStderrTail = extractFfmpegStderrTail(job.jobStderrTail, result.errorMessage);

    job.resolve({
      result,
      workerPid: this.workerPid,
      trackedChildPids: Array.from(job.trackedChildPids),
      cleanupActions: job.cleanupActions,
      survivingOrphans: remaining.length,
      stderrTail,
      ffmpegStderrTail,
      workerExitCode: job.workerExitCode,
      watchdogReason: job.watchdogReason,
      stageHistory: [...job.stageHistory],
    });
  }

  async render(
    request: RenderJobRequest,
    onProgress?: (event: RenderProgressEvent) => void,
    onDiagnostic?: (signal: WorkerDiagnosticSignal) => void
  ): Promise<WorkerRenderExecution> {
    if (this.activeJob || this.preparingJob) {
      const busyId = this.activeJob?.request.jobId ?? this.preparingJob?.jobId ?? "unknown";
      throw new Error(`RenderWorkerHost already executing job "${busyId}"`);
    }

    const prep = { jobId: request.jobId, cancelReason: null as string | null };
    this.preparingJob = prep;

    let readyInfo: { pid: number; nodeVersion: string; electronVersion: string | null };
    const wasCold = !this.child || !this.port || this.workerPid === null;
    if (wasCold) {
      onDiagnostic?.({
        jobId: request.jobId,
        level: "info",
        event: "stage_transition",
        stage: "worker_starting",
        message: "Entered render stage \"worker_starting\"",
      });
    }
    try {
      readyInfo = await this.ensureWorkerReady();
    } catch (err) {
      if (this.preparingJob === prep) {
        this.preparingJob = null;
      }
      if (prep.cancelReason !== null) {
        return {
          result: {
            jobId: request.jobId,
            status: "cancelled",
            outcome: "cancelled",
            outputPath: request.outputPath,
            wallMs: 0,
            framesRendered: null,
            totalFrames: null,
            warnings: [],
            errorName: "RenderCancelledError",
            errorReason: prep.cancelReason,
            errorMessage: `Render cancelled before worker ready (${prep.cancelReason})`,
          },
          workerPid: this.workerPid,
          trackedChildPids: [],
          cleanupActions: [],
          survivingOrphans: 0,
          stderrTail: null,
          ffmpegStderrTail: null,
          workerExitCode: null,
          watchdogReason: null,
          stageHistory: [],
        };
      }
      throw err;
    }

    if (this.preparingJob === prep) {
      this.preparingJob = null;
    }
    if (prep.cancelReason !== null) {
      onDiagnostic?.({
        jobId: request.jobId,
        level: "warning",
        event: "cancellation_requested",
        stage: "worker_init",
        message: `Render cancelled before worker dispatch (${prep.cancelReason})`,
      });
      return {
        result: {
          jobId: request.jobId,
          status: "cancelled",
          outcome: "cancelled",
          outputPath: request.outputPath,
          wallMs: 0,
          framesRendered: null,
          totalFrames: null,
          warnings: [],
          errorName: "RenderCancelledError",
          errorReason: prep.cancelReason,
          errorMessage: `Render cancelled before worker execution (${prep.cancelReason})`,
        },
        workerPid: this.workerPid,
        trackedChildPids: [],
        cleanupActions: [],
        survivingOrphans: 0,
        stderrTail: null,
        ffmpegStderrTail: null,
        workerExitCode: null,
        watchdogReason: null,
        stageHistory: [],
      };
    }

    if (!this.port) {
      throw new Error("Worker MessagePort unavailable after spawn");
    }

    if (wasCold) {
      onDiagnostic?.({
        jobId: request.jobId,
        level: "info",
        event: "worker_spawned",
        stage: "worker_starting",
        message: `Spawned isolated RenderWorker (pid=${readyInfo.pid})`,
        metadata: { workerPid: readyInfo.pid, nodeVersion: readyInfo.nodeVersion },
      });
    }
    onDiagnostic?.({
      jobId: request.jobId,
      level: "info",
      event: "worker_ready",
      stage: "worker_ready",
      message: `RenderWorker ready (pid=${readyInfo.pid}, reused=${!wasCold})`,
      metadata: { workerPid: readyInfo.pid, reused: !wasCold },
    });

    const baselinePids = new Set<number>(
      queryMediaAndWorkerProcesses().map((p) => p.ProcessId)
    );
    const stagePattern = path.basename(request.stageDir);

    return new Promise<WorkerRenderExecution>((resolve) => {
      const now = Date.now();
      const effectiveStartupTimeoutMs = request.startupTimeoutMs ?? this.startupTimeoutMs;
      const effectiveCaptureStallTimeoutMs = request.captureStallTimeoutMs ?? this.captureStallTimeoutMs;
      const initialStage = "worker_ready";
      this.activeJob = {
        request,
        baselinePids,
        trackedChildPids: new Set<number>(),
        stagePattern,
        startedAt: now,
        lastHeartbeatAt: now,
        lastPongAt: now,
        lastProgressAt: now,
        lastAdvanceAt: now,
        lastFramesRendered: 0,
        hasCapturedFirstFrame: false,
        startupTimeoutMs: effectiveStartupTimeoutMs,
        captureStallTimeoutMs: effectiveCaptureStallTimeoutMs,
        onProgress,
        onDiagnostic,
        jobStderrTail: "",
        workerExitCode: null,
        watchdogReason: null,
        stageHistory: [
          {
            stage: initialStage,
            timestamp: new Date(now).toISOString(),
            elapsedMs: 0,
          },
        ],
        lastStage: initialStage,
        cleanupActions: [],
        settled: false,
        cancelTimer: null,
        resolve,
      };

      this.startHeartbeatMonitor();
      const startMsg: MainToWorkerMessage = { type: "startRender", request };
      this.port!.postMessage(startMsg);
    });
  }

  cancelJob(jobId: string, reason = "user_cancelled"): boolean {
    if (this.preparingJob && this.preparingJob.jobId === jobId) {
      this.preparingJob.cancelReason = reason;
      return true;
    }

    const job = this.activeJob;
    if (!job || job.settled || job.request.jobId !== jobId || !this.port) {
      return false;
    }

    const cancelMsg: MainToWorkerMessage = { type: "cancelRender", jobId, reason };
    this.port.postMessage(cancelMsg);

    if (!job.cancelTimer) {
      job.cancelTimer = setTimeout(() => {
        if (!job.settled) {
          this.forceTerminateForWatchdog(
            jobId,
            `Cooperative cancellation exceeded grace timeout (${this.cancelGraceTimeoutMs}ms); forced tree termination`
          );
        }
      }, this.cancelGraceTimeoutMs);
    }

    return true;
  }

  private cleanupWorkerProcessTree(): KillActionRecord[] {
    this.intentionalTerminate = true;
    this.stopHeartbeatMonitor();

    const pid = this.workerPid;
    const tracked = this.activeJob ? Array.from(this.activeJob.trackedChildPids) : [];
    const stagePattern = this.activeJob?.stagePattern;

    let actions: KillActionRecord[] = [];
    if (pid !== null || tracked.length > 0) {
      actions = terminateWindowsProcessTree(pid, tracked, stagePattern);
      try {
        this.child?.kill();
      } catch {
        // Ignore if already killed by taskkill
      }
    }

    this.child = null;
    this.port = null;
    this.workerPid = null;
    this.workerSpawnedInfo = null;
    return actions;
  }

  async disposeWorkerTree(): Promise<KillActionRecord[]> {
    if (this.preparingJob && this.preparingJob.cancelReason === null) {
      this.preparingJob.cancelReason = "worker_disposed";
    }
    return this.cleanupWorkerProcessTree();
  }
}
