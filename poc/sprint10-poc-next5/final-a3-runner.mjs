import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const electronExe = path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
const childScript = path.join(__dirname, "final-a3-child.mjs");

if (!fs.existsSync(electronExe)) {
  console.error(`Missing Electron binary at ${electronExe}`);
  process.exit(1);
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const onlyArg = (process.argv.find((a) => a.startsWith("--only=")) ?? "").slice("--only=".length);
const onlySet = onlyArg ? new Set(onlyArg.split(",")) : null;

const cases = [
  { name: "run1_A3_workflows", mode: "run1-workflows", rule: "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", timeoutMs: 90_000 },
  { name: "run2_A3_base", mode: "run2-a3-base", rule: "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", timeoutMs: 30_000 },
  { name: "run2_A3_excl_localhost", mode: "run2-excl-lh", rule: "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost", timeoutMs: 30_000 },
  { name: "run2_A3_map_localhost", mode: "run2-map-lh", rule: "MAP localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", timeoutMs: 30_000 },
  { name: "run2_A3_excl_v6", mode: "run2-excl-v6", rule: "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE ::1", timeoutMs: 30_000 },
  { name: "run3_production_combo", mode: "run3-combo", rule: "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", timeoutMs: 30_000 },
  { name: "run4_C2_DoH_default", mode: "run4-doh-default", rule: "", timeoutMs: 30_000 },
  { name: "run4_C2_DoH_auto_local", mode: "run4-doh-autolocal", rule: "", timeoutMs: 30_000 },
  { name: "run4_C2_DoH_secure_empty_bfalse", mode: "run4-doh-sec-bfalse", rule: "", timeoutMs: 30_000 },
  { name: "run4_C2_DoH_secure_empty_btrue", mode: "run4-doh-sec-btrue", rule: "", timeoutMs: 30_000 },
  { name: "run4_C2_DoH_auto_empty_bfalse", mode: "run4-doh-auto-bfalse", rule: "", timeoutMs: 30_000 },
].filter((c) => !onlySet || onlySet.has(c.mode) || onlySet.has(c.name));

for (const c of cases) {
  console.log(`\n========== FINAL A3 POC: ${c.name} ==========`);
  const args = [childScript, `--case=${c.mode}`];
  if (c.rule) args.push(`--rule=${c.rule}`);

  const res = await new Promise((resolve) => {
    const child = spawn(electronExe, args, { cwd: repoRoot, env: cleanEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      resolve({ code: -1, out: out + `\n[TIMEOUT ${c.timeoutMs}ms]`, err });
    }, c.timeoutMs);
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });

  if (res.err.trim()) {
    console.log(`=== STDERR (${c.name}) ===\n${res.err.trim()}`);
  }
  console.log(res.out.trim());
  console.log(`=== EXIT (${c.name}): ${res.code} ===`);

  // Clean any run folder matching .run-final-${c.mode}*
  for (const ent of fs.readdirSync(__dirname)) {
    if (ent.startsWith(`.run-final-${c.mode}`)) {
      try { fs.rmSync(path.join(__dirname, ent), { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }); } catch {}
    }
  }
}
