import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const electronExe = path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
const childScript = path.join(__dirname, "coldstart-capture-child.mjs");

if (!fs.existsSync(electronExe)) {
  console.error(`Missing Electron binary at ${electronExe}`);
  process.exit(1);
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

function listResidualElectronAndHeadless() {
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "Get-Process | Where-Object { $_.ProcessName -match 'chrome-headless-shell|electron' } | Select-Object ProcessName,Id | ConvertTo-Json -Compress",
      ],
      { encoding: "utf8", timeout: 10_000 }
    ).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function ffprobeSummary(mp4Path) {
  if (!fs.existsSync(mp4Path)) return null;
  try {
    const out = execFileSync(
      "ffprobe",
      ["-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", mp4Path],
      { encoding: "utf8", timeout: 15_000 }
    );
    const j = JSON.parse(out);
    const v = (j.streams ?? []).find((s) => s.codec_type === "video") ?? {};
    return {
      codec: v.codec_name ?? null,
      width: v.width ?? null,
      height: v.height ?? null,
      nbReadFrames: Number(v.nb_read_frames ?? v.nb_frames ?? 0),
      durationSec: Number(j.format?.duration ?? v.duration ?? 0),
      sizeBytes: Number(j.format?.size ?? fs.statSync(mp4Path).size),
    };
  } catch (e) {
    return { probeError: String(e?.message || e) };
  }
}

// Max 6 A3 trials (default proxy) + 2 Baseline trials as control, strictly serial
const trials = [
  { id: "a3-cs-1", cond: "a3" },
  { id: "a3-cs-2", cond: "a3" },
  { id: "a3-cs-3", cond: "a3" },
  { id: "a3-cs-4", cond: "a3" },
  { id: "a3-cs-5", cond: "a3" },
  { id: "a3-cs-6", cond: "a3" },
  { id: "base-cs-1", cond: "baseline" },
  { id: "base-cs-2", cond: "baseline" },
];

const results = [];

