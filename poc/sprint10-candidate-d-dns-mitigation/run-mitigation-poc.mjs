import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const electronExe = path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
const childScript = path.join(__dirname, "dns-mitigation-child.mjs");

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const candidates = [
  "baseline",
  "M1_socks5_proxy",
  "M1b_http_proxy_no_bypass",
  "M2_xdns_prefetch_off_csp",
  "M3_disable_blink_features",
  "M4_chrome_prefs",
  "M6_disable_features",
];

const skipExportFlag = process.argv.includes("--skip-export");
const summaryRows = [];

for (const cand of candidates) {
  console.log(`\n========== DNS PREFETCH MITIGATION POC: ${cand} ==========`);
  const args = [childScript, `--cand=${cand}`];
  if (skipExportFlag) args.push("--skip-export");
  const res = spawnSync(electronExe, args, {
    cwd: repoRoot,
    env: cleanEnv,
    encoding: "utf8",
    timeout: 90_000,
  });

  let parsed = null;
  const m = /DNS_MIT_JSON_BEGIN\s*([\s\S]*?)\s*DNS_MIT_JSON_END/.exec(res.stdout || "");
  if (m) {
    try { parsed = JSON.parse(m[1]); } catch {}
  }

  if (!parsed) {
    console.log("FAILED TO PARSE", { code: res.status, stderr: res.stderr });
    summaryRows.push({ cand, error: true, code: res.status });
    continue;
  }

  const nl = parsed.netLog.perNeedle;
  const h = parsed.hostnames;
  const row = {
    candidate: cand,
    previewProxyResolved: parsed.proxy.previewProxyResolved,
    defaultProxyPreserved: parsed.proxy.defaultProxyBefore === parsed.proxy.defaultProxyAfter,
    blackholeTcpHits: parsed.blackholeTcpHits.length,
    staticPrefetch: nl[h.hStatic],
    dynamicPrefetch: nl[h.hDynamic],
    srcdocPrefetch: nl[h.hDynamicIframe],
    studioControl: nl[h.hStudioControl],
    offlineBg: parsed.previewOfflineState.bg,
    offlineSvg: parsed.previewOfflineState.svgOk,
    offlineDynJson: parsed.previewOfflineState.localJson?.tag ?? null,
    exportStatus: parsed.exportSmoke.status,
    exportBytes: parsed.exportSmoke.mp4Bytes,
    netLogGlobal: parsed.netLog.globalCounts,
  };
  summaryRows.push(row);
  console.log(JSON.stringify(row, null, 2));
}

console.log("\n========== MATRIX SUMMARY ==========");
console.log(JSON.stringify(summaryRows, null, 2));
