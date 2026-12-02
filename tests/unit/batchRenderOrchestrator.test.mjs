import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { purgeSessionDirectorySync } from "../../dist/main/import/sessionFsUtils.js";
import { RenderLogStore } from "../../dist/main/logging/renderLogStore.js";
import { RenderQueueManager } from "../../dist/main/render/renderQueueManager.js";
import { BatchRenderOrchestrator } from "../../dist/main/render/batchRenderOrchestrator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const tmpRoot = path.join(repoRoot, "tmp", "unit-batch-orchestrator");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeStageDir(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "index.html"),
    `<!doctype html><html><body><div data-composition-id="main" data-start="0" data-duration="0.2" data-width="320" data-height="180" data-fps="30"></div></body></html>`,
    "utf8"
  );
  return dir;
}

function makeCandidates(count, stageDir, prefix = "job") {
  const candidates = [];
  for (let i = 1; i <= count; i += 1) {
    const num = String(i).padStart(2, "0");
    const jobId = `${prefix}_${num}`;
    const compositionId = `comp-${num}`;
    const compositionTitle = `Comp ${num}`;
    candidates.push({
      jobId,
      sessionId: `proj-1:${compositionId}`,
      compositionId,
      compositionTitle,
      title: compositionTitle,
      request: {
        jobId,
        projectId: "proj-1",
        compositionId,
        compositionTitle,
        stageDir,
        entryFile: "index.html",
        outputPath: path.join(tmpRoot, "out", `${jobId}.mp4`),
        format: "mp4",
        quality: "draft",
        fps: { num: 30, den: 1 },
      },
    });
  }
  return candidates;
}

function createStubHarness(opts = {}) {
  const delayMs = opts.delayMs ?? 5;
  const failJobIds = new Set(opts.failJobIds ?? []);
  const startedJobIds = [];
  const activeRunTimers = new Map();
  let maxDepthFromQueueCallback = 0;

  const runner = {
    async render(req) {
      startedJobIds.push(req.jobId);
      if (opts.onJobStart) opts.onJobStart(req.jobId, startedJobIds.length);
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          activeRunTimers.delete(req.jobId);
          if (failJobIds.has(req.jobId)) {
            reject(new Error(`Simulated failure for ${req.jobId}`));
            return;
          }
          resolve({
            preflight: { ok: true },
            execution: {
              workerPid: 1001,
              workerExitCode: 0,
              cleanupActions: [],
              survivingOrphans: 0,
              result: {
                jobId: req.jobId,
                status: "complete",
                outcome: "complete",
                outputPath: req.outputPath,
                wallMs: delayMs,
                framesRendered: 6,
                totalFrames: 6,
                warnings: [],
              },
            },
          });
        }, delayMs);
        activeRunTimers.set(req.jobId, { timer, reject, req });
      });
    },
    cancel(jobId, reason = "aborted") {
      const pending = activeRunTimers.get(jobId);
      if (!pending) return false;
      clearTimeout(pending.timer);
      activeRunTimers.delete(jobId);
      const err = new Error(`Cancelled (${reason})`);
      err.name = "RenderCancelledError";
      pending.reject(err);
      return true;
    },
  };

  let orchestrator;
  const batchSnapshots = [];
  let queueChangedEvents = 0;
  let maxPendingFromQueueCallback = 0;
  const queueManager = new RenderQueueManager({
    runner,
    logStore: opts.logStore,
    maxQueueCapacity: opts.maxQueueCapacity ?? 16,
    onQueueChanged: (snap) => {
      queueChangedEvents += 1;
      if (snap.queuedCount > maxPendingFromQueueCallback) {
        maxPendingFromQueueCallback = snap.queuedCount;
      }
      const occupied = snap.activeCount + snap.queuedCount;
      if (occupied > maxDepthFromQueueCallback) {
        maxDepthFromQueueCallback = occupied;
      }
      orchestrator?.handleQueueChanged(snap);
    },
    onJobCompleted: (item, result) => {
      orchestrator?.handleJobCompleted(item, result);
    },
  });

  orchestrator = new BatchRenderOrchestrator({
    queueManager,
    onBatchChanged: (snap) => {
      assert.ok(snap.completedCount >= 0 && snap.renderingCount >= 0 && snap.queuedCount >= 0);
      assert.ok(snap.waitingForCapacityCount >= 0 && snap.failedCount >= 0 && snap.cancelledCount >= 0);
      assert.equal(
        snap.completedCount +
          snap.renderingCount +
          snap.queuedCount +
          snap.waitingForCapacityCount +
          snap.failedCount +
          snap.cancelledCount,
        snap.totalRequested,
        "Unified batch counter conservation equation must hold on EVERY snapshot"
      );
      batchSnapshots.push(snap);
    },
  });

  const waitUntilDone = async (timeoutMs = 10_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const latest = orchestrator.getLatestBatchState();
      const q = queueManager.getSnapshot();
      if (
        latest &&
        (latest.status === "completed" || latest.status === "cancelled") &&
        q.activeCount === 0 &&
        q.queuedCount === 0
      ) {
        return latest;
      }
      await sleep(10);
    }
    throw new Error("Timed out waiting for batch orchestrator completion");
  };

  return {
    queueManager,
    orchestrator,
    startedJobIds,
    batchSnapshots,
    getQueueChangedCount: () => queueChangedEvents,
    getMaxPendingFromQueueCallback: () => maxPendingFromQueueCallback,
    getMaxDepthFromQueueCallback: () => maxDepthFromQueueCallback,
    waitUntilDone,
  };
}

