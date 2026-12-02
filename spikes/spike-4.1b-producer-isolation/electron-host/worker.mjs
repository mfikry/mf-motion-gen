import path from "node:path";
import { pathToFileURL } from "node:url";

const C0_BIN =
  "C:\\Users\\User\\.cache\\hyperframes\\chrome\\chrome-headless-shell\\win64-158.0.8127.36\\chrome-headless-shell-win64\\chrome-headless-shell.exe";

const activeJobs = new Map();
let port = null;
let workerReady = false;

function assertWorkerJobActive(jobId) {
  const entry = activeJobs.get(jobId);
  if (!entry || entry.cancelled || entry.controller.signal.aborted) {
    throw new Error("WORKER_JOB_INACTIVE_OR_ABORTED");
  }
}

function send(msg) {
  if (port) {
    port.postMessage(msg);
  } else if (process.parentPort) {
    process.parentPort.postMessage(msg);
  }
}

async function handlePortMessage(data) {
  if (!data || typeof data !== "object") return;

  if (data.type === "ping") {
    send({ type: "pong", pid: process.pid, ts: Date.now() });
    return;
  }

  if (data.type === "cancel") {
    const entry = activeJobs.get(data.jobId);
    if (entry) {
      entry.cancelled = true;
      entry.cancelIssuedAt = Date.now();
      entry.controller.abort(new Error(data.reason || "USER_CANCELLED"));
    }
    return;
  }

  if (data.type === "start") {
    const engineVer = data.engineVer || "0.9.93";
    const engineBase = path.resolve(data.spikeRoot, "engines", `v${engineVer}`, "node_modules");
    const enginePkg = await import(pathToFileURL(path.join(engineBase, "@hyperframes/engine/dist/index.js")).href);
    const producerPkg = await import(pathToFileURL(path.join(engineBase, "@hyperframes/producer/dist/index.js")).href);

    const controller = new AbortController();
    activeJobs.set(data.jobId, {
      controller,
      cancelled: false,
      triggeredTestHook: false,
      cancelIssuedAt: null,
    });

    const prodCfg = enginePkg.resolveConfig({
      chromePath: C0_BIN,
      useDrawElement: false,
      enableBrowserPool: false,
    });

    const job = producerPkg.createRenderJob({
      fps: data.fps || { num: 30, den: 1 },
      quality: data.quality || "standard",
      format: data.format || "mp4",
      workers: data.workers ?? 1,
      strictness: data.strictness || "best-effort",
      entryFile: data.entryFile || "index.html",
      producerConfig: prodCfg,
    });

    const startedAt = Date.now();
    try {
      assertWorkerJobActive(data.jobId);
      const result = await producerPkg.executeRenderJob(
        job,
        data.stageDir,
        data.outputPath,
        (updatedJob, message) => {
          assertWorkerJobActive(data.jobId);
          const stageCode = updatedJob?.stageProgress?.code || null;
          const stageDone = updatedJob?.stageProgress?.done ?? null;
          const stageTotal = updatedJob?.stageProgress?.total ?? null;
          const framesRendered = updatedJob?.framesRendered ?? 0;
          const totalFrames = updatedJob?.totalFrames ?? null;

          send({
            type: "progress",
            jobId: data.jobId,
            pid: process.pid,
            stageCode,
            stageDone,
            stageTotal,
            framesRendered,
            totalFrames,
            progress: updatedJob?.progress ?? 0,
            currentStage: updatedJob?.currentStage || message || "",
            ts: Date.now(),
          });

          const entry = activeJobs.get(data.jobId);
          const triggerMinFrames = data.triggerMinFrames ?? 4;
          if (entry && !entry.triggeredTestHook && stageCode === "capture" && framesRendered >= triggerMinFrames) {
            if (data.testMode === "crash_abort") {
              entry.triggeredTestHook = true;
              send({ type: "test_hook_fired", mode: "crash_abort", jobId: data.jobId, pid: process.pid, framesRendered });
              setTimeout(() => {
                process.abort();
              }, 30);
            } else if (data.testMode === "crash_throw") {
              entry.triggeredTestHook = true;
              send({ type: "test_hook_fired", mode: "crash_throw", jobId: data.jobId, pid: process.pid, framesRendered });
              setTimeout(() => {
                throw new Error("SIMULATED_UNCAUGHT_WORKER_CRASH");
              }, 30);
            } else if (data.testMode === "hang_event_loop") {
              entry.triggeredTestHook = true;
              send({ type: "test_hook_fired", mode: "hang_event_loop", jobId: data.jobId, pid: process.pid, framesRendered });
              setTimeout(() => {
                // Synchronous JS hang: worker cannot process MessagePort cancel!
                while (true) {}
              }, 50);
            }
          }
        },
        controller.signal
      );

      send({
        type: "done",
        jobId: data.jobId,
        pid: process.pid,
        wallMs: Date.now() - startedAt,
        outcome: result?.outcome ?? job.outcome ?? null,
        status: result?.status ?? job.status ?? null,
        framesRendered: result?.framesRendered ?? job.framesRendered ?? null,
        totalFrames: result?.totalFrames ?? job.totalFrames ?? null,
        outputPath: data.outputPath,
      });
    } catch (err) {
      const entry = activeJobs.get(data.jobId);
      send({
        type: "error",
        jobId: data.jobId,
        pid: process.pid,
        wallMs: Date.now() - startedAt,
        abortToExitMs: entry?.cancelIssuedAt ? Date.now() - entry.cancelIssuedAt : null,
        name: err?.name || "Error",
        reason: err?.reason ?? null,
        message: err?.message || String(err),
        isRenderCancelledError: err instanceof producerPkg.RenderCancelledError || err?.name === "RenderCancelledError",
        jobStatus: job.status,
        jobOutcome: job.outcome ?? null,
        failedStage: job.failedStage ?? null,
      });
    } finally {
      activeJobs.delete(data.jobId);
    }
  }
}

if (!process.parentPort) {
  throw new Error("worker.mjs must run inside Electron utilityProcess");
}

process.parentPort.on("message", (event) => {
  const data = event?.data;
  if (data?.type === "init" && event.ports && event.ports[0]) {
    port = event.ports[0];
    port.on("message", (portEv) => {
      handlePortMessage(portEv.data).catch((err) => {
        send({ type: "worker_internal_error", message: err?.message || String(err), stack: err?.stack });
      });
    });
    port.start();
    if (!workerReady) {
      workerReady = true;
      port.postMessage({
        type: "ready",
        pid: process.pid,
        nodeVersion: process.version,
        electronVersion: process.versions.electron || null,
      });
    }
    return;
  }

  handlePortMessage(data).catch((err) => {
    send({ type: "worker_internal_error", message: err?.message || String(err), stack: err?.stack });
  });
});
