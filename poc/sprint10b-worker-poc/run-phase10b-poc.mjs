import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const electronExe = path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
const previewScript = path.join(__dirname, "preview-poc.mjs");
const exportScript = path.join(__dirname, "export-poc.mjs");

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

console.log("=== [1/2] Running Phase 10B Preview PoC (electron@45.4.1) ===");
const previewRes = spawnSync(electronExe, [previewScript], {
  env: cleanEnv,
  encoding: "utf8",
  timeout: 120000,
});
if (previewRes.stdout) console.log(previewRes.stdout.trim());
if (previewRes.stderr) console.error(previewRes.stderr.trim());
if (previewRes.status !== 0) {
  throw new Error(`Preview PoC failed with exit code ${previewRes.status}`);
}

console.log("\n=== [2/2] Running Phase 10B Export PoC (chrome-headless-shell@158.0.8127.36) ===");
const exportRes = spawnSync(process.execPath, [exportScript], {
  env: cleanEnv,
  encoding: "utf8",
  timeout: 120000,
});
if (exportRes.stdout) console.log(exportRes.stdout.trim());
if (exportRes.stderr) console.error(exportRes.stderr.trim());
if (exportRes.status !== 0) {
  throw new Error(`Export PoC failed with exit code ${exportRes.status}`);
}

const previewReport = JSON.parse(
  fs.readFileSync(path.join(__dirname, "preview_worker_poc_report.json"), "utf8")
);
const exportReport = JSON.parse(
  fs.readFileSync(path.join(__dirname, "export_worker_poc_report.json"), "utf8")
);

  const summary = {
    generatedAt: new Date().toISOString(),
    previewSummary: {
      runtime: previewReport.runtime,
      sentinelHits: previewReport.probeSentinelAfterAllCases,
      caseA: {
        classicOk: previewReport.cases.caseA.probeResult.classicWorker.ok,
        moduleOk: previewReport.cases.caseA.probeResult.moduleWorker.ok,
        blobBlocked: !previewReport.cases.caseA.probeResult.blobWorker.ok,
        sharedWorkerOk: previewReport.cases.caseA.probeResult.sharedWorker.ok,
        serviceWorker: previewReport.cases.caseA.probeResult.serviceWorker,
        classicWorkerDetails: previewReport.cases.caseA.probeResult.classicWorker.reply,
        moduleWorkerDetails: previewReport.cases.caseA.probeResult.moduleWorker.reply,
      },
      caseB: {
        classicWorkerDetails: previewReport.cases.caseB.probeResult.classicWorker.reply,
        moduleWorkerDetails: previewReport.cases.caseB.probeResult.moduleWorker.reply,
      },
    },
    exportSummary: {
      shellExe: exportReport.shellExe,
      mode1_metaOnly_plainServer: {
        sentinelHits: exportReport.results.mode1.sentinelSnapshot,
        frameCaptureOk: exportReport.results.mode1.frameCaptureOk,
        classicOk: exportReport.results.mode1.probe.classicWorker.ok,
        moduleOk: exportReport.results.mode1.probe.moduleWorker.ok,
        blobBlocked: !exportReport.results.mode1.probe.blobWorker.ok,
        sharedWorkerOk: exportReport.results.mode1.probe.sharedWorker.ok,
        serviceWorker: exportReport.results.mode1.probe.serviceWorker,
        classicWorkerDetails: exportReport.results.mode1.probe.classicWorker.reply,
      },
      mode2_metaOnly_fileServerSwBlock: {
        sentinelHits: exportReport.results.mode2.sentinelSnapshot,
        serviceWorker: exportReport.results.mode2.probe.serviceWorker,
        swHeaderLogs: exportReport.results.mode2.swHeaderLogs,
      },
      mode3_withWorkerHttpCspHeader: {
        sentinelHits: exportReport.results.mode3.sentinelSnapshot,
        classicOk: exportReport.results.mode3.probe.classicWorker.ok,
        moduleOk: exportReport.results.mode3.probe.moduleWorker.ok,
        classicWorkerDetails: exportReport.results.mode3.probe.classicWorker.reply,
      },
    },
  };

  fs.writeFileSync(
    path.join(__dirname, "phase10b_worker_poc_summary.json"),
    JSON.stringify(summary, null, 2),
    "utf8"
  );
  for (const ent of fs.readdirSync(__dirname, { withFileTypes: true })) {
    if (ent.isDirectory() && ent.name.startsWith(".run-")) {
      fs.rmSync(path.join(__dirname, ent.name), { recursive: true, force: true });
    }
  }
  console.log("\n=== Combined Summary Written: poc/sprint10b-worker-poc/phase10b_worker_poc_summary.json ===");
