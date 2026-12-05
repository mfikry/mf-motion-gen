import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const electronExe = path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
const childScript = path.join(__dirname, "render-repeatability-child.mjs");

if (!fs.existsSync(electronExe)) {
  console.error(`Missing Electron binary at ${electronExe}`);
  process.exit(1);
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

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

const diagTrace = process.argv.includes("--diag-trace");

const trials = diagTrace
  ? [
      { id: "trace-a3-noload", a3: true, trace: true, loadwin: false },
      { id: "trace-a3-loadwin", a3: true, trace: true, loadwin: true },
      { id: "trace-baseline-noload", a3: false, trace: true, loadwin: false },
    ]
  : [
      { id: "a3-trial-1", a3: true },
      { id: "a3-trial-2", a3: true },
      { id: "a3-trial-3", a3: true },
      { id: "baseline-trial-1", a3: false },
      { id: "baseline-trial-2", a3: false },
      { id: "baseline-trial-3", a3: false },
    ];

const results = [];

for (const t of trials) {
  const trialDir = path.join(__dirname, `.run-rep-${t.id}-${Date.now()}`);
  const outMp4 = path.join(trialDir, "out", `${t.id}.mp4`);
  fs.mkdirSync(path.dirname(outMp4), { recursive: true });

  console.log(`\n========== SERIAL TRIAL: ${t.id} (a3=${t.a3}, trace=${!!t.trace}, loadwin=${!!t.loadwin}) ==========`);
  const args = [childScript, `--trial=${t.id}`, `--dir=${trialDir}`, `--out=${outMp4}`];
  if (t.a3) args.push(`--rule=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`);
  if (t.trace) args.push("--trace");
  if (t.loadwin) args.push("--loadwin");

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
  const m = /REPEAT_JSON_BEGIN\s*([\s\S]*?)\s*REPEAT_JSON_END/.exec(proc.out);
  if (m) {
    try { parsed = JSON.parse(m[1]); } catch {}
  }

  const probe = ffprobeSummary(outMp4);
  const summary = {
    trialId: t.id,
    a3Enabled: t.a3,
    procExitCode: proc.code,
    procWallMs,
    stderrTail: proc.err.trim().slice(-800) || null,
    parsed,
    ffprobe: probe,
  };
  results.push(summary);
  console.log(JSON.stringify(summary, null, 2));

  try {
    fs.rmSync(trialDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  } catch {}
}

console.log("\n========== REPEATABILITY AGGREGATE SUMMARY ==========");
for (const r of results) {
  const res = r.parsed?.execution?.result ?? {};
  console.log(
    JSON.stringify({
      trialId: r.trialId,
      a3: r.a3Enabled,
      procExit: r.procExitCode,
      status: res.status ?? "missing",
      frames: `${res.framesRendered ?? "null"}/${res.totalFrames ?? "null"}`,
      wallMs: res.wallMs ?? r.procWallMs,
      mp4Bytes: r.parsed?.mp4Bytes ?? 0,
      ffprobeFrames: r.ffprobe?.nbReadFrames ?? null,
      workerPid: r.parsed?.execution?.workerPid ?? null,
      trackedChildPids: r.parsed?.execution?.trackedChildPids ?? [],
      survivingOrphans: r.parsed?.execution?.survivingOrphans ?? null,
      lastStage: r.parsed?.execution?.stageHistory?.slice(-1)?.[0]?.stage ?? null,
      error: res.errorMessage ?? null,
    })
  );
}