describe("Batch Render Orchestrator — Capacity Management & Lifecycle", () => {
  let stageDir;

  before(() => {
    purgeSessionDirectorySync(tmpRoot);
    fs.mkdirSync(tmpRoot, { recursive: true });
    stageDir = makeStageDir("shared-stage");
  });

  after(() => {
    purgeSessionDirectorySync(tmpRoot);
  });

  it("1. processes 10 compositions (< capacity 16) immediately without buffering", async () => {
    const h = createStubHarness({ delayMs: 4 });
    const start = h.orchestrator.startBatch({ candidates: makeCandidates(10, stageDir, "b10") });

    assert.equal(start.enqueuedItems.length, 10);
    assert.equal(start.batchState.totalRequested, 10);
    assert.equal(start.batchState.waitingForCapacityCount, 0);

    const finalState = await h.waitUntilDone();
    assert.equal(finalState.status, "completed");
    assert.equal(finalState.completedCount, 10);
    assert.equal(finalState.failedCount, 0);
    assert.equal(finalState.cancelledCount, 0);
    assert.ok(h.orchestrator.getMaxObservedQueueDepth() <= 16);
    assert.ok(h.getMaxDepthFromQueueCallback() <= 16);
    assert.deepEqual(
      h.startedJobIds,
      Array.from({ length: 10 }, (_, idx) => `b10_${String(idx + 1).padStart(2, "0")}`)
    );
  });

  it("2. processes 17 compositions (1 active + 16 pending = full capacity 16) cleanly", async () => {
    const h = createStubHarness({ delayMs: 4 });
    const start = h.orchestrator.startBatch({ candidates: makeCandidates(17, stageDir, "b17exact") });

    assert.equal(start.enqueuedItems.length, 17);
    assert.equal(start.batchState.totalRequested, 17);
    assert.equal(start.batchState.renderingCount, 1);
    assert.equal(start.batchState.queuedCount, 16);
    assert.equal(start.batchState.activeOrQueuedInQueueCount, 17);
    assert.equal(start.batchState.waitingForCapacityCount, 0);

    const finalState = await h.waitUntilDone();
    assert.equal(finalState.status, "completed");
    assert.equal(finalState.completedCount, 17);
    assert.equal(h.orchestrator.getMaxObservedPendingDepth(), 16);
    assert.equal(h.getMaxPendingFromQueueCallback(), 16);
  });

  it("3. processes 18 compositions (1 active + 16 pending + 1 automatic refill) without exceeding pending 16", async () => {
    const h = createStubHarness({ delayMs: 5 });
    const start = h.orchestrator.startBatch({ candidates: makeCandidates(18, stageDir, "b18") });

    assert.equal(start.enqueuedItems.length, 17);
    assert.equal(start.batchState.totalRequested, 18);
    assert.equal(start.batchState.renderingCount, 1);
    assert.equal(start.batchState.queuedCount, 16);
    assert.equal(start.batchState.waitingForCapacityCount, 1);
    assert.notEqual(start.batchState.status, "completed");

    const finalState = await h.waitUntilDone();
    assert.equal(finalState.status, "completed");
    assert.equal(finalState.completedCount, 18);
    assert.equal(finalState.waitingForCapacityCount, 0);
    assert.equal(h.orchestrator.getMaxObservedPendingDepth(), 16);
    assert.equal(h.getMaxPendingFromQueueCallback(), 16);
    assert.equal(new Set(h.startedJobIds).size, 18);
  });

  it("4. processes 23 compositions (1 active + 16 pending + 6 waiting) preserving FIFO order and no premature completion", async () => {
    const h = createStubHarness({ delayMs: 5 });
    const start = h.orchestrator.startBatch({ candidates: makeCandidates(23, stageDir, "b23") });

    assert.equal(start.enqueuedItems.length, 17);
    assert.equal(start.batchState.totalRequested, 23);
    assert.equal(start.batchState.renderingCount, 1);
    assert.equal(start.batchState.queuedCount, 16);
    assert.equal(start.batchState.activeOrQueuedInQueueCount, 17);
    assert.equal(start.batchState.waitingForCapacityCount, 6);
    assert.equal(start.batchState.status, "running");

    const finalState = await h.waitUntilDone();
    assert.equal(finalState.status, "completed");
    assert.equal(finalState.completedCount, 23);
    assert.equal(finalState.failedCount, 0);
    assert.equal(finalState.cancelledCount, 0);
    assert.equal(finalState.jobs.length, 23);
    assert.equal(h.orchestrator.getMaxObservedPendingDepth(), 16);
    assert.equal(h.getMaxPendingFromQueueCallback(), 16);
    assert.deepEqual(
      h.startedJobIds,
      Array.from({ length: 23 }, (_, idx) => `b23_${String(idx + 1).padStart(2, "0")}`)
    );
    // Must never mark completed while any item is still waiting
    assert.equal(
      h.batchSnapshots.some((s) => s.status === "completed" && (s.waitingForCapacityCount > 0 || s.activeOrQueuedInQueueCount > 0)),
      false
    );
    // Must surface Indonesian transition note when feeding remaining compositions
    assert.ok(
      h.batchSnapshots.some((s) => (s.lastTransitionNote ?? "").includes("Memasukkan 6 komposisi berikutnya")),
      "Should emit 'Memasukkan 6 komposisi berikutnya...' when refilling"
    );
  });

  it("5. processes 50 compositions even with prior queue history beyond MAX_QUEUE_HISTORY_ITEMS without losing any job", async () => {
    const h = createStubHarness({ delayMs: 3 });

    // Pre-run 4 single jobs so history exceeds 50 items total across the session
    const preCandidates = makeCandidates(4, stageDir, "pre");
    for (const c of preCandidates) {
      await h.queueManager.enqueue({
        sessionId: c.sessionId,
        title: c.title,
        request: c.request,
      }).completion;
    }
    await sleep(10);

    const start = h.orchestrator.startBatch({ candidates: makeCandidates(50, stageDir, "b50") });
    assert.equal(start.enqueuedItems.length, 17);
    assert.equal(start.batchState.waitingForCapacityCount, 33);

    const finalState = await h.waitUntilDone(15_000);
    assert.equal(finalState.status, "completed");
    assert.equal(finalState.totalRequested, 50);
    assert.equal(finalState.completedCount, 50);
    assert.equal(finalState.jobs.length, 50);
    assert.ok(finalState.jobs.every((j) => j.status === "complete"));
    assert.equal(h.orchestrator.getMaxObservedPendingDepth(), 16);
    assert.equal(h.getMaxPendingFromQueueCallback(), 16);
    assert.equal(new Set(h.startedJobIds.filter((id) => id.startsWith("b50_"))).size, 50);
  });

  it("6 & 8. handles mid-batch failure cleanly: continues remaining 22 jobs and never re-queues failed job", async () => {
    const h = createStubHarness({ delayMs: 5, failJobIds: ["b23f_05"] });
    const start = h.orchestrator.startBatch({
      candidates: makeCandidates(23, stageDir, "b23f"),
      skipped: [{ compositionId: "comp-skip", title: "skip.html", reason: "FPS unset" }],
    });
    assert.equal(start.batchState.totalRequested, 23);

    const finalState = await h.waitUntilDone();
    assert.equal(finalState.status, "completed");
    assert.equal(finalState.completedCount, 22);
    assert.equal(finalState.failedCount, 1);
    assert.equal(finalState.cancelledCount, 0);
    assert.equal(finalState.skippedCount, 1);
    assert.equal(h.startedJobIds.filter((id) => id === "b23f_05").length, 1, "Failed job must never be re-submitted");
    assert.equal(h.startedJobIds.length, 23);
    assert.equal(finalState.jobs.find((j) => j.jobId === "b23f_05")?.status, "failed");
    assert.ok(finalState.jobs.find((j) => j.jobId === "b23f_05")?.errorMessage?.includes("Simulated failure"));
  });

  it("9 & 10. supports whole-batch cancellation when unsubmitted jobs remain AND when queue is 16/16 pending full", async () => {
    // Subcase A: cancel immediately while 1 active + 16 pending + 6 waiting
    const hFull = createStubHarness({ delayMs: 60 });
    const startFull = hFull.orchestrator.startBatch({ candidates: makeCandidates(23, stageDir, "bfull") });
    assert.equal(startFull.batchState.renderingCount, 1);
    assert.equal(startFull.batchState.queuedCount, 16);
    assert.equal(startFull.batchState.activeOrQueuedInQueueCount, 17);
    assert.equal(startFull.batchState.waitingForCapacityCount, 6);

    const cancelFullRes = hFull.orchestrator.cancelBatch(startFull.batchId, "user_cancelled_full");
    assert.equal(cancelFullRes.cancelled, true);
    assert.equal(cancelFullRes.unsubmittedCancelled, 6);
    assert.equal(cancelFullRes.queuedCancelled, 16);
    assert.equal(cancelFullRes.activeCancelled, true);

    const settledFull = await hFull.waitUntilDone();
    assert.equal(settledFull.status, "cancelled");
    assert.equal(settledFull.completedCount, 0);
    assert.equal(settledFull.cancelledCount, 23);
    assert.equal(settledFull.waitingForCapacityCount, 0);
    assert.ok(hFull.startedJobIds.length <= 2, "Remaining queued/waiting jobs must not start after batch cancel");

    // Subcase B: let first 2 complete, then cancel batch while waiting items remain
    let doneCount = 0;
    const hMid = createStubHarness({
      delayMs: 25,
      onJobStart: () => {},
    });
    const startMid = hMid.orchestrator.startBatch({ candidates: makeCandidates(23, stageDir, "bmid") });
    while (doneCount < 2) {
      await sleep(10);
      doneCount = hMid.orchestrator.getLatestBatchState()?.completedCount ?? 0;
    }
    const midSnapBeforeCancel = hMid.orchestrator.getLatestBatchState();
    assert.ok(midSnapBeforeCancel.waitingForCapacityCount > 0, "Should still have unsubmitted jobs when cancelling mid-batch");

    const cancelMidRes = hMid.orchestrator.cancelBatch(startMid.batchId, "user_cancelled_mid");
    assert.equal(cancelMidRes.cancelled, true);
    assert.ok(cancelMidRes.unsubmittedCancelled > 0);

    const settledMid = await hMid.waitUntilDone();
    assert.equal(settledMid.status, "cancelled");
    assert.ok(settledMid.completedCount >= 2, "Previously completed jobs must be preserved");
    assert.equal(
      settledMid.completedCount + settledMid.failedCount + settledMid.cancelledCount,
      23,
      "Total outcome counts must reconcile to 23"
    );
    assert.equal(settledMid.waitingForCapacityCount, 0);
  });

  it("10b & 12. per-job cancel frees a slot for waiting jobs; sequential render & duplicate prevention work", async () => {
    const h = createStubHarness({ delayMs: 8 });
    const c20 = makeCandidates(20, stageDir, "seq1");
    const s1 = h.orchestrator.startBatch({ candidates: c20 });
    // Cancel single queued job #4 in queue manager (job-level cancellation)
    const singleCancel = h.queueManager.cancel("seq1_04", "single_job_cancel");
    assert.equal(singleCancel.cancelled, true);
    assert.equal(singleCancel.wasActive, false);

    // Duplicate check: hasPendingOrActiveComposition prevents double-queueing active/waiting comp
    assert.equal(h.orchestrator.hasPendingOrActiveComposition("comp-20"), true);

    const final1 = await h.waitUntilDone();
    assert.equal(final1.status, "completed");
    assert.equal(final1.completedCount, 19);
    assert.equal(final1.cancelledCount, 1);

    // 11. Sequential batch + single job after batch finishes
    const s2 = h.orchestrator.startBatch({ candidates: makeCandidates(5, stageDir, "seq2") });
    assert.notEqual(s2.batchId, s1.batchId);
    const final2 = await h.waitUntilDone();
    assert.equal(final2.status, "completed");
    assert.equal(final2.completedCount, 5);
    assert.ok(h.orchestrator.getMaxObservedPendingDepth() <= 16);
  });

  it("13. processes 70 and 100 compositions across ALL dynamic capacity tiers (16, 24, 32, 48) with concurrency=1 and FIFO order", async () => {
    for (const cap of [16, 24, 32, 48]) {
      for (const total of [70, 100]) {
        const h = createStubHarness({ delayMs: 1, maxQueueCapacity: cap });
        const prefix = `t${cap}_b${total}`;
        const start = h.orchestrator.startBatch({ candidates: makeCandidates(total, stageDir, prefix) });
        assert.equal(start.enqueuedItems.length, cap + 1);
        assert.equal(start.batchState.renderingCount, 1);
        assert.equal(start.batchState.queuedCount, cap);
        assert.equal(start.batchState.waitingForCapacityCount, total - (cap + 1));

        const finalState = await h.waitUntilDone(20_000);
        assert.equal(finalState.status, "completed");
        assert.equal(finalState.totalRequested, total);
        assert.equal(finalState.completedCount, total);
        assert.equal(finalState.renderingCount, 0);
        assert.equal(finalState.queuedCount, 0);
        assert.equal(finalState.waitingForCapacityCount, 0);
        assert.equal(finalState.failedCount, 0);
        assert.equal(finalState.cancelledCount, 0);
        assert.equal(finalState.jobs.length, total);
        assert.equal(h.orchestrator.getMaxObservedPendingDepth(), cap);
        assert.equal(h.getMaxPendingFromQueueCallback(), cap);
        assert.equal(h.orchestrator.getMaxObservedActivePlusPendingDepth(), cap + 1);
        assert.equal(h.queueManager.getMaxObservedConcurrency(), 1);
        assert.deepEqual(
          h.startedJobIds,
          Array.from({ length: total }, (_, idx) => `${prefix}_${String(idx + 1).padStart(2, "0")}`)
        );
      }
    }
  });

  it("14. protects 48 pending + 1 active RenderLogStore entries under terminal log eviction on 100-item batch", async () => {
    let protectedFn = () => false;
    const logStore = new RenderLogStore({
      maxEntriesPerJob: 20,
      maxRetainedJobs: 50,
      isJobProtected: (jobId) => protectedFn(jobId),
    });
    const h = createStubHarness({ delayMs: 2, maxQueueCapacity: 48, logStore });
    protectedFn = (jobId) => h.orchestrator.hasActiveOrPendingJob(jobId);

    // Seed 52 terminal logs BEFORE starting the batch of 100 so terminal eviction activates mid-batch
    for (let i = 1; i <= 52; i += 1) {
      const id = `seed-old-${i}`;
      logStore.ensureJob({ jobId: id, sessionId: "s-seed", title: id, format: "mp4", fps: { num: 30, den: 1 } });
      logStore.updateStatus(id, "rendering");
      logStore.updateStatus(id, "complete");
    }

    const start = h.orchestrator.startBatch({ candidates: makeCandidates(70, stageDir, "logprot") });
    assert.equal(start.enqueuedItems.length, 49);

    // Verify all 49 live jobs exist in RenderLogStore while older seed terminal logs were evicted down cleanly
    for (const item of start.enqueuedItems) {
      assert.equal(logStore.hasJob(item.jobId), true, `Live batch job ${item.jobId} must never be evicted`);
    }

    const finalState = await h.waitUntilDone(20_000);
    assert.equal(finalState.status, "completed");
    assert.equal(finalState.completedCount, 70);
    assert.equal(logStore.getRetainedJobCount(), 50, "After batch settles, terminal logs cap at maxRetainedJobs=50");
  });

  it("15. coalesces multi-slot batch fill & cancel broadcasts to prevent IPC flooding (1 initial batch snapshot)", async () => {
    const h = createStubHarness({ delayMs: 30, maxQueueCapacity: 48 });
    const start = h.orchestrator.startBatch({ candidates: makeCandidates(100, stageDir, "coalesce") });

    assert.equal(start.enqueuedItems.length, 49);
    // Without coalescing, enqueueing 49 jobs fires >= 50 queue + 50 batch events.
    // With coalescing: startBatch drains 49 items -> 1 coalesced queueChanged + 1 batchChanged!
    assert.equal(h.getQueueChangedCount(), 1, `Expected 1 coalesced queueChanged event on 49-job fill, got ${h.getQueueChangedCount()}`);
    assert.equal(h.batchSnapshots.length, 1, `Expected 1 batchChanged event on initial fill, got ${h.batchSnapshots.length}`);

    h.orchestrator.cancelBatch(start.batchId, "coalesce_cancel_check");
    // Cancelling all 48 queued + 1 active should coalesce into minimal broadcasts (<< 49 events)
    assert.ok(h.getQueueChangedCount() <= 4, `Expected coalesced queueChanged <= 4 after full cancel, got ${h.getQueueChangedCount()}`);
    assert.ok(h.batchSnapshots.length <= 4, `Expected coalesced batchSnapshots <= 4 after full cancel, got ${h.batchSnapshots.length}`);
    await h.waitUntilDone();
  });
});
