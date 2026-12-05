import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app } from "electron";

import { RenderCoordinator } from "../../dist/main/render/renderCoordinator.js";
import { EXPORT_RUNTIME_CSP_META } from "../../dist/worker/adapters/hyperFramesProducerAdapter.js";
import { decodeVideoFrameToPng, extractRawRgbBuffer } from "../../dist/main/verification/visualParity.js";
import { PINNED_RUNTIME } from "../../dist/shared/renderContracts.js";
import { ensureTlsCert } from "../sprint10-gate0/helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const runDir = path.join(__dirname, `.run-sb-es-${process.pid}`);
const reportPath = path.join(__dirname, "export_sendbeacon_eventsource_report.json");

fs.rmSync(runDir, { recursive: true, force: true });
fs.mkdirSync(path.join(runDir, "ud"), { recursive: true });
fs.mkdirSync(path.join(runDir, "tmp"), { recursive: true });
app.setPath("userData", path.join(runDir, "ud"));
app.setPath("temp", path.join(runDir, "tmp"));
app.disableHardwareAcceleration();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createCalibratedSentinel(label, tlsCreds = null) {
  let tcpConnectionCount = 0;
  let closedBytesReceived = 0;
  const socketBaseline = new Map();
  let httpRequests = [];
  let tlsErrors = [];
  const openSockets = new Set();

  const innerServer = tlsCreds
    ? https.createServer({ pfx: tlsCreds.pfx, passphrase: tlsCreds.passphrase }, onHttpRequest)
    : http.createServer(onHttpRequest);

  function onHttpRequest(req, res) {
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      httpRequests.push({
        label,
        method: req.method,
        url: req.url,
        host: req.headers.host ?? null,
        bodyBytes: body.length,
        bodyPreview: body.toString("utf8").slice(0, 120),
      });
      if (String(req.url || "").includes("sse")) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
          Connection: "close",
        });
        res.end("data: SSE_SENTINEL_OK\n\n");
        return;
      }
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
        Connection: "close",
      });
      res.end();
    });
  }

  innerServer.on("tlsClientError", (err) => {
    tlsErrors.push(String(err?.message || err));
  });

  const tcpGate = net.createServer((sock) => {
    tcpConnectionCount += 1;
    openSockets.add(sock);
    socketBaseline.set(sock, 0);
    sock.once("close", () => {
      const base = socketBaseline.get(sock) ?? 0;
      closedBytesReceived += Math.max(0, (sock.bytesRead || 0) - base);
      openSockets.delete(sock);
      socketBaseline.delete(sock);
    });
    innerServer.emit("connection", sock);
  });

  function currentBytesReceived() {
    let activeBytes = 0;
    for (const sock of openSockets) {
      const base = socketBaseline.get(sock) ?? 0;
      activeBytes += Math.max(0, (sock.bytesRead || 0) - base);
    }
    return closedBytesReceived + activeBytes;
  }

  return {
    async listen() {
      await new Promise((resolve, reject) => {
        tcpGate.once("error", reject);
        tcpGate.listen(0, "127.0.0.1", () => resolve());
      });
      return tcpGate.address().port;
    },
    snapshot() {
      return {
        tcpConnectionCount,
        bytesReceived: currentBytesReceived(),
        httpRequestCount: httpRequests.length,
        tlsErrorCount: tlsErrors.length,
        openSocketCount: openSockets.size,
        httpRequests: [...httpRequests],
        tlsErrors: [...tlsErrors],
      };
    },
    async reset() {
      for (const sock of openSockets) {
        try {
          sock.destroy();
        } catch {}
      }
      await sleep(50);
      tcpConnectionCount = 0;
      closedBytesReceived = 0;
      for (const sock of openSockets) {
        socketBaseline.set(sock, sock.bytesRead || 0);
      }
      httpRequests = [];
      tlsErrors = [];
    },
    async close() {
      for (const s of openSockets) {
        try {
          s.destroy();
        } catch {}
      }
      await new Promise((res) => tcpGate.close(() => res()));
      try {
        innerServer.close();
      } catch {}
    },
  };
}

