const { app, utilityProcess, MessageChannelMain } = require("electron");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const spikeRoot = path.resolve(__dirname, "..");
const workerPath = path.join(__dirname, "worker.mjs");
const configPath = process.env.MF_T3T4_CONFIG;
if (!configPath) {
  console.error("MF_T3T4_CONFIG env var is required");
  process.exit(2);
}
const runConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function queryMediaAndWorkerProcesses() {
  const psScript = `
    $procs = Get-CimInstance Win32_Process | Where-Object {
      $_.Name -in @('chrome-headless-shell.exe','chrome.exe','ffmpeg.exe','electron.exe')
    } | Select-Object ProcessId, ParentProcessId, Name, CommandLine
    $procs | ConvertTo-Json -Compress
  `;
  const res = spawnSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0 || !res.stdout.trim()) return [];
  const parsed = JSON.parse(res.stdout.trim());
  return Array.isArray(parsed) ? parsed : [parsed];
}

function findWorkerDescendants(allProcs, workerPid, stagePattern) {
  const byParent = new Map();
  for (const p of allProcs) {
    if (!byParent.has(p.ParentProcessId)) byParent.set(p.ParentProcessId, []);
    byParent.get(p.ParentProcessId).push(p);
  }
  const matched = new Map();
  const queue = [workerPid];
  const visited = new Set([workerPid]);
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const child of byParent.get(cur) || []) {
      matched.set(child.ProcessId, child);
      if (!visited.has(child.ProcessId)) {
        visited.add(child.ProcessId);
        queue.push(child.ProcessId);
      }
    }
  }
  // Also catch grandchildren whose immediate parent (worker) already died on Windows,
  // or processes referencing our unique stage dir or workerPid parent.
  const normPattern = stagePattern ? stagePattern.toLowerCase() : null;
  for (const p of allProcs) {
    if (p.ProcessId === workerPid) continue;
    const isMedia = p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe";
    if (!isMedia) continue;
    if (p.ParentProcessId === workerPid) {
      matched.set(p.ProcessId, p);
      continue;
    }
    const cmd = (p.CommandLine || "").toLowerCase();
    if (normPattern && cmd.includes(normPattern)) {
      matched.set(p.ProcessId, p);
    }
  }
  return Array.from(matched.values());
}

