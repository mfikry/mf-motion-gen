import fs from "node:fs";

// PoC-only instrumented trace wrapper around dist/worker/renderWorker.js
const t0 = Date.now();
const traceFile = process.env.MF_WORKER_TRACE_FILE || null;
const log = (msg) => {
  const line = `[TRACE-WORKER pid=${process.pid} type=${process.type} +${Date.now() - t0}ms] ${msg}\n`;
  process.stderr.write(line);
  if (traceFile) {
    try { fs.appendFileSync(traceFile, line); } catch {}
  }
};
log(`booted argv=${JSON.stringify(process.argv)} execArgv=${JSON.stringify(process.execArgv)}`);

if (process.parentPort) {
  process.parentPort.on("message", (ev) => {
    log(`parentPort.message ports=${ev.ports?.length ?? 0} data=${JSON.stringify(ev.data)}`);
    if (ev.ports?.[0]) {
      const p = ev.ports[0];
      p.on("message", (mEv) => {
        const d = mEv?.data;
        if (d?.type === "ping") {
          log(`port1->worker PING seq=${d.seq}`);
        } else {
          log(`port1->worker msg=${d?.type} jobId=${d?.request?.jobId ?? ""}`);
        }
      });
    }
  });
}

await import("../../dist/worker/renderWorker.js");
log(`dist/worker/renderWorker.js imported`);