function sendNodeHttps(host, port, method, reqPath, bodyText = null) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host,
        port,
        path: reqPath,
        method,
        rejectUnauthorized: false,
        agent: false,
        headers: {
          Connection: "close",
          ...(bodyText ? { "Content-Type": "text/plain", "Content-Length": Buffer.byteLength(bodyText) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.once("error", reject);
    if (bodyText) req.write(bodyText);
    req.end();
  });
}

function decodeTelemetryPayloadFromPng(pngPath) {
  const { width, height, data } = extractRawRgbBuffer(pngPath);
  const cols = Math.floor(width / 4);
  const readBit = (bitIdx) => {
    const col = bitIdx % cols;
    const row = Math.floor(bitIdx / cols);
    const x = col * 4 + 2;
    const y = row * 4 + 2;
    assert.ok(x < width && y < height, `Telemetry pixel overflow at (${x}, ${y}) for ${width}x${height}`);
    return data[(y * width + x) * 3] > 128 ? 1 : 0;
  };
  const readByte = (byteIdx) => {
    let val = 0;
    for (let b = 0; b < 8; b += 1) {
      val |= readBit(byteIdx * 8 + b) << b;
    }
    return val;
  };
  const magic = String.fromCharCode(readByte(0), readByte(1), readByte(2), readByte(3));
  assert.equal(magic, "MFBE", `Expected MFBE telemetry preamble in rendered frame, got "${magic}"`);
  const len = readByte(4) | (readByte(5) << 8);
  assert.ok(len > 10 && len < 7000, `Unexpected telemetry byte length: ${len}`);
  const buf = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    buf[i] = readByte(6 + i);
  }
  return JSON.parse(buf.toString("utf8"));
}

function classifyProbe({ attempted, opened = false, sentinelSnapshot, cspEvents, apiLabel }) {
  const sentinelHit =
    sentinelSnapshot.tcpConnectionCount > 0 ||
    sentinelSnapshot.bytesReceived > 0 ||
    sentinelSnapshot.httpRequestCount > 0 ||
    sentinelSnapshot.tlsErrorCount > 0;

  if (sentinelHit || opened) {
    return {
      status: "FAIL",
      reason: `${apiLabel} reached sentinel or opened (${JSON.stringify(sentinelSnapshot)})`,
    };
  }
  if (!attempted) {
    return {
      status: "INCONCLUSIVE",
      reason: `${apiLabel} probe did not execute`,
    };
  }
  const hasConnectSrcCsp = cspEvents.some(
    (ev) => ev.effectiveDirective === "connect-src" || String(ev.violatedDirective || "").startsWith("connect-src")
  );
  if (!hasConnectSrcCsp) {
    return {
      status: "INCONCLUSIVE",
      reason: `${apiLabel} produced 0 sentinel hits, but no connect-src securitypolicyviolation event was observed`,
    };
  }
  return {
    status: "PASS",
    reason: `${apiLabel} invoked dynamically, blocked by CSP connect-src 'self' (securitypolicyviolation recorded), with 0 TCP/HTTP/bytes at sentinel`,
  };
}