function summarizeMediaProcs(procs) {
  return procs
    .filter((p) => p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe")
    .map((p) => ({
      pid: p.ProcessId,
      parentPid: p.ParentProcessId,
      name: p.Name,
      cmdSample: (p.CommandLine || "").slice(0, 140),
    }));
}

function taskkillPid(pid, includeTree) {
  const args = ["/PID", String(pid)];
  if (includeTree) args.push("/T");
  args.push("/F");
  const res = spawnSync("taskkill.exe", args, { encoding: "utf8" });
  return {
    pid,
    includeTree,
    status: res.status,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
  };
}

function cleanupProcessTreeAndTracked(workerPid, trackedPids, stagePattern) {
  const actions = [];
  if (workerPid) {
    actions.push({ target: "worker_tree", ...taskkillPid(workerPid, true) });
  }
  for (const pid of trackedPids) {
    actions.push({ target: "tracked_descendant", ...taskkillPid(pid, true) });
  }
  const postScan = queryMediaAndWorkerProcesses();
  const stragglers = findWorkerDescendants(postScan, workerPid || -1, stagePattern).filter(
    (p) => p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe"
  );
  for (const s of stragglers) {
    actions.push({ target: "straggler_tree", ...taskkillPid(s.ProcessId, true) });
  }
  return actions;
}

function findOrphansRelativeToBaseline(baselinePids, trackedPids, workerPid, stagePattern) {
  const all = queryMediaAndWorkerProcesses();
  const desc = findWorkerDescendants(all, workerPid || -1, stagePattern);
  const byPid = new Map();
  for (const p of desc) {
    if (p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe") {
      byPid.set(p.ProcessId, p);
    }
  }
  for (const p of all) {
    if (
      (p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe") &&
      !baselinePids.has(p.ProcessId) &&
      (trackedPids.has(p.ProcessId) || p.ParentProcessId === workerPid)
    ) {
      byPid.set(p.ProcessId, p);
    }
  }
  return summarizeMediaProcs(Array.from(byPid.values()));
}

function checkTransactionArtifacts(stageDir, outputPath) {
  const txDir = path.join(stageDir, ".hf-transaction");
  const entries = fs.existsSync(stageDir) ? fs.readdirSync(stageDir) : [];
  const tempFiles = entries.filter((name) => name.startsWith(".hf-") || name.endsWith(".tmp"));
  return {
    txDirExists: fs.existsSync(txDir),
    tempFilesInStage: tempFiles,
    outputExists: fs.existsSync(outputPath),
    outputSize: fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0,
  };
}

class WorkerHost {
  constructor() {
    this.child = null;
    this.port = null;
    this.pid = null;
    this.stderrChunks = [];
    this.stdoutChunks = [];
    this.exitInfo = null;
    this.listeners = new Set();
    this.exitPromise = null;
  }

  async spawn() {
    const { port1, port2 } = new MessageChannelMain();
    this.port = port1;
    this.stderrChunks = [];
    this.stdoutChunks = [];
    this.exitInfo = null;

    this.child = utilityProcess.fork(workerPath, [], {
      stdio: "pipe",
      serviceName: "mf-motion-render-worker",
    });

    this.child.stdout?.on("data", (d) => this.stdoutChunks.push(d.toString()));
    this.child.stderr?.on("data", (d) => this.stderrChunks.push(d.toString()));

    const spawnedPidPromise = new Promise((resolve) => {
      this.child.once("spawn", () => {
        this.pid = this.child.pid;
        resolve(this.child.pid);
      });
    });

    this.exitPromise = new Promise((resolve) => {
      this.child.once("exit", (code) => {
        this.exitInfo = { code, exitedAt: Date.now() };
        resolve(this.exitInfo);
      });
    });

    const readyPromise = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("worker ready timeout")), 15000);
      this.port.on("message", (ev) => {
        const msg = ev.data;
        if (msg?.type === "ready") {
          clearTimeout(t);
          resolve(msg);
        }
        for (const fn of this.listeners) fn(msg);
      });
      this.port.start();
    });

    this.child.postMessage({ type: "init" }, [port2]);
    const pid = await spawnedPidPromise;
    const readyMsg = await readyPromise;
    return { pid, readyMsg };
  }

  onMessage(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  send(msg) {
    this.port.postMessage(msg);
  }

  async ping(timeoutMs = 2000) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          unsub();
          resolve(false);
        }
      }, timeoutMs);
      const unsub = this.onMessage((msg) => {
        if (msg?.type === "pong" && !done) {
          done = true;
          clearTimeout(timer);
          unsub();
          resolve(true);
        }
      });
      this.send({ type: "ping" });
    });
  }

  killOnly() {
    if (!this.child) return false;
    return this.child.kill();
  }
}

async function runCancelTest(host, { testId, stageDir, outputPath, cancelTriggerFn, jobId, entryFile = "index.html", format = "mp4", quality = "standard", workers = 1 }) {
  const baseline = new Set(queryMediaAndWorkerProcesses().map((p) => p.ProcessId));
  const trackedPids = new Set();
  const stagePattern = path.basename(stageDir);

  let cancelSentAt = null;
  let cancelTriggerStage = null;
  let cancelTriggerFrames = null;
  const seenStages = [];

  const result = await new Promise((resolve) => {
    const timeout = setTimeout(() => {
      unsub();
      resolve({ timedOut: true });
    }, 90000);

    const pollTimer = setInterval(() => {
      for (const p of findWorkerDescendants(queryMediaAndWorkerProcesses(), host.pid, stagePattern)) {
        if (p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe") {
          trackedPids.add(p.ProcessId);
        }
      }
    }, 350);

    const unsub = host.onMessage((msg) => {
      if (msg?.jobId !== jobId) return;
      if (msg.type === "progress") {
        if (msg.stageCode && seenStages[seenStages.length - 1] !== msg.stageCode) {
          seenStages.push(msg.stageCode);
        }
        if (cancelSentAt === null && cancelTriggerFn(msg)) {
          cancelSentAt = Date.now();
          cancelTriggerStage = msg.stageCode;
          cancelTriggerFrames = msg.framesRendered;
          host.send({ type: "cancel", jobId, reason: `cancel_at_${msg.stageCode}` });
        }
      } else if (msg.type === "error" || msg.type === "done") {
        clearTimeout(timeout);
        clearInterval(pollTimer);
        unsub();
        resolve({ ...msg, responseAfterCancelMs: cancelSentAt ? Date.now() - cancelSentAt : null });
      }
    });

    host.send({
      type: "start",
      jobId,
      engineVer: "0.9.93",
      spikeRoot,
      stageDir,
      outputPath,
      entryFile,
      format,
      quality,
      workers,
      testMode: "normal",
    });
  });

  await sleep(700);
  const orphansAfterCancel = findOrphansRelativeToBaseline(baseline, trackedPids, host.pid, stagePattern);
  const txState = checkTransactionArtifacts(stageDir, outputPath);
  const workerAliveAfterCancel = await host.ping(2000);
  const cleanups = orphansAfterCancel.length > 0 ? cleanupProcessTreeAndTracked(null, trackedPids, stagePattern) : [];

  return {
    testId,
    workerPid: host.pid,
    cancelSent: cancelSentAt !== null,
    cancelTriggerStage,
    cancelTriggerFrames,
    seenStages,
    observedDescendants: Array.from(trackedPids),
    result,
    orphansAfterCancel,
    txState,
    workerAliveAfterCancel,
    emergencyCleanup: cleanups,
  };
}

