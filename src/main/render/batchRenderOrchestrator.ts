import crypto from "node:crypto";
import type {
  BatchRenderStateSnapshot,
  BatchTrackedJobSnapshot,
  BatchTrackedJobStatus,
  RenderJobRequest,
  RenderJobResult,
  RenderProgressEvent,
  RenderQueueItemSnapshot,
  RenderQueueSnapshot,
} from "../../shared/renderContracts.js";
import { UI_STRINGS } from "../../shared/uiStrings.js";
import { RenderQueueError, type RenderQueueManager } from "./renderQueueManager.js";

export interface BatchSubmissionCandidate {
  jobId: string;
  sessionId: string;
  compositionId: string;
  compositionTitle: string;
  title: string;
  request: RenderJobRequest;
  onProgress?: (event: RenderProgressEvent) => void;
}

export interface BatchSkippedEntry {
  compositionId: string;
  title: string;
  reason: string;
}

export interface BatchStartResult {
  batchId: string;
  enqueuedItems: RenderQueueItemSnapshot[];
  skipped: BatchSkippedEntry[];
  batchState: BatchRenderStateSnapshot;
}

interface InternalBatchRun {
  batchId: string;
  status: "running" | "cancelling" | "completed" | "cancelled";
  cancelRequested: boolean;
  startedAtMs: number;
  finishedAtMs: number | null;
  pendingSubmissions: BatchSubmissionCandidate[];
  jobOrder: string[];
  jobsById: Map<string, BatchTrackedJobSnapshot>;
  submittedJobIds: Set<string>;
  tearingDownJobIds: Set<string>;
  skippedItems: BatchSkippedEntry[];
  lastTransitionNote: string | null;
}

/**
 * Coordinates multi-composition batch render submissions above RenderQueueManager.
 * Strictly honors RenderQueueManager.maxQueueCapacity (maximum pending jobs
 * excluding the 1 active rendering job) while automatically feeding waiting
 * compositions in FIFO order as pending queue slots free up.
 */
export class BatchRenderOrchestrator {
  private readonly queueManager: RenderQueueManager;
  private readonly onBatchChanged?: (snapshot: BatchRenderStateSnapshot) => void;

  private activeBatch: InternalBatchRun | null = null;
  private latestSnapshot: BatchRenderStateSnapshot | null = null;
  private draining = false;
  private suppressQueueTriggeredEmit = false;
  private needsDrainAgain = false;
  private maxObservedPendingDepth = 0;
  private maxObservedActivePlusPendingDepth = 0;

  constructor(options: {
    queueManager: RenderQueueManager;
    onBatchChanged?: (snapshot: BatchRenderStateSnapshot) => void;
  }) {
    this.queueManager = options.queueManager;
    this.onBatchChanged = options.onBatchChanged;
  }

  getMaxObservedPendingDepth(): number {
    return this.maxObservedPendingDepth;
  }

  getMaxObservedActivePlusPendingDepth(): number {
    return this.maxObservedActivePlusPendingDepth;
  }

  /** Backward-compatible helper returning peak pending+active depth. */
  getMaxObservedQueueDepth(): number {
    return this.maxObservedActivePlusPendingDepth;
  }

  isCoalescingBurst(): boolean {
    return this.draining || this.suppressQueueTriggeredEmit;
  }

  hasActiveOrPendingJob(jobId: string): boolean {
    if (this.queueManager.hasLiveJob(jobId)) {
      return true;
    }
    const batch = this.activeBatch;
    if (!batch) return false;
    const tracked = batch.jobsById.get(jobId);
    return Boolean(tracked && tracked.status === "waiting_submission");
  }

  getLatestBatchState(): BatchRenderStateSnapshot | null {
    if (this.activeBatch) {
      return this.buildSnapshot(this.activeBatch);
    }
    return this.latestSnapshot ? structuredClone(this.latestSnapshot) : null;
  }

  getWaitingSubmissionCount(): number {
    if (!this.activeBatch || this.activeBatch.cancelRequested) return 0;
    return this.activeBatch.pendingSubmissions.length;
  }

  getReservedOutputPaths(): Set<string> {
    const out = new Set<string>();
    if (this.activeBatch && this.activeBatch.status === "running") {
      for (const candidate of this.activeBatch.pendingSubmissions) {
        out.add(candidate.request.outputPath.toLowerCase());
      }
    }
    return out;
  }