for (const t of trials) {
  const preExistingProcs = listResidualElectronAndHeadless();
  if (preExistingProcs.length > 0) {
    console.error(`ABORTING BEFORE ${t.id}: lingering processes detected: ${JSON.stringify(preExistingProcs)}`);
    process.exit(2);
  }

  const trialDir = path.join(__dirname, `.run-cs-${t.id}-${Date.now()}`);
  const outMp4 = path.join(trialDir, "out", `${t.id}.mp4`);
  fs.mkdirSync(path.dirname(outMp4), { recursive: true });

  console.log(`\n========== COLD-START CAPTURE TRIAL: ${t.id} (cond=${t.cond}) ==========`);
  const args = [childScript, `--cond=${t.cond}`, `--trial=${t.id}`, `--dir=${trialDir}`, `--out=${outMp4}`];

  const t0 = Date.now();
  const proc = await new Promise((resolve) => {
    const child = spawn(electronExe, args, { cwd: repoRoot, env: cleanEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      resolve({ code: -1, out: out + "\n[TIMEOUT 120s]", err });
    }, 120_000);
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
  const procWallMs = Date.now() - t0;

  let parsed = null;
  const m = /CS_JSON_BEGIN\s*([\s\S]*?)\s*CS_JSON_END/.exec(proc.out);
  if (m) {
    try { parsed = JSON.parse(m[1]); } catch {}
  }

  const probe = ffprobeSummary(outMp4);
  const residualAfter = listResidualElectronAndHeadless();
  const dmpFiles = (parsed?.crashReporter?.crashDumpFiles ?? []).filter((f) => f.relPath.endsWith(".dmp"));
  const netBefore = parsed?.networkService?.beforeRender ?? [];
  const netChangedFromExisting =
    netBefore.length > 0 && (parsed?.networkService?.pidChanged ?? false);
  const isFailure =
    proc.code !== 0 ||
    parsed?.execution?.result?.status !== "complete" ||
    Boolean(parsed?.caughtException) ||
    netChangedFromExisting ||
    dmpFiles.length > 0;

  let preservedCaptureDir = null;
  if (isFailure) {
    preservedCaptureDir = path.join(__dirname, `.failed-capture-${t.id}-${Date.now()}`);
    fs.mkdirSync(preservedCaptureDir, { recursive: true });
    fs.writeFileSync(path.join(preservedCaptureDir, "stdout.log"), proc.out);
    fs.writeFileSync(path.join(preservedCaptureDir, "stderr.log"), proc.err);
    fs.writeFileSync(path.join(preservedCaptureDir, "residual-after.json"), JSON.stringify(residualAfter, null, 2));
    // Copy dumps & timeline-record before removing temp dir
    for (const rel of ["timeline-record.json", "uncaught-error.txt"]) {
      const p = path.join(trialDir, rel);
      if (fs.existsSync(p)) fs.copyFileSync(p, path.join(preservedCaptureDir, rel));
    }
    const cd = path.join(trialDir, "crashDumps");
    if (fs.existsSync(cd)) {
      fs.cpSync(cd, path.join(preservedCaptureDir, "crashDumps"), { recursive: true });
    }
    for (const f of fs.readdirSync(trialDir)) {
      if (f.endsWith(".dmp")) {
        fs.copyFileSync(path.join(trialDir, f), path.join(preservedCaptureDir, f));
      }
    }
  }

  // Terminate any orphan processes left ONLY AFTER preserving logs/dumps
  if (residualAfter.length > 0) {
    for (const rp of residualAfter) {
      try {
        execFileSync("taskkill", ["/PID", String(rp.Id), "/T", "/F"], { stdio: "ignore" });
      } catch {}
    }
  }

  try {
    fs.rmSync(trialDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  } catch {}

  const ex = parsed?.execution ?? {};
  const r = ex.result ?? {};
  const summary = {
    trialId: t.id,
    cond: t.cond,
    procExitCode: proc.code,
    procWallMs,
    isFailure,
    preservedCaptureDir,
    electronPid: parsed?.electronPid ?? null,
    workerPid: ex.workerPid ?? parsed?.caughtException?.workerHostPid ?? null,
    networkServiceBefore: parsed?.networkService?.beforeRender ?? [],
    networkServiceAfter: parsed?.networkService?.afterRender ?? [],
    networkServicePidChanged: parsed?.networkService?.pidChanged ?? null,
    childProcessGoneEvents: parsed?.childProcessGoneEvents ?? [],
    crashDumpFiles: parsed?.crashReporter?.crashDumpFiles ?? [],
    watchdogLiveDump: parsed?.watchdogLiveDump ?? null,
    status: r.status ?? (parsed?.caughtException ? "exception" : "missing"),
    frames: `${r.framesRendered ?? "null"}/${r.totalFrames ?? "null"}`,
    wallMs: r.wallMs ?? null,
    mp4Bytes: parsed?.mp4Bytes ?? 0,
    ffprobe: probe,
    heartbeatSummary: {
      pingsSentTotal: parsed?.heartbeat?.pingsSentTotal ?? null,
      pingsObservedCount: parsed?.heartbeat?.pingsObserved?.length ?? 0,
      pongsReceivedCount: parsed?.heartbeat?.pongsReceived?.length ?? 0,
    },
    stageHistory: (ex.stageHistory ?? []).map((s) => `${s.stage}@${s.elapsedMs}ms`),
    trackedChildrenCount: (parsed?.trackedChildrenDetailed ?? []).length,
    survivingOrphans: ex.survivingOrphans ?? null,
    residualAfterCount: residualAfter.length,
    errorName: r.errorName ?? parsed?.caughtException?.name ?? null,
    errorMessage: r.errorMessage ?? parsed?.caughtException?.message ?? null,
    watchdogReason: ex.watchdogReason ?? null,
    stderrHead: proc.err.trim().slice(0, 1200) || null,
    timeline: parsed?.timeline ?? [],
  };
  results.push(summary);
  console.log(JSON.stringify(summary, null, 2));
}

console.log("\n========== COLD-START CAPTURE AGGREGATE ==========");
for (const c of ["a3", "baseline"]) {
  const sub = results.filter((x) => x.cond === c);
  const passCount = sub.filter((x) => !x.isFailure && x.status === "complete").length;
  console.log(
    JSON.stringify({
      cond: c,
      passed: passCount,
      total: sub.length,
      trials: sub.map((x) => ({
        trialId: x.trialId,
        status: x.status,
        wallMs: x.wallMs ?? x.procWallMs,
        frames: x.frames,
        mp4Bytes: x.mp4Bytes,
        netSvcPidChanged: x.networkServicePidChanged,
        crashDumpCount: x.crashDumpFiles.length,
        hasWatchdogDump: Boolean(x.watchdogLiveDump?.ok),
        preservedCaptureDir: x.preservedCaptureDir,
        error: x.errorMessage,
      })),
    })
  );
}