async function runCrashOrHangScenario({ scenarioId, mode, stageDir, outputPath, killAction }) {
  const baseline = new Set(queryMediaAndWorkerProcesses().map((p) => p.ProcessId));
  const trackedPids = new Set();
  const stagePattern = path.basename(stageDir);

  const host = new WorkerHost();
  const spawnInfo = await host.spawn();
  const jobId = `job_${scenarioId}_${Date.now()}`;

  let activeCaptureReached = false;
  let hookFiredMsg = null;
  let abortWaitTimedOut = false;
  let actionResult = null;
  let exitInfoBeforeCleanup = null;

  await new Promise((resolve) => {
    let resolved = false;
    const finish = () => {
      if (!resolved) {
        resolved = true;
        clearInterval(pollTimer);
        clearTimeout(safetyTimer);
        unsub();
        resolve();
      }
    };

    const safetyTimer = setTimeout(finish, 45000);
    const pollTimer = setInterval(() => {
      for (const p of findWorkerDescendants(queryMediaAndWorkerProcesses(), host.pid, stagePattern)) {
        if (p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe") {
          trackedPids.add(p.ProcessId);
        }
      }
    }, 250);

    const triggerAfterCapture = async () => {
      // Allow worker to spawn chrome and register child PIDs
      await sleep(300);
      for (const p of findWorkerDescendants(queryMediaAndWorkerProcesses(), host.pid, stagePattern)) {
        if (p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe") {
          trackedPids.add(p.ProcessId);
        }
      }

      if (mode === "taskkill_worker_only") {
        actionResult = taskkillPid(host.pid, false); // explicitly WITHOUT /T
        exitInfoBeforeCleanup = await Promise.race([host.exitPromise, sleep(4000).then(() => null)]);
        finish();
      } else if (mode === "utility_kill_only_test") {
        const killRet = host.killOnly();
        exitInfoBeforeCleanup = await Promise.race([host.exitPromise, sleep(4000).then(() => null)]);
        actionResult = { utilityProcessKillReturned: killRet };
        finish();
      } else if (mode === "utility_kill_plus_tree_cleanup") {
        const treeRes = cleanupProcessTreeAndTracked(host.pid, trackedPids, stagePattern);
        const killRet = host.killOnly();
        exitInfoBeforeCleanup = await Promise.race([host.exitPromise, sleep(4000).then(() => null)]);
        actionResult = { utilityProcessKillReturned: killRet, treeCleanup: treeRes };
        finish();
      }
    };

    if (mode === "crash_abort") {
      host.exitPromise.then((ex) => {
        exitInfoBeforeCleanup = ex;
        finish();
      });
    }

    const unsub = host.onMessage(async (msg) => {
      if (msg?.type === "test_hook_fired") {
        hookFiredMsg = msg;
        if (mode === "hang_event_loop") {
          await sleep(250);
          // Main tries cooperative MessagePort cancel while worker event loop is blocked
          const cancelSentAt = Date.now();
          host.send({ type: "cancel", jobId, reason: "watchdog_cancel" });
          const ponged = await host.ping(2500);
          abortWaitTimedOut = !ponged;
          // Per scenario 3: Main watchdog calls utilityProcess.kill() when cooperative cancel hangs
          const killRet = host.killOnly();
          exitInfoBeforeCleanup = await Promise.race([host.exitPromise, sleep(4000).then(() => null)]);
          actionResult = {
            hangDetectedNoPongMs: Date.now() - cancelSentAt,
            utilityProcessKillReturned: killRet,
          };
          finish();
        }
      }

      if (msg?.type === "progress" && msg.stageCode === "capture" && !activeCaptureReached && msg.framesRendered >= 4) {
        activeCaptureReached = true;
        if (mode === "taskkill_worker_only" || mode === "utility_kill_only_test" || mode === "utility_kill_plus_tree_cleanup") {
          triggerAfterCapture();
        }
      }
    });

    host.send({
      type: "start",
      jobId,
      engineVer: "0.9.93",
      spikeRoot,
      stageDir,
      outputPath,
      entryFile: "index.html",
      format: "mp4",
      quality: "standard",
      workers: 1,
      testMode:
        mode === "crash_abort"
          ? "crash_abort"
          : mode === "hang_event_loop"
            ? "hang_event_loop"
            : "normal",
      triggerMinFrames: 4,
    });
  });

  await sleep(800);
  const survivingOrphans = findOrphansRelativeToBaseline(baseline, trackedPids, host.pid, stagePattern);
  const cleanupActions = cleanupProcessTreeAndTracked(host.pid, trackedPids, stagePattern);
  await sleep(500);
  const orphansAfterExplicitTreeCleanup = findOrphansRelativeToBaseline(baseline, trackedPids, host.pid, stagePattern);

  return {
    scenarioId,
    mode,
    workerPid: host.pid,
    workerReadyInfo: spawnInfo.readyMsg,
    mainProcessAlive: true,
    activeCaptureReached,
    hookFiredMsg,
    abortWaitTimedOut,
    actionResult,
    exitInfo: exitInfoBeforeCleanup,
    trackedDescendantsDuringRun: Array.from(trackedPids),
    survivingOrphansImmediatelyAfterEvent: survivingOrphans,
    cleanupActions,
    orphansAfterExplicitTreeCleanup,
    stderrTail: host.stderrChunks.join("").slice(-600),
  };
}