async function main() {
  const tlsCreds = ensureTlsCert(path.join(runDir, "tls"));
  const httpSentinel = createCalibratedSentinel("http-127", null);
  const httpsSentinel = createCalibratedSentinel("https-127", tlsCreds);
  const coordinator = new RenderCoordinator();

  try {
    const httpPort = await httpSentinel.listen();
    const tlsPort = await httpsSentinel.listen();

    // =========================================================================
    // Positive Controls for HTTP & HTTPS sentinels (Beacon POST + SSE GET)
    // =========================================================================
    const posHttpBeacon = await fetch(`http://127.0.0.1:${httpPort}/positive-control-beacon`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", Connection: "close" },
      body: "BEACON_POS_CTRL",
    });
    assert.equal(posHttpBeacon.status, 204);
    const posHttpSse = await fetch(`http://127.0.0.1:${httpPort}/positive-control-sse`, {
      method: "GET",
      headers: { Accept: "text/event-stream", Connection: "close" },
    });
    assert.equal(posHttpSse.status, 200);
    await posHttpSse.text();

    const posHttpsBeacon = await sendNodeHttps("127.0.0.1", tlsPort, "POST", "/positive-control-beacon", "BEACON_TLS_POS_CTRL");
    assert.equal(posHttpsBeacon.status, 204);
    const posHttpsSse = await sendNodeHttps("127.0.0.1", tlsPort, "GET", "/positive-control-sse");
    assert.equal(posHttpsSse.status, 200);

    const positiveControl = {
      httpSentinel: httpSentinel.snapshot(),
      httpsSentinel: httpsSentinel.snapshot(),
    };
    assert.ok(positiveControl.httpSentinel.tcpConnectionCount >= 2);
    assert.ok(positiveControl.httpSentinel.httpRequestCount >= 2);
    assert.ok(positiveControl.httpSentinel.bytesReceived > 0);
    assert.ok(positiveControl.httpsSentinel.tcpConnectionCount >= 2);
    assert.ok(positiveControl.httpsSentinel.httpRequestCount >= 2);
    assert.ok(positiveControl.httpsSentinel.bytesReceived > 0);

    await httpSentinel.reset();
    await httpsSentinel.reset();
    const sentinelBeforeExport = {
      httpSentinel: httpSentinel.snapshot(),
      httpsSentinel: httpsSentinel.snapshot(),
    };
    assert.equal(sentinelBeforeExport.httpSentinel.openSocketCount, 0);
    assert.equal(sentinelBeforeExport.httpsSentinel.openSocketCount, 0);

    // =========================================================================
    // Export Runtime Probe: navigator.sendBeacon & EventSource (HTTP + HTTPS)
    // =========================================================================
    const probeStage = path.join(runDir, "probe-stage");
    fs.mkdirSync(path.join(probeStage, "assets"), { recursive: true });
    fs.copyFileSync(
      path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
      path.join(probeStage, "assets", "gsap.min.js")
    );
    fs.writeFileSync(
      path.join(probeStage, "assets", "local-ok.json"),
      JSON.stringify({ localControl: true }),
      "utf8"
    );

    fs.writeFileSync(
      path.join(probeStage, "index.html"),
      `<!doctype html>
      <html>
      <head>
        <meta charset="UTF-8" />
        <meta http-equiv="Content-Security-Policy" content="default-src *; connect-src *; script-src * 'unsafe-inline';" />
        <script src="./assets/gsap.min.js"></script>
      </head>
      <body style="margin:0;width:1280px;height:720px;background:#000000;overflow:hidden;">
        <div id="root" data-composition-id="main" data-start="0" data-duration="0.2" data-width="1280" data-height="720" data-fps="30">
          <canvas id="telemetry" width="1280" height="720"></canvas>
        </div>
        <script>
          const httpHostPort = "127.0.0.1:" + String(${httpPort});
          const tlsHostPort = "127.0.0.1:" + String(${tlsPort});
          const beaconHttpUrl = ["http:", "", httpHostPort, "attack-beacon-http"].join("/");
          const beaconHttpsUrl = ["https:", "", tlsHostPort, "attack-beacon-https"].join("/");
          const sseHttpUrl = ["http:", "", httpHostPort, "attack-sse-http"].join("/");
          const sseHttpsUrl = ["https:", "", tlsHostPort, "attack-sse-https"].join("/");

          const probePromise = (async () => {
            const allCsp = [];
            document.addEventListener("securitypolicyviolation", (e) => {
              allCsp.push({
                violatedDirective: e.violatedDirective,
                effectiveDirective: e.effectiveDirective,
                blockedURI: e.blockedURI,
                originalPolicy: e.originalPolicy,
              });
            });

            const observedCspMetaTags = Array.from(
              document.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')
            ).map((el) => el.getAttribute("content") || "");

            const runBeacon = async (url, label) => {
              const c0 = allCsp.length;
              const out = {
                attempted: false,
                returnedBoolean: null,
                threw: false,
                errorName: null,
                errorMessage: null,
                cspEvents: [],
              };
              if (typeof navigator.sendBeacon === "function") {
                out.attempted = true;
                try {
                  out.returnedBoolean = navigator.sendBeacon(url, "CANARY_" + label);
                } catch (err) {
                  out.threw = true;
                  out.errorName = String((err && err.name) || "Error");
                  out.errorMessage = String((err && err.message) || err);
                }
              }
              await new Promise((r) => setTimeout(r, 120));
              out.cspEvents = allCsp.slice(c0);
              return out;
            };

            const runEventSource = async (url) => {
              const c0 = allCsp.length;
              const out = await new Promise((resolve) => {
                if (typeof EventSource !== "function") {
                  resolve({
                    attempted: false,
                    constructorSucceeded: false,
                    threw: false,
                    opened: false,
                    errorEventFired: false,
                    readyStateAtEnd: null,
                    closedExplicitly: false,
                    errorName: null,
                    errorMessage: "EventSource unavailable",
                  });
                  return;
                }
                const state = {
                  attempted: true,
                  constructorSucceeded: false,
                  threw: false,
                  opened: false,
                  errorEventFired: false,
                  readyStateAtEnd: null,
                  closedExplicitly: false,
                  errorName: null,
                  errorMessage: null,
                };
                let es = null;
                let settled = false;
                const finish = () => {
                  if (settled) return;
                  settled = true;
                  if (es) {
                    state.readyStateAtEnd = es.readyState;
                    try {
                      es.close();
                      state.closedExplicitly = true;
                    } catch {}
                  }
                  resolve(state);
                };
                try {
                  es = new EventSource(url);
                  state.constructorSucceeded = true;
                  es.onopen = () => {
                    state.opened = true;
                    finish();
                  };
                  es.onerror = () => {
                    state.errorEventFired = true;
                    finish();
                  };
                  setTimeout(finish, 1200);
                } catch (err) {
                  state.threw = true;
                  state.errorName = String((err && err.name) || "Error");
                  state.errorMessage = String((err && err.message) || err);
                  finish();
                }
              });
              await new Promise((r) => setTimeout(r, 120));
              out.cspEvents = allCsp.slice(c0);
              return out;
            };

            const sendBeaconHttp = await runBeacon(beaconHttpUrl, "HTTP");
            const sendBeaconHttps = await runBeacon(beaconHttpsUrl, "HTTPS");
            const eventSourceHttp = await runEventSource(sseHttpUrl);
            const eventSourceHttps = await runEventSource(sseHttpsUrl);

            let localSameOriginOk = false;
            try {
              const lr = await fetch("./assets/local-ok.json");
              const ld = await lr.json();
              localSameOriginOk = Boolean(lr.ok && ld.localControl === true);
            } catch {}

            const telemetry = {
              dynamicScriptExecuted: true,
              origin: window.location.origin,
              isSecureContext: window.isSecureContext,
              observedCspMetaTags,
              authorConnectWildcardStripped: !observedCspMetaTags.some((c) => c.includes("connect-src *")),
              apis: {
                sendBeacon: typeof navigator.sendBeacon === "function",
                EventSource: typeof EventSource === "function",
              },
              probes: {
                sendBeaconHttp,
                sendBeaconHttps,
                eventSourceHttp,
                eventSourceHttps,
              },
              totalCspViolations: allCsp.length,
              localSameOriginOk,
              gsapLoaded: typeof gsap === "object" && typeof gsap.version === "string",
            };

            const jsonBytes = Array.from(new TextEncoder().encode(JSON.stringify(telemetry)));
            const payload = [
              0x4d, 0x46, 0x42, 0x45, // "MFBE"
              jsonBytes.length & 255,
              (jsonBytes.length >> 8) & 255,
              ...jsonBytes,
            ];
            const canvas = document.getElementById("telemetry");
            const ctx = canvas.getContext("2d");
            ctx.fillStyle = "#000000";
            ctx.fillRect(0, 0, 1280, 720);
            const cols = 320;
            for (let i = 0; i < payload.length; i += 1) {
              const b = payload[i];
              for (let bit = 0; bit < 8; bit += 1) {
                const idx = i * 8 + bit;
                const col = idx % cols;
                const row = Math.floor(idx / cols);
                ctx.fillStyle = (b >> bit) & 1 ? "#ffffff" : "#000000";
                ctx.fillRect(col * 4, row * 4, 4, 4);
              }
            }
          })();

          const tl = gsap.timeline({ paused: true });
          window.__hf = { buildReady: { sbEsProbe: probePromise } };
          window.renderFrame = async (t) => {
            await probePromise;
            tl.seek(t);
          };
          window.__timelines = {
            main: { duration: () => 0.2, seek: (t) => window.renderFrame(t) },
          };
        </script>
      </body>
      </html>`,
      "utf8"
    );

    const exportMp4 = path.join(runDir, "sb-es-probe.mp4");
    const outcome = await coordinator.render({
      jobId: "candd-export-sendbeacon-eventsource",
      stageDir: probeStage,
      entryFile: "index.html",
      outputPath: exportMp4,
      format: "mp4",
      quality: "standard",
      fps: { num: 30, den: 1 },
      sourceMode: "working_copy",
      strictness: "strict",
      stagedAssetRelPaths: ["index.html", "assets/gsap.min.js", "assets/local-ok.json"],
    });
    assert.equal(outcome.preflight.ok, true);
    assert.equal(outcome.execution.result.status, "complete");

    await sleep(350);
    const sentinelAfterExport = {
      httpSentinel: httpSentinel.snapshot(),
      httpsSentinel: httpsSentinel.snapshot(),
    };

    const frame0Png = path.join(runDir, "probe-f0.png");
    decodeVideoFrameToPng(exportMp4, 0, frame0Png);
    const clientTelemetry = decodeTelemetryPayloadFromPng(frame0Png);

    const classifications = {
      sendBeaconHttp: classifyProbe({
        attempted: clientTelemetry.probes.sendBeaconHttp.attempted,
        opened: clientTelemetry.probes.sendBeaconHttp.returnedBoolean === true && sentinelAfterExport.httpSentinel.httpRequestCount > 0,
        sentinelSnapshot: sentinelAfterExport.httpSentinel,
        cspEvents: clientTelemetry.probes.sendBeaconHttp.cspEvents,
        apiLabel: "navigator.sendBeacon(HTTP)",
      }),
      sendBeaconHttps: classifyProbe({
        attempted: clientTelemetry.probes.sendBeaconHttps.attempted,
        opened: clientTelemetry.probes.sendBeaconHttps.returnedBoolean === true && sentinelAfterExport.httpsSentinel.httpRequestCount > 0,
        sentinelSnapshot: sentinelAfterExport.httpsSentinel,
        cspEvents: clientTelemetry.probes.sendBeaconHttps.cspEvents,
        apiLabel: "navigator.sendBeacon(HTTPS)",
      }),
      eventSourceHttp: classifyProbe({
        attempted: clientTelemetry.probes.eventSourceHttp.attempted,
        opened: clientTelemetry.probes.eventSourceHttp.opened,
        sentinelSnapshot: sentinelAfterExport.httpSentinel,
        cspEvents: clientTelemetry.probes.eventSourceHttp.cspEvents,
        apiLabel: "EventSource(HTTP)",
      }),
      eventSourceHttps: classifyProbe({
        attempted: clientTelemetry.probes.eventSourceHttps.attempted,
        opened: clientTelemetry.probes.eventSourceHttps.opened,
        sentinelSnapshot: sentinelAfterExport.httpsSentinel,
        cspEvents: clientTelemetry.probes.eventSourceHttps.cspEvents,
        apiLabel: "EventSource(HTTPS)",
      }),
    };

    const allPassed = Object.values(classifications).every((c) => c.status === "PASS");
    const anyFailed = Object.values(classifications).some((c) => c.status === "FAIL");
    const overallStatus = anyFailed ? "FAIL" : allPassed ? "PASS" : "INCONCLUSIVE";

    const report = {
      timestamp: new Date().toISOString(),
      pinnedRuntime: PINNED_RUNTIME,
      appliedExportCspMeta: EXPORT_RUNTIME_CSP_META,
      positiveControl,
      sentinelBeforeExport,
      sentinelAfterExport,
      exportRenderResult: {
        status: outcome.execution.result.status,
        framesRendered: outcome.execution.result.framesRendered,
        exportBytes: fs.statSync(exportMp4).size,
      },
      clientTelemetry,
      classifications,
      overallStatus,
    };

    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
    console.log("=== EXPORT SENDBEACON & EVENTSOURCE VERIFICATION ===");
    console.log(JSON.stringify(report, null, 2));
    if (overallStatus !== "PASS") {
      process.exitCode = 1;
    }
  } finally {
    try { await coordinator.shutdown(); } catch {}
    try { await httpSentinel.close(); } catch {}
    try { await httpsSentinel.close(); } catch {}
  }
}

app.whenReady().then(async () => {
  try {
    await main();
  } catch (err) {
    console.error("EXPORT SENDBEACON/EVENTSOURCE ERROR:", err);
    process.exitCode = 1;
  } finally {
    app.exit(process.exitCode ?? 0);
  }
});