  hasPendingOrActiveComposition(compositionId: string): boolean {
    const snap = this.queueManager.getSnapshot();
    if (
      snap.items.some(
        (it) => it.compositionId === compositionId && (it.status === "queued" || it.status === "rendering")
      )
    ) {
      return true;
    }
    if (this.activeBatch && this.activeBatch.status === "running") {
      if (this.activeBatch.pendingSubmissions.some((c) => c.compositionId === compositionId)) {
        return true;
      }
    }
    return false;
  }

  startBatch(input: {
    candidates: BatchSubmissionCandidate[];
    skipped?: BatchSkippedEntry[];
  }): BatchStartResult {
    const skipped = [...(input.skipped ?? [])];
    const incoming = [...input.candidates];

    const canAppendToActive =
      this.activeBatch !== null && this.activeBatch.status === "running" && !this.activeBatch.cancelRequested;

    if (!canAppendToActive) {
      const batchId = `batch_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
      const jobsById = new Map<string, BatchTrackedJobSnapshot>();
      const jobOrder: string[] = [];
      const pendingSubmissions: BatchSubmissionCandidate[] = [];
      const seenJobIds = new Set<string>();

      for (const c of incoming) {
        if (seenJobIds.has(c.jobId)) continue;
        seenJobIds.add(c.jobId);
        jobOrder.push(c.jobId);
        jobsById.set(c.jobId, {
          jobId: c.jobId,
          compositionId: c.compositionId,
          compositionTitle: c.compositionTitle,
          format: c.request.format ?? "mp4",
          status: "waiting_submission",
          outputPath: c.request.outputPath,
        });
        pendingSubmissions.push(c);
      }

      this.activeBatch = {
        batchId,
        status: incoming.length > 0 ? "running" : "completed",
        cancelRequested: false,
        startedAtMs: Date.now(),
        finishedAtMs: incoming.length > 0 ? null : Date.now(),
        pendingSubmissions,
        jobOrder,
        jobsById,
        submittedJobIds: new Set<string>(),
        tearingDownJobIds: new Set<string>(),
        skippedItems: skipped,
        lastTransitionNote: null,
      };
    } else if (this.activeBatch) {
      const batch = this.activeBatch;
      batch.skippedItems.push(...skipped);
      for (const c of incoming) {
        if (batch.jobsById.has(c.jobId)) continue;
        batch.jobOrder.push(c.jobId);
        batch.jobsById.set(c.jobId, {
          jobId: c.jobId,
          compositionId: c.compositionId,
          compositionTitle: c.compositionTitle,
          format: c.request.format ?? "mp4",
          status: "waiting_submission",
          outputPath: c.request.outputPath,
        });
        batch.pendingSubmissions.push(c);
      }
    }

    const batch = this.activeBatch!;
    const newlyEnqueued = this.drainAvailableSlots(false);

    if (batch.status === "running" && batch.pendingSubmissions.length > 0) {
      const snapAfter = this.queueManager.getSnapshot();
      batch.lastTransitionNote = UI_STRINGS.renderProgress.batchCapacityLine(
        snapAfter.queuedCount,
        this.queueManager.maxQueueCapacity,
        snapAfter.activeCount,
        batch.pendingSubmissions.length
      );
    }

    this.evaluateTerminalState(batch);
    const snapshot = this.buildSnapshot(batch);
    this.latestSnapshot = structuredClone(snapshot);
    this.emitBatchChanged(snapshot);

    return {
      batchId: batch.batchId,
      enqueuedItems: newlyEnqueued,
      skipped,
      batchState: snapshot,
    };
  }

  private recordObservedQueueDepth(queueSnapshot: RenderQueueSnapshot): void {
    if (queueSnapshot.queuedCount > this.maxObservedPendingDepth) {
      this.maxObservedPendingDepth = queueSnapshot.queuedCount;
    }
    const totalInQueue = queueSnapshot.activeCount + queueSnapshot.queuedCount;
    if (totalInQueue > this.maxObservedActivePlusPendingDepth) {
      this.maxObservedActivePlusPendingDepth = totalInQueue;
    }
  }

  handleQueueChanged(queueSnapshot: RenderQueueSnapshot): void {
    this.recordObservedQueueDepth(queueSnapshot);

    const batch = this.activeBatch;
    if (!batch) return;

    if (queueSnapshot.activeCount === 0) {
      batch.tearingDownJobIds.clear();
    }

    if (this.draining || this.suppressQueueTriggeredEmit) {
      return;
    }

    this.syncBatchFromQueueSnapshot(batch, queueSnapshot);

    if (this.draining || this.suppressQueueTriggeredEmit) {
      return;
    }

    if (!batch.cancelRequested && batch.pendingSubmissions.length > 0) {
      this.drainAvailableSlots(true);
    }

    const postSnap = this.queueManager.getSnapshot();
    this.recordObservedQueueDepth(postSnap);
    this.syncBatchFromQueueSnapshot(batch, postSnap);
    this.evaluateTerminalState(batch);
    const snapshot = this.buildSnapshot(batch);
    this.latestSnapshot = structuredClone(snapshot);
    this.emitBatchChanged(snapshot);
  }

  handleJobCompleted(item: RenderQueueItemSnapshot, result: RenderJobResult): void {
    const batch = this.activeBatch;
    if (!batch) return;

    const tracked = batch.jobsById.get(item.jobId);
    if (tracked) {
      tracked.status =
        result.status === "complete"
          ? "complete"
          : result.status === "cancelled"
            ? "cancelled"
            : "failed";
      tracked.outputPath = result.outputPath || item.outputPath || tracked.outputPath;
      tracked.errorMessage = result.errorMessage ?? item.errorMessage;
      if (this.queueManager.getSnapshot().activeCount > 0) {
        batch.tearingDownJobIds.add(item.jobId);
      }
    }

    if (this.draining || this.suppressQueueTriggeredEmit) {
      return;
    }

    if (!batch.cancelRequested && batch.pendingSubmissions.length > 0) {
      this.drainAvailableSlots(true);
    }

    const postSnap = this.queueManager.getSnapshot();
    this.recordObservedQueueDepth(postSnap);
    this.syncBatchFromQueueSnapshot(batch, postSnap);
    this.evaluateTerminalState(batch);
    const snapshot = this.buildSnapshot(batch);
    this.latestSnapshot = structuredClone(snapshot);
    this.emitBatchChanged(snapshot);
  }

  cancelBatch(
    batchId?: string,
    reason = "batch_cancelled"
  ): {
    cancelled: boolean;
    unsubmittedCancelled: number;
    queuedCancelled: number;
    activeCancelled: boolean;
    batchState: BatchRenderStateSnapshot | null;
  } {
    const batch = this.activeBatch;
    if (!batch || (batchId && batch.batchId !== batchId)) {
      return {
        cancelled: false,
        unsubmittedCancelled: 0,
        queuedCancelled: 0,
        activeCancelled: false,
        batchState: this.getLatestBatchState(),
      };
    }

    if (batch.status === "completed" || batch.status === "cancelled") {
      return {
        cancelled: false,
        unsubmittedCancelled: 0,
        queuedCancelled: 0,
        activeCancelled: false,
        batchState: this.buildSnapshot(batch),
      };
    }

    batch.cancelRequested = true;
    batch.status = "cancelling";

    // 1. Stop unsubmitted jobs immediately and record them as cancelled
    let unsubmittedCancelled = 0;
    while (batch.pendingSubmissions.length > 0) {
      const next = batch.pendingSubmissions.shift()!;
      const tracked = batch.jobsById.get(next.jobId);
      if (tracked && tracked.status === "waiting_submission") {
        tracked.status = "cancelled";
        tracked.errorMessage = `Dibatalkan sebelum masuk antrean (${reason})`;
      }
      unsubmittedCancelled += 1;
    }
    batch.lastTransitionNote = UI_STRINGS.renderProgress.batchCancelledNote(unsubmittedCancelled);

    // 2. Cancel still-queued items belonging to this batch FIRST so pump() cannot start another one
    // 3. Cancel active rendering item if it belongs to this batch
    let queuedCancelled = 0;
    let activeCancelled = false;
    this.suppressQueueTriggeredEmit = true;
    try {
      this.queueManager.runWithCoalescedQueueSnapshots(() => {
        const snapBefore = this.queueManager.getSnapshot();
        const queuedBatchJobIds = snapBefore.items
          .filter((it) => it.status === "queued" && batch.submittedJobIds.has(it.jobId))
          .map((it) => it.jobId);

        for (const jobId of queuedBatchJobIds) {
          const res = this.queueManager.cancel(jobId, reason);
          if (res.cancelled && !res.wasActive) {
            queuedCancelled += 1;
          }
        }

        const snapMid = this.queueManager.getSnapshot();
        const activeBatchJob = snapMid.items.find(
          (it) => it.status === "rendering" && batch.submittedJobIds.has(it.jobId)
        );
        if (activeBatchJob) {
          const res = this.queueManager.cancel(activeBatchJob.jobId, reason);
          activeCancelled = res.cancelled;
        }
      });
    } finally {
      this.suppressQueueTriggeredEmit = false;
    }

    this.syncBatchFromQueueSnapshot(batch, this.queueManager.getSnapshot());
    this.evaluateTerminalState(batch);
    const snapshot = this.buildSnapshot(batch);
    this.latestSnapshot = structuredClone(snapshot);
    this.emitBatchChanged(snapshot);

    return {
      cancelled: true,
      unsubmittedCancelled,
      queuedCancelled,
      activeCancelled,
      batchState: snapshot,
    };
  }

  cancelComposition(compositionId: string, reason = "composition_removed"): number {
    const batch = this.activeBatch;
    if (!batch) return 0;

    let removedCount = 0;
    for (let i = batch.pendingSubmissions.length - 1; i >= 0; i -= 1) {
      const candidate = batch.pendingSubmissions[i];
      if (candidate.compositionId === compositionId) {
        batch.pendingSubmissions.splice(i, 1);
        const tracked = batch.jobsById.get(candidate.jobId);
        if (tracked && tracked.status === "waiting_submission") {
          tracked.status = "cancelled";
          tracked.errorMessage = `Komposisi dihapus (${reason})`;
        }
        removedCount += 1;
      }
    }

    if (removedCount > 0) {
      this.syncBatchFromQueueSnapshot(batch, this.queueManager.getSnapshot());
      this.evaluateTerminalState(batch);
      const snapshot = this.buildSnapshot(batch);
      this.latestSnapshot = structuredClone(snapshot);
      this.emitBatchChanged(snapshot);
    }
    return removedCount;
  }

  private drainAvailableSlots(isDynamicRefill: boolean): RenderQueueItemSnapshot[] {
    const batch = this.activeBatch;
    if (!batch || batch.cancelRequested || batch.pendingSubmissions.length === 0) {
      return [];
    }

    if (this.draining) {
      this.needsDrainAgain = true;
      return [];
    }

    this.draining = true;
    const newlyEnqueued: RenderQueueItemSnapshot[] = [];

    try {
      this.queueManager.runWithCoalescedQueueSnapshots(() => {
        do {
          this.needsDrainAgain = false;
          while (!batch.cancelRequested && batch.pendingSubmissions.length > 0) {
            const snap = this.queueManager.getSnapshot();
            this.recordObservedQueueDepth(snap);

            const freePendingSlots = Math.max(0, this.queueManager.maxQueueCapacity - snap.queuedCount);
            if (freePendingSlots <= 0) {
              break;
            }

            const candidate = batch.pendingSubmissions.shift()!;
            if (batch.submittedJobIds.has(candidate.jobId)) {
              continue;
            }

            try {
              const { item } = this.queueManager.enqueue({
                sessionId: candidate.sessionId,
                title: candidate.title,
                request: candidate.request,
                onProgress: candidate.onProgress,
              });
              batch.submittedJobIds.add(candidate.jobId);
              newlyEnqueued.push(item);

              const tracked = batch.jobsById.get(candidate.jobId);
              if (tracked) {
                tracked.status = item.status;
                tracked.outputPath = item.outputPath;
              }
            } catch (err: unknown) {
              if (err instanceof RenderQueueError && err.code === "RENDER_QUEUE_FULL") {
                // Pending queue capacity filled concurrently; return candidate to front and wait.
                batch.pendingSubmissions.unshift(candidate);
                break;
              }
              // Stale session/path/composition invalidated before enqueue; mark cancelled and continue batch.
              const tracked = batch.jobsById.get(candidate.jobId);
              if (tracked) {
                tracked.status = "cancelled";
                tracked.errorMessage = err instanceof Error ? err.message : String(err);
              }
            }
          }
        } while (this.needsDrainAgain && !batch.cancelRequested && batch.pendingSubmissions.length > 0);
      });
    } finally {
      this.draining = false;
    }

    if (newlyEnqueued.length > 0 && isDynamicRefill) {
      const remainingAfter = batch.pendingSubmissions.length;
      batch.lastTransitionNote = UI_STRINGS.renderProgress.batchFeedingNextNote(
        newlyEnqueued.length + remainingAfter
      );
    }

    const postSnap = this.queueManager.getSnapshot();
    this.recordObservedQueueDepth(postSnap);

    return newlyEnqueued;
  }

  private syncBatchFromQueueSnapshot(batch: InternalBatchRun, queueSnapshot: RenderQueueSnapshot): void {
    const byJobId = new Map<string, RenderQueueItemSnapshot>();
    for (const item of queueSnapshot.items) {
      byJobId.set(item.jobId, item);
    }

    for (const jobId of batch.jobOrder) {
      const tracked = batch.jobsById.get(jobId);
      if (!tracked) continue;
      const qItem = byJobId.get(jobId);
      if (!qItem) continue;
      tracked.status = qItem.status;
      if (qItem.outputPath) tracked.outputPath = qItem.outputPath;
      if (qItem.errorMessage !== undefined) {
        tracked.errorMessage = qItem.errorMessage;
      } else if (qItem.cancelReason && qItem.status === "cancelled" && !tracked.errorMessage) {
        tracked.errorMessage = qItem.cancelReason;
      }
    }
  }

  private evaluateTerminalState(batch: InternalBatchRun): void {
    if (batch.pendingSubmissions.length > 0 || batch.tearingDownJobIds.size > 0) {
      return;
    }

    for (const jobId of batch.jobOrder) {
      const tracked = batch.jobsById.get(jobId);
      if (!tracked) continue;
      if (
        tracked.status === "waiting_submission" ||
        tracked.status === "queued" ||
        tracked.status === "rendering"
      ) {
        return;
      }
    }

    if (batch.status === "running" || batch.status === "cancelling") {
      batch.status = batch.cancelRequested ? "cancelled" : "completed";
      batch.finishedAtMs = batch.finishedAtMs ?? Date.now();
    }
  }

  private buildSnapshot(batch: InternalBatchRun): BatchRenderStateSnapshot {
    const queueSnap = this.queueManager.getSnapshot();
    const activeOrQueuedInQueueCount = queueSnap.activeCount + queueSnap.queuedCount;

    let renderingCount = 0;
    let queuedCount = 0;
    let waitingForCapacityCount = 0;
    let completedCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    const jobs: BatchTrackedJobSnapshot[] = [];

    for (const jobId of batch.jobOrder) {
      const tracked = batch.jobsById.get(jobId);
      if (!tracked) continue;
      const copy: BatchTrackedJobSnapshot = { ...tracked };
      jobs.push(copy);
      switch (copy.status) {
        case "rendering":
          renderingCount += 1;
          break;
        case "queued":
          queuedCount += 1;
          break;
        case "waiting_submission":
          waitingForCapacityCount += 1;
          break;
        case "complete":
          completedCount += 1;
          break;
        case "failed":
          failedCount += 1;
          break;
        case "cancelled":
          cancelledCount += 1;
          break;
      }
    }

    return {
      batchId: batch.batchId,
      status: batch.status,
      totalRequested: jobs.length,
      enqueuedCount: batch.submittedJobIds.size,
      renderingCount,
      queuedCount,
      waitingForCapacityCount,
      activeOrQueuedInQueueCount,
      maxQueueCapacity: this.queueManager.maxQueueCapacity,
      completedCount,
      failedCount,
      cancelledCount,
      skippedCount: batch.skippedItems.length,
      lastTransitionNote: batch.lastTransitionNote,
      startedAtMs: batch.startedAtMs,
      finishedAtMs: batch.finishedAtMs,
      jobs,
      skippedItems: batch.skippedItems.map((s) => ({ ...s })),
    };
  }

  private emitBatchChanged(snapshot: BatchRenderStateSnapshot): void {
    if (this.onBatchChanged) {
      this.onBatchChanged(structuredClone(snapshot));
    }
  }
}