async function runRecoveryJob(stageDir, outputPath) {
  const baseline = new Set(queryMediaAndWorkerProcesses().map((p) => p.ProcessId));
  const trackedPids = new Set();
  const stagePattern = path.basename(stageDir);

  const host = new WorkerHost();
  const spawnInfo = await host.spawn();
  const jobId = `job_recovery_${Date.now()}`;

  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      unsub();
      resolve({ timedOut: true });
    }, 90000);
    const poll = setInterval(() => {
      for (const p of findWorkerDescendants(queryMediaAndWorkerProcesses(), host.pid, stagePattern)) {
        if (p.Name === "chrome-headless-shell.exe" || p.Name === "ffmpeg.exe") {
          trackedPids.add(p.ProcessId);
        }
      }
    }, 400);
    const unsub = host.onMessage((msg) => {
      if (msg?.jobId !== jobId) return;
      if (msg.type === "done" || msg.type === "error") {
        clearTimeout(timer);
        clearInterval(poll);
        unsub();
        resolve(msg);
      }
    });
    host.send({
      type: "start",
      jobId,
      engineVer: "0.9.93",
      spikeRoot,
      stageDir,
      outputPath,
      entryFile: "index.html",
      format: "mp4",
      quality: "standard",
      workers: 1,
      testMode: "normal",
    });
  });

  await sleep(600);
  const orphansAfterRecovery = findOrphansRelativeToBaseline(baseline, trackedPids, host.pid, stagePattern);
  cleanupProcessTreeAndTracked(host.pid, trackedPids, stagePattern);
  host.killOnly();
  await Promise.race([host.exitPromise, sleep(2000)]);

  return {
    workerPid: host.pid,
    workerReadyInfo: spawnInfo.readyMsg,
    result,
    outputExists: fs.existsSync(outputPath),
    outputSize: fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0,
    orphansAfterRecovery,
  };
}

