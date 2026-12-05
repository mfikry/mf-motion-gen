import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const electronExe = path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
const childScript = path.join(__dirname, "investigate-child.mjs");

if (!fs.existsSync(electronExe)) {
  console.error(`Missing Electron binary at ${electronExe}`);
  process.exit(1);
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

// Check Windows unprivileged DNS cache baseline once
function readWinDnsCacheCount() {
  try {
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-Command", "@(Get-DnsClientCache -ErrorAction SilentlyContinue).Count"],
      { encoding: "utf8", timeout: 10_000 }
    );
    return Number(out.trim()) || 0;
  } catch {
    return -1;
  }
}

const onlyArg = (process.argv.find((a) => a.startsWith("--only=")) ?? "").slice("--only=".length);
const onlySet = onlyArg ? new Set(onlyArg.split(",")) : null;

const cases = [
  { name: "expA_syntax_caret", mode: "expA-caret", rule: "MAP * ^NOTFOUND" },
  { name: "expA_tilde_all", mode: "expA-tilde-all", rule: "MAP * ~NOTFOUND" },
  { name: "expA_tilde_excl_127", mode: "expA-tilde-excl127", rule: "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1" },
  { name: "expB1_preload_isolated", mode: "expB1-isolated", rule: "" },
  { name: "expB2_mainworld_sanitizer_and_bypasses", mode: "expB2-dom", rule: "" },
  { name: "expC_csp_xdns_prefetchsrc_and_confighost", mode: "expC-ctrl", rule: "" },
  { name: "expD_preconnect_https_origin", mode: "expD-preconnect", rule: "" },
].filter((c) => !onlySet || onlySet.has(c.mode) || onlySet.has(c.name));

console.log("PRE_RUN_WIN_DNS_CACHE_COUNT=" + readWinDnsCacheCount());

for (const c of cases) {
  console.log(`\n========== INVESTIGATE CASE: ${c.name} ==========`);
  const args = [childScript, `--case=${c.mode}`];
  if (c.rule) args.push(`--rule=${c.rule}`);

  const res = await new Promise((resolve) => {
    const child = spawn(electronExe, args, { cwd: repoRoot, env: cleanEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve({ code: -1, out: out + "\n[TIMEOUT 30s]", err });
    }, 30_000);
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });

  if (res.err.trim()) {
    console.log(`=== STDERR (${c.name}) ===\n${res.err.trim()}`);
  }
  console.log(res.out.trim());
  console.log(`=== EXIT (${c.name}): ${res.code} ===`);

  fs.rmSync(path.join(__dirname, `.run-inv-${c.mode}`), { recursive: true, force: true });
}

console.log("POST_RUN_WIN_DNS_CACHE_COUNT=" + readWinDnsCacheCount());
