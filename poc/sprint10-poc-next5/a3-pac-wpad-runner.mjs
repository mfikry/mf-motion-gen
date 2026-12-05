import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const electronExe = path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
const childScript = path.join(__dirname, "a3-pac-wpad-child.mjs");

if (!fs.existsSync(electronExe)) {
  console.error(`Missing Electron binary at ${electronExe}`);
  process.exit(1);
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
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

async function runElectronTrial({ id, mode, cond }) {
  const trialDir = path.join(__dirname, `.run-pac-${id}-${Date.now()}`);
  const outMp4 = mode === "proxy-audit" ? null : path.join(trialDir, "out", `${id}.mp4`);
  if (outMp4) fs.mkdirSync(path.dirname(outMp4), { recursive: true });
  else fs.mkdirSync(trialDir, { recursive: true });

  const args = [childScript, `--mode=${mode}`, `--cond=${cond}`, `--trial=${id}`, `--dir=${trialDir}`];
  if (outMp4) args.push(`--out=${outMp4}`);
  if (cond === "a3-noproxy") args.push("--no-proxy-server");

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
  const m = /PAC_JSON_BEGIN\s*([\s\S]*?)\s*PAC_JSON_END/.exec(proc.out);
  if (m) {
    try { parsed = JSON.parse(m[1]); } catch {}
  }

  const probe = outMp4 ? ffprobeSummary(outMp4) : null;

  const checkPids = [];
  if (parsed?.electronPid) checkPids.push({ role: "electron", pid: parsed.electronPid });
  if (parsed?.execution?.workerPid) checkPids.push({ role: "worker", pid: parsed.execution.workerPid });
  for (const cp of parsed?.execution?.trackedChildPids ?? []) {
    checkPids.push({ role: "tracked_child", pid: cp });
  }
  for (const ns of parsed?.networkService?.after ?? []) {
    checkPids.push({ role: "network_service", pid: ns.pid });
  }
  const postExitAlive = checkPids.filter((x) => isPidAlive(x.pid));

  try {
    fs.rmSync(trialDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  } catch {}

  return {
    id,
    mode,
    cond,
    procExitCode: proc.code,
    procWallMs,
    electronStderr: proc.err.trim().slice(-3000) || null,
    postExitAlive,
    ffprobe: probe,
    parsed,
  };
}

const renderSchedule = [
  { id: "A1-baseline", mode: "render", cond: "baseline" },
  { id: "B1-a3", mode: "render", cond: "a3" },
  { id: "C1-a3-noproxy", mode: "render", cond: "a3-noproxy" },
  { id: "A2-baseline", mode: "render", cond: "baseline" },
  { id: "B2-a3", mode: "render", cond: "a3" },
  { id: "C2-a3-noproxy", mode: "render", cond: "a3-noproxy" },
  { id: "A3-baseline", mode: "render", cond: "baseline" },
  { id: "B3-a3", mode: "render", cond: "a3" },
  { id: "C3-a3-noproxy", mode: "render", cond: "a3-noproxy" },
];

const renderResults = [];
for (const item of renderSchedule) {
  console.log(`\n========== SERIAL RENDER TRIAL: ${item.id} (cond=${item.cond}) ==========`);
  const res = await runElectronTrial(item);
  renderResults.push(res);
  const ex = res.parsed?.execution ?? {};
  const r = ex.result ?? {};
  const nl = res.parsed?.netLogAnalysis ?? {};
  console.log(
    JSON.stringify(
      {
        id: res.id,
        cond: res.cond,
        switches: res.parsed?.switches ?? null,
        proxyAuditInRender: res.parsed?.proxyAuditInRender ?? null,
        procExitCode: res.procExitCode,
        procWallMs: res.procWallMs,
        electronPid: res.parsed?.electronPid ?? null,
        workerPid: ex.workerPid ?? null,
        netSvcBefore: res.parsed?.networkService?.before ?? [],
        netSvcAfter: res.parsed?.networkService?.after ?? [],
        netSvcPidChanged: res.parsed?.networkService?.pidChanged ?? null,
        childProcessGoneEvents: res.parsed?.childProcessGoneEvents ?? [],
        workerReadyTs: res.parsed?.workerLifecycle?.workerReadyTimestampIso ?? null,
        pingsSent: res.parsed?.workerLifecycle?.pingsSentCount ?? null,
        pongsRecv: res.parsed?.workerLifecycle?.heartbeatPongCount ?? null,
        status: r.status ?? (res.parsed?.caughtException ? "exception" : "missing"),
        frames: `${r.framesRendered ?? "null"}/${r.totalFrames ?? "null"}`,
        wallMs: r.wallMs ?? null,
        mp4Bytes: res.parsed?.mp4Bytes ?? 0,
        ffprobe: res.ffprobe,
        trackedChildrenCount: (res.parsed?.workerLifecycle?.trackedChildrenDetailed ?? []).length,
        trackedChildrenAliveAfter: (res.parsed?.workerLifecycle?.trackedChildrenDetailed ?? []).map((c) => ({
          pid: c.childPid,
          aliveAfterRender: c.aliveAfterRender,
        })),
        survivingOrphans: ex.survivingOrphans ?? null,
        postExitAlive: res.postExitAlive,
        stageHistory: (ex.stageHistory ?? []).map((s) => `${s.stage}@${s.elapsedMs}ms`),
        netLogCounts: nl.counts ?? null,
        pacAndProxyTypeCounts: nl.pacAndProxyTypeCounts ?? null,
        wpadEventCount: (nl.wpadEvents ?? []).length,
        hostResolverRequestsSample: (nl.hostResolverRequests ?? []).slice(0, 6),
        errorName: r.errorName ?? res.parsed?.caughtException?.name ?? null,
        errorMessage: r.errorMessage ?? res.parsed?.caughtException?.message ?? null,
        watchdogReason: ex.watchdogReason ?? null,
        electronStderr: res.electronStderr,
        workerStderrTail: ex.stderrTail ? ex.stderrTail.slice(-500) : null,
      },
      null,
      2
    )
  );
}

console.log("\n========== PAC/WPAD RENDER AGGREGATE ==========");
for (const c of ["baseline", "a3", "a3-noproxy"]) {
  const subset = renderResults.filter((x) => x.cond === c);
  const passed = subset.filter((x) => x.parsed?.execution?.result?.status === "complete").length;
  console.log(
    JSON.stringify({
      cond: c,
      passed,
      total: subset.length,
      trials: subset.map((x) => ({
        id: x.id,
        status: x.parsed?.execution?.result?.status ?? "exception",
        frames: x.parsed?.execution?.result?.framesRendered ?? null,
        wallMs: x.parsed?.execution?.result?.wallMs ?? x.procWallMs,
        netSvcPidChanged: x.parsed?.networkService?.pidChanged ?? null,
        childGoneCount: (x.parsed?.childProcessGoneEvents ?? []).length,
        pacDecider: x.parsed?.netLogAnalysis?.counts?.PAC_FILE_DECIDER_TOTAL ?? null,
        sysTask: x.parsed?.netLogAnalysis?.counts?.HOST_RESOLVER_SYSTEM_TASK ?? null,
        dnsConfigChanged: x.parsed?.netLogAnalysis?.counts?.DNS_CONFIG_CHANGED ?? null,
        wpadCount: (x.parsed?.netLogAnalysis?.wpadEvents ?? []).length,
        err:
          x.parsed?.execution?.result?.errorMessage ??
          x.parsed?.caughtException?.message ??
          null,
      })),
    })
  );
}

console.log("\n========== SECTION 3 & 5: PROXY / PAC / WPAD AUDIT (WebContentsView mf-asset:// + resolveProxy) ==========");
for (const cond of ["baseline", "a3", "a3-noproxy"]) {
  const res = await runElectronTrial({ id: `proxy-${cond}`, mode: "proxy-audit", cond });
  console.log(`\n--- PROXY AUDIT: ${cond} ---`);
  console.log(JSON.stringify(res.parsed, null, 2));
}