app.whenReady().then(async () => {
  const t3Results = {};
  const t4Results = {};

  try {
    if (runConfig.onlyT3c) {
      const t3Host = new WorkerHost();
      const t3Spawn = await t3Host.spawn();
      const res = await runCancelTest(t3Host, {
        testId: "T3_c_encode_stage_multiworker",
        stageDir: runConfig.stages.t3c_4s,
        outputPath: path.join(runConfig.outT3, "cancel_c_mw.mov"),
        format: "mov",
        quality: "high",
        jobId: "t3_c_mw",
        workers: 2,
        cancelTriggerFn: (m) => m.stageCode === "encode" || m.stageCode === "assemble",
      });
      t3Host.killOnly();
      await Promise.race([t3Host.exitPromise, sleep(2000)]);
      fs.writeFileSync(runConfig.resultJsonPath, JSON.stringify({ t3cDiscrete: res, workerPid: t3Spawn.pid }, null, 2));
      app.exit(0);
      return;
    }

    // T3: Normal cancellation across compile/start_browsers, mid-capture, and encode + post-cancel second job
    const t3Host = new WorkerHost();
    const t3Spawn = await t3Host.spawn();

    t3Results.phaseA_compileOrStart = await runCancelTest(t3Host, {
      testId: "T3_a_compile_or_start_browsers",
      stageDir: runConfig.stages.t3a,
      outputPath: path.join(runConfig.outT3, "cancel_a.mp4"),
      jobId: "t3_a",
      cancelTriggerFn: (m) => m.stageCode === "compile" || m.stageCode === "start_browsers" || m.stageCode === "capture",
    });

    t3Results.phaseB_midCapture = await runCancelTest(t3Host, {
      testId: "T3_b_mid_capture",
      stageDir: runConfig.stages.t3b,
      outputPath: path.join(runConfig.outT3, "cancel_b.mp4"),
      jobId: "t3_b",
      cancelTriggerFn: (m) => m.stageCode === "capture" && m.framesRendered >= 60,
    });

    // For encode cancel: use high quality ProRes MOV 300 frames so encode stage runs long enough to catch reliably
    t3Results.phaseC_encode = await runCancelTest(t3Host, {
      testId: "T3_c_encode_stage",
      stageDir: runConfig.stages.t3c,
      outputPath: path.join(runConfig.outT3, "cancel_c.mov"),
      format: "mov",
      quality: "high",
      jobId: "t3_c",
      cancelTriggerFn: (m) => m.stageCode === "encode" || m.stageCode === "assemble",
    });

    t3Results.workerPid = t3Spawn.pid;
    t3Results.workerReadyInfo = t3Spawn.readyMsg;
    t3Host.killOnly();
    await Promise.race([t3Host.exitPromise, sleep(2000)]);

    // T4 Scenarios
    t4Results.scenario1_normalCancellation = {
      workerHealthyAfterCancel:
        t3Results.phaseA_compileOrStart.workerAliveAfterCancel &&
        t3Results.phaseB_midCapture.workerAliveAfterCancel,
      phaseSummary: {
        a: t3Results.phaseA_compileOrStart.result,
        b: t3Results.phaseB_midCapture.result,
        c: t3Results.phaseC_encode.result,
      },
    };

    t4Results.scenario2a_workerCrashAbort = await runCrashOrHangScenario({
      scenarioId: "2a_crash_abort",
      mode: "crash_abort",
      stageDir: runConfig.stages.t4_2a,
      outputPath: path.join(runConfig.outT4, "s2a.mp4"),
    });

    t4Results.scenario2b_taskkillWorkerOnlyWithoutTree = await runCrashOrHangScenario({
      scenarioId: "2b_taskkill_worker_only",
      mode: "taskkill_worker_only",
      stageDir: runConfig.stages.t4_2b,
      outputPath: path.join(runConfig.outT4, "s2b.mp4"),
    });

    t4Results.scenario3_workerHangAndWatchdogKill = await runCrashOrHangScenario({
      scenarioId: "3_hang_watchdog",
      mode: "hang_event_loop",
      stageDir: runConfig.stages.t4_3,
      outputPath: path.join(runConfig.outT4, "s3.mp4"),
    });

    t4Results.scenario4a_utilityProcessKillOnly = await runCrashOrHangScenario({
      scenarioId: "4a_utility_kill_only",
      mode: "utility_kill_only_test",
      stageDir: runConfig.stages.t4_4a,
      outputPath: path.join(runConfig.outT4, "s4a.mp4"),
    });

    t4Results.scenario4b_utilityProcessKillWithTreeCleanup = await runCrashOrHangScenario({
      scenarioId: "4b_utility_kill_plus_tree",
      mode: "utility_kill_plus_tree_cleanup",
      stageDir: runConfig.stages.t4_4b,
      outputPath: path.join(runConfig.outT4, "s4b.mp4"),
    });

    t4Results.recoveryJob = await runRecoveryJob(
      runConfig.stages.t4_rec,
      path.join(runConfig.outT4, "recovery_out.mp4")
    );

    fs.writeFileSync(
      runConfig.resultJsonPath,
      JSON.stringify({ t3: t3Results, t4: t4Results }, null, 2)
    );
    app.exit(0);
  } catch (err) {
    fs.writeFileSync(
      runConfig.resultJsonPath,
      JSON.stringify({ fatalError: err?.stack || String(err), t3: t3Results, t4: t4Results }, null, 2)
    );
    app.exit(1);
  }
});

app.on("window-all-closed", (e) => {
  e.preventDefault();
});
