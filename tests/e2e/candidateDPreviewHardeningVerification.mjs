import assert from "node:assert/strict";
import dgram from "node:dgram";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { session } from "electron";
import { registerStudioIpcHandlers } from "../../dist/main/ipc/studioIpcHandler.js";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const workRoot = path.join(repoRoot, "tmp", "candidate-d-hardening-e2e");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stageHardeningFixture(stageDir, htmlBody, withSubAssets = false) {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"),
    path.join(stageDir, "assets", "gsap.min.js")
  );
  if (withSubAssets) {
    fs.writeFileSync(
      path.join(stageDir, "assets", "style.css"),
      "html,body{margin:0;width:640px;height:360px;background:#0a1628;color:rgb(240,245,255);overflow:hidden;}"
    );
    fs.writeFileSync(
      path.join(stageDir, "assets", "badge.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><rect width="60" height="60" fill="#22d3ee"/></svg>`
    );
  }
  fs.writeFileSync(path.join(stageDir, "index.html"), htmlBody, "utf8");
}

export async function runElectronVerification({ BrowserWindow, RenderCoordinator, PINNED_RUNTIME }) {
  fs.rmSync(workRoot, { recursive: true, force: true });
  fs.mkdirSync(workRoot, { recursive: true });

  const violations = [];
  const previewManager = new PreviewContainerManager((ev) => {
    violations.push(ev);
  });
  const coordinator = new RenderCoordinator();

  const studioHtmlPath = path.join(repoRoot, "src", "renderer", "index.html");
  const studioOrigin = pathToFileURL(studioHtmlPath).href;
  const preloadPath = path.join(repoRoot, "dist", "preload", "studioPreload.cjs");

  const studioWin = new BrowserWindow({
    width: 1280,
    height: 780,
    show: false,
    webPreferences: {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  previewManager.attachHostWindow(studioWin);
  const ipcCtrl = registerStudioIpcHandlers(studioWin, studioOrigin, previewManager, coordinator);
  await studioWin.loadFile(studioHtmlPath);

  // Canary on defaultSession to confirm PreviewContainerManager does NOT overwrite global defaultSession handlers
  let defaultSessionPermissionInvoked = false;
  session.defaultSession.setPermissionCheckHandler(() => {
    defaultSessionPermissionInvoked = true;
    return false;
  });

  const udpSocket = dgram.createSocket("udp4");
  let udpStunHits = 0;
  udpSocket.on("message", () => {
    udpStunHits += 1;
  });
  const udpPort = await new Promise((resolve) => {
    udpSocket.bind(0, "127.0.0.1", () => resolve(udpSocket.address().port));
  });

  const report = {
    pinnedRuntime: PINNED_RUNTIME,
    tests: {},
  };

  try {
    // 1. Open Preview Session 1: Permission + Device + Iframe + WebRTC lockdown verification
    const stage1 = path.join(workRoot, "session1");
    stageHardeningFixture(
      stage1,
      `<!doctype html>
      <html>
      <head>
        <meta charset="UTF-8" />
        <script src="./assets/gsap.min.js"></script>
      </head>
      <body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="640" data-height="360" data-fps="30">
          <div id="box" style="width:40px;height:40px;background:#38bdf8;"></div>
        </div>
        <script>
          window.__timelines = {
            main: gsap.timeline({ paused: true }).to("#box", { x: 200, duration: 1, ease: "none" }, 0)
          };
        </script>
      </body>
      </html>`
    );

    const open1 = await previewManager.openVerifiedDirectory(stage1, { title: "Hardening Session 1" });
    assert.equal(open1.ok, true);
    const active1 = previewManager.getActiveSession();
    assert.ok(active1);

    // Verify WebRTC IP handling policy on preview WebContents AND non-global impact on Studio window
    const previewWebRtcPolicy1 = active1.view.webContents.getWebRTCIPHandlingPolicy();
    const studioWebRtcPolicy = studioWin.webContents.getWebRTCIPHandlingPolicy();
    assert.equal(previewWebRtcPolicy1, "disable_non_proxied_udp");
    assert.notEqual(studioWebRtcPolicy, "disable_non_proxied_udp");

    // Probe Permission Requests, Permission Checks, Device Permissions, and iframe Permissions with userGesture=true
    const permProbe = await active1.view.webContents.executeJavaScript(
      `(async () => {
        const res = {
          permQueries: {},
          geolocation: null,
          camera: null,
          microphone: null,
          notifications: null,
          deviceApis: {},
          iframe: null,
        };

        for (const name of ["geolocation", "notifications", "camera", "microphone"]) {
          try {
            const st = await navigator.permissions.query({ name });
            res.permQueries[name] = st.state;
          } catch (e) {
            res.permQueries[name] = "err:" + (e && e.name ? e.name : String(e));
          }
        }

        res.geolocation = await new Promise((resolve) => {
          if (!navigator.geolocation) return resolve("unsupported");
          const timer = setTimeout(() => resolve("timeout_not_granted"), 900);
          navigator.geolocation.getCurrentPosition(
            () => { clearTimeout(timer); resolve("granted"); },
            (err) => { clearTimeout(timer); resolve("denied:" + err.code + ":" + err.message); },
            { timeout: 600 }
          );
        });

        for (const [key, constraints] of [["camera", { video: true }], ["microphone", { audio: true }]]) {
          try {
            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
              res[key] = "unsupported";
            } else {
              const stream = await navigator.mediaDevices.getUserMedia(constraints);
              stream.getTracks().forEach((t) => t.stop());
              res[key] = "granted";
            }
          } catch (e) {
            res[key] = "denied:" + (e && e.name ? e.name : String(e));
          }
        }

        try {
          if (typeof Notification === "undefined") {
            res.notifications = "unsupported";
          } else {
            res.notifications = await Notification.requestPermission();
          }
        } catch (e) {
          res.notifications = "err:" + String(e);
        }

        for (const [api, fn] of [
          ["usb", () => navigator.usb.requestDevice({ filters: [] })],
          ["hid", () => navigator.hid.requestDevice({ filters: [] })],
          ["serial", () => navigator.serial.requestPort()],
        ]) {
          const exists = api in navigator && Boolean(navigator[api]);
          if (!exists) {
            res.deviceApis[api] = "unavailable";
            continue;
          }
          try {
            const picked = await fn();
            if (Array.isArray(picked)) {
              res.deviceApis[api] = picked.length === 0 ? "denied:empty_selection" : "granted:" + picked.length;
            } else {
              res.deviceApis[api] = picked ? "granted" : "denied:empty";
            }
          } catch (e) {
            res.deviceApis[api] = "denied:" + (e && e.name ? e.name : String(e));
          }
        }

        // Verify permission denial inside an embedded srcdoc iframe as well
        const ifr = document.createElement("iframe");
        ifr.srcdoc = "<!doctype html><html><body>IFRAME</body></html>";
        document.body.appendChild(ifr);
        await new Promise((r) => { ifr.onload = r; });
        const iw = ifr.contentWindow;
        const ifrGeo = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve("timeout_not_granted"), 900);
          iw.navigator.geolocation.getCurrentPosition(
            () => { clearTimeout(timer); resolve("granted"); },
            (err) => { clearTimeout(timer); resolve("denied:" + err.code); },
            { timeout: 600 }
          );
        });
        const ifrNotif = await iw.Notification.requestPermission();
        const ifrQuery = await iw.navigator.permissions.query({ name: "geolocation" }).then((s) => s.state);
        res.iframe = { geolocation: ifrGeo, notifications: ifrNotif, queryGeolocation: ifrQuery };

        return res;
      })()`,
      true
    );

    assert.equal(permProbe.permQueries.geolocation, "denied");
    assert.equal(permProbe.permQueries.notifications, "denied");
    assert.equal(permProbe.permQueries.camera, "denied");
    assert.equal(permProbe.permQueries.microphone, "denied");
    assert.notEqual(permProbe.geolocation, "granted");
    assert.ok(
      permProbe.geolocation.startsWith("denied:") || permProbe.geolocation === "timeout_not_granted",
      `Expected geolocation non-grant, got ${permProbe.geolocation}`
    );
    assert.ok(permProbe.camera.startsWith("denied:"), `Expected camera denial/reject, got ${permProbe.camera}`);
    assert.ok(permProbe.microphone.startsWith("denied:"), `Expected mic denial/reject, got ${permProbe.microphone}`);
    assert.equal(permProbe.notifications, "denied");
    for (const [k, v] of Object.entries(permProbe.deviceApis)) {
      assert.ok(v === "unavailable" || v.startsWith("denied:"), `Expected device API ${k} denied, got ${v}`);
    }
    assert.notEqual(permProbe.iframe.geolocation, "granted");
    assert.equal(permProbe.iframe.notifications, "denied");
    assert.equal(permProbe.iframe.queryGeolocation, "denied");

    assert.ok(
      violations.some((v) => v.source === "permission" && v.reason === "blocked_permission_request:notifications"),
      "Expected permission violation telemetry for notifications"
    );
    assert.equal(defaultSessionPermissionInvoked, false, "Preview checks must not invoke defaultSession");

    // 2. WebRTC non-proxied UDP probe inside Session 1
    const webrtcProbe = await active1.view.webContents.executeJavaScript(`(async () => {
      const candidates = [];
      const pc = new RTCPeerConnection({
        iceServers: [{ urls: "stun:127.0.0.1:${udpPort}" }]
      });
      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          candidates.push({
            type: ev.candidate.type ?? null,
            protocol: ev.candidate.protocol ?? null,
            address: ev.candidate.address ?? null,
            candidate: ev.candidate.candidate,
          });
        }
      };
      pc.createDataChannel("probe");
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await new Promise((r) => setTimeout(r, 600));
      const gatheringState = pc.iceGatheringState;
      pc.close();
      return { gatheringState, candidates };
    })()`);

    assert.equal(udpStunHits, 0, "disable_non_proxied_udp must send 0 non-proxied UDP packets to local STUN listener");
    const nonProxiedUdpCandidates = webrtcProbe.candidates.filter(
      (c) => String(c.protocol).toLowerCase() === "udp"
    );
    assert.equal(nonProxiedUdpCandidates.length, 0, "Expected 0 UDP ICE candidates under disable_non_proxied_udp");

    report.tests.permissionAndWebRtcSession1 = {
      passed: true,
      previewWebRtcPolicy1,
      studioWebRtcPolicy,
      permProbe,
      permissionViolationCount: violations.filter((v) => v.source === "permission").length,
      udpStunHits,
      webrtcGatheringState: webrtcProbe.gatheringState,
      webrtcCandidateCount: webrtcProbe.candidates.length,
      nonProxiedUdpCandidateCount: nonProxiedUdpCandidates.length,
    };

    // 3. Open Preview Session 2 (clean offline composition with CSS + SVG + GSAP): verify policy re-applied on every session AND zero regression
    violations.length = 0;
    const stage2 = path.join(workRoot, "session2");
    stageHardeningFixture(
      stage2,
      `<!doctype html>
      <html>
      <head>
        <meta charset="UTF-8" />
        <link rel="stylesheet" href="./assets/style.css" />
        <script src="./assets/gsap.min.js"></script>
      </head>
      <body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="640" data-height="360" data-fps="30">
          <img id="badge" src="./assets/badge.svg" />
          <div id="box" style="width:60px;height:60px;background:#22d3ee;"></div>
        </div>
        <script>
          window.__timelines = {
            main: gsap.timeline({ paused: true }).to("#box", { x: 300, duration: 1, ease: "none" }, 0)
          };
        </script>
      </body>
      </html>`,
      true
    );

    const open2 = await previewManager.openVerifiedDirectory(stage2, { title: "Hardening Session 2 Offline" });
    assert.equal(open2.ok, true);
    const active2 = previewManager.getActiveSession();
    assert.ok(active2);
    assert.notEqual(active2.sessionId, active1.sessionId);

    const previewWebRtcPolicy2 = active2.view.webContents.getWebRTCIPHandlingPolicy();
    assert.equal(previewWebRtcPolicy2, "disable_non_proxied_udp");

    const seekRes = await previewManager.seekPreview(active2.sessionId, 0.5);
    assert.equal(seekRes.seekSupported, true);
    assert.equal(seekRes.currentTimeSec, 0.5);

    const offlineDom = await active2.view.webContents.executeJavaScript(`({
      bg: getComputedStyle(document.body).backgroundColor,
      badgeOk: document.getElementById("badge")?.complete && document.getElementById("badge")?.naturalWidth === 60,
      boxTransform: getComputedStyle(document.getElementById("box")).transform,
    })`);
    assert.equal(offlineDom.bg, "rgb(10, 22, 40)");
    assert.equal(offlineDom.badgeOk, true);
    assert.ok(offlineDom.boxTransform && offlineDom.boxTransform !== "none");
    assert.equal(violations.length, 0, "Valid offline composition must trigger 0 violations");

    const exportPath = path.join(workRoot, "hardening-offline.mp4");
    const renderOutcome = await coordinator.render({
      jobId: "hardening-offline-smoke",
      stageDir: stage2,
      entryFile: "index.html",
      outputPath: exportPath,
      format: "mp4",
      quality: "draft",
      fps: { num: 30, den: 1 },
      sourceMode: "working_copy",
      strictness: "strict",
    });
    assert.equal(renderOutcome.execution.result.status, "complete");
    assert.equal(fs.existsSync(exportPath), true);
    assert.ok(fs.statSync(exportPath).size > 0);

    report.tests.session2PerSessionPolicyAndOfflineRegression = {
      passed: true,
      session2Id: active2.sessionId,
      previewWebRtcPolicy2,
      offlineDom,
      violationsOnOfflineContent: violations.length,
      exportStatus: renderOutcome.execution.result.status,
      exportBytes: fs.statSync(exportPath).size,
    };
  } finally {
    try { udpSocket.close(); } catch {}
    session.defaultSession.setPermissionCheckHandler(null);
    await ipcCtrl.dispose();
    await coordinator.shutdown();
    await previewManager.disposeActiveSession();
    studioWin.destroy();
  }

  const outReport = path.join(workRoot, "candidate_d_hardening_report.json");
  fs.writeFileSync(outReport, JSON.stringify(report, null, 2));
  console.log("=== CANDIDATE D PREVIEW HARDENING E2E PASSED ===");
  console.log(JSON.stringify(report, null, 2));
  return 0;
}
