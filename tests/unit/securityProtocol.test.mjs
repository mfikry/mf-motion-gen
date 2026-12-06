import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildPreviewAssetUrl,
  buildPreviewEntryCsp,
  buildPreviewWorkerScriptCsp,
  evaluateAssetProtocolRequest,
  parseByteRange,
  validateAndParseAssetUrl,
  validateRawAssetUrl,
} from "../../dist/main/security/assetProtocolCore.js";
import {
  enforceExportRuntimeCspInHtml,
  EXPORT_RUNTIME_CSP_META,
  EXPORT_WORKER_SCRIPT_HTTP_CSP,
} from "../../dist/worker/adapters/hyperFramesProducerAdapter.js";
import { WORKER_LOCKDOWN_SCRIPT_TAG } from "../../dist/shared/workerSecurityContracts.js";
import {
  applyPreviewWebRtcPolicy,
  evaluateNetworkRequestPolicy,
  PREVIEW_WEBRTC_IP_HANDLING_POLICY,
  registerPreviewPermissionPolicy,
} from "../../dist/main/security/networkPolicyManager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

describe("mf-asset:// Protocol & Network Security Policy", () => {
  const sessionId = "session-1111-2222";
  const expectedOrigin = `mf-asset://${sessionId}`;
  let stageDir;
  let outsideDir;

  before(() => {
    const tmpParent = path.join(repoRoot, "tmp");
    fs.mkdirSync(tmpParent, { recursive: true });
    const tmpBase = fs.mkdtempSync(path.join(tmpParent, "unit-sec-proto-"));
    stageDir = path.join(tmpBase, "stage");
    outsideDir = path.join(tmpBase, "outside");
    fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(stageDir, "index.html"), "<html><head></head><body>OK</body></html>");
    fs.writeFileSync(path.join(stageDir, "assets", "logo.svg"), "<svg/>");
    fs.writeFileSync(path.join(stageDir, "assets", "local-worker.js"), "self.postMessage('ok');");
    fs.writeFileSync(path.join(stageDir, "assets", "local module.mjs"), "self.postMessage('mjs');");
    fs.writeFileSync(
      path.join(stageDir, "assets", "valid.wasm"),
      Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    );
    fs.writeFileSync(path.join(stageDir, "assets", "bad-hdr.wasm"), Buffer.from("NOT_WASM"));
    const hugeFd = fs.openSync(path.join(stageDir, "assets", "oversize.wasm"), "w");
    fs.writeSync(hugeFd, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    fs.ftruncateSync(hugeFd, 25 * 1024 * 1024 + 1);
    fs.closeSync(hugeFd);
    fs.writeFileSync(path.join(stageDir, "assets", "range.mp4"), Buffer.alloc(1000, 65));
    fs.writeFileSync(path.join(stageDir, "assets", "blocked.bin"), "BIN");
    fs.writeFileSync(path.join(outsideDir, "secret.png"), "SECRET");
    fs.symlinkSync(outsideDir, path.join(stageDir, "assets", "junction-dir"), "junction");
  });

  after(() => {
    try {
      fs.unlinkSync(path.join(stageDir, "assets", "junction-dir"));
    } catch {
      // Ignore
    }
    fs.rmSync(path.dirname(stageDir), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("blocks raw URL traversal, encoded dot segments, authority spoofing, and Windows ADS", () => {
    const invalidUrls = [
      `mf-asset://${sessionId}/assets/../index.html`,
      `mf-asset://${sessionId}/%2e%2e/index.html`,
      `mf-asset://${sessionId}/assets/%2e/logo.svg`,
      `mf-asset://${sessionId}/assets/%2flogo.svg`,
      `mf-asset://${sessionId}/%252e%252e/secret.txt`,
      `mf-asset://${sessionId}/index.html::$DATA`,
      `mf-asset://${sessionId}/assets/logo.svg:Zone.Identifier`,
      `mf-asset://${sessionId}/assets/logo.svg%3astream`,
      `mf-asset://evil@${sessionId}/index.html`,
      `mf-asset://${sessionId}:8080/index.html`,
      `mf-asset://${sessionId}/assets\\logo.svg`,
    ];

    for (const u of invalidUrls) {
      assert.equal(validateRawAssetUrl(u), null, `Expected null for unsafe URL: ${u}`);
    }

    assert.deepEqual(validateRawAssetUrl(`mf-asset://${sessionId}/index.html`), ["index.html"]);
    assert.deepEqual(validateRawAssetUrl(`mf-asset://${sessionId}/assets/logo.svg`), ["assets", "logo.svg"]);
  });

  it("enforces method allowlist, initiatorOrigin checks, CSP separation, and junction blocking", async () => {
    const postRes = await evaluateAssetProtocolRequest(
      { method: "POST", url: `${expectedOrigin}/index.html`, initiatorOrigin: undefined },
      sessionId,
      stageDir,
      "/index.html"
    );
    assert.equal(postRes.status, 405);

    // Browser-initiated mainFrame entry HTML (initiatorOrigin === undefined) -> 200 + strict CSP
    const entryRes = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${expectedOrigin}/index.html`, initiatorOrigin: undefined },
      sessionId,
      stageDir,
      "/index.html"
    );
    assert.equal(entryRes.status, 200);
    const csp = entryRes.headers.get("Content-Security-Policy");
    assert.ok(
      csp &&
        csp.includes(`connect-src ${expectedOrigin}`) &&
        csp.includes(`worker-src ${expectedOrigin}`) &&
        !csp.includes("worker-src 'none'") &&
        !csp.includes("'unsafe-eval'") &&
        csp.includes(expectedOrigin)
    );
    assert.equal(csp.match(/worker-src/g)?.length, 1);
    assert.equal(buildPreviewEntryCsp(expectedOrigin), csp);
    const entryHtml = await entryRes.text();
    assert.ok(entryHtml.includes(WORKER_LOCKDOWN_SCRIPT_TAG));
    assert.equal(entryHtml.includes("Content-Security-Policy"), false);

    // Browser-initiated non-entry load -> 403
    const nonEntryRes = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${expectedOrigin}/assets/logo.svg`, initiatorOrigin: undefined },
      sessionId,
      stageDir,
      "/index.html"
    );
    assert.equal(nonEntryRes.status, 403);

    // Opaque ("null", null) and empty ("") initiator origins must be rejected
    for (const badOrigin of [null, "null", "", "mf-asset://other-session", "https://evil.com"]) {
      const r = await evaluateAssetProtocolRequest(
        { method: "GET", url: `${expectedOrigin}/index.html`, initiatorOrigin: badOrigin },
        sessionId,
        stageDir,
        "/index.html"
      );
      assert.equal(r.status, 403, `Expected 403 for initiatorOrigin=${String(badOrigin)}`);
    }

    // Valid subresource fetch from exact origin -> 200 without HTML CSP header
    const subRes = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${expectedOrigin}/assets/logo.svg`, initiatorOrigin: expectedOrigin },
      sessionId,
      stageDir,
      "/index.html"
    );
    assert.equal(subRes.status, 200);
    assert.equal(subRes.headers.get("Content-Security-Policy"), null);
    assert.equal(subRes.headers.get("X-Content-Type-Options"), "nosniff");
    await subRes.arrayBuffer();

    // Valid .js and .mjs (with query string / encoded spaces) must receive isolated worker script CSP
    const expectedWorkerCsp = buildPreviewWorkerScriptCsp(expectedOrigin);
    assert.ok(expectedWorkerCsp.includes("default-src 'none'"));
    assert.ok(expectedWorkerCsp.includes(`script-src ${expectedOrigin}`));
    assert.ok(expectedWorkerCsp.includes(`connect-src ${expectedOrigin}`));
    assert.ok(expectedWorkerCsp.includes("worker-src 'none'"));

    for (const scriptUrl of [
      `${expectedOrigin}/assets/local-worker.js?v=1`,
      `${expectedOrigin}/assets/local%20module.mjs?t=2`,
    ]) {
      const jsRes = await evaluateAssetProtocolRequest(
        { method: "GET", url: scriptUrl, initiatorOrigin: expectedOrigin },
        sessionId,
        stageDir,
        "/index.html"
      );
      assert.equal(jsRes.status, 200);
      assert.equal(jsRes.headers.get("Content-Security-Policy"), expectedWorkerCsp);
      assert.equal(jsRes.headers.get("Cache-Control"), "no-store");
      assert.equal(jsRes.headers.get("X-Content-Type-Options"), "nosniff");
      await jsRes.arrayBuffer();
    }

    // Phase 10C: valid local .wasm -> 200 application/wasm; invalid header -> 415; >25MB -> 413
    assert.ok(csp.includes("'wasm-unsafe-eval'") && !csp.includes("'unsafe-eval'"));
    assert.ok(expectedWorkerCsp.includes("'wasm-unsafe-eval'") && !expectedWorkerCsp.includes("'unsafe-eval'"));

    const validWasmRes = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${expectedOrigin}/assets/valid.wasm`, initiatorOrigin: expectedOrigin },
      sessionId,
      stageDir,
      "/index.html"
    );
    assert.equal(validWasmRes.status, 200);
    assert.equal(validWasmRes.headers.get("Content-Type"), "application/wasm");
    assert.equal(validWasmRes.headers.get("Cache-Control"), "no-store");
    await validWasmRes.arrayBuffer();

    const badWasmRes = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${expectedOrigin}/assets/bad-hdr.wasm`, initiatorOrigin: expectedOrigin },
      sessionId,
      stageDir,
      "/index.html"
    );
    assert.equal(badWasmRes.status, 415);

    const bigWasmRes = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${expectedOrigin}/assets/oversize.wasm`, initiatorOrigin: expectedOrigin },
      sessionId,
      stageDir,
      "/index.html"
    );
    assert.equal(bigWasmRes.status, 413);

    // Disallowed extension -> 415 Unsupported Media Type
    const badMimeRes = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${expectedOrigin}/assets/blocked.bin`, initiatorOrigin: expectedOrigin },
      sessionId,
      stageDir,
      "/index.html"
    );
    assert.equal(badMimeRes.status, 415);

    // Windows NTFS junction escape -> 403
    const juncRes = await evaluateAssetProtocolRequest(
      {
        method: "GET",
        url: `${expectedOrigin}/assets/junction-dir/secret.png`,
        initiatorOrigin: expectedOrigin,
      },
      sessionId,
      stageDir,
      "/index.html"
    );
    assert.equal(juncRes.status, 403);
  });

  it("implements RFC-compliant Byte Range parsing and handler status codes", async () => {
    assert.deepEqual(parseByteRange("bytes=0-499", 1000), { kind: "partial", start: 0, end: 499 });
    assert.deepEqual(parseByteRange("bytes=500-", 1000), { kind: "partial", start: 500, end: 999 });
    assert.deepEqual(parseByteRange("bytes=-500", 1000), { kind: "partial", start: 500, end: 999 });
    assert.deepEqual(parseByteRange("bytes=0-999999", 1000), { kind: "partial", start: 0, end: 999 });
    assert.deepEqual(parseByteRange("bytes=-0", 1000), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRange("bytes=-", 1000), { kind: "full" });
    assert.deepEqual(parseByteRange("bytes=0-99,200-299", 1000), { kind: "full" });
    assert.deepEqual(parseByteRange("bytes=0-999999999999999999999", 1000), { kind: "full" });

    const r206 = await evaluateAssetProtocolRequest(
      {
        method: "GET",
        url: `${expectedOrigin}/assets/range.mp4`,
        initiatorOrigin: expectedOrigin,
        rangeHeader: "bytes=0-499",
      },
      sessionId,
      stageDir,
      "/index.html"
    );
    assert.equal(r206.status, 206);
    assert.equal(r206.headers.get("Content-Range"), "bytes 0-499/1000");
    assert.equal((await r206.arrayBuffer()).byteLength, 500);

    const r416 = await evaluateAssetProtocolRequest(
      {
        method: "GET",
        url: `${expectedOrigin}/assets/range.mp4`,
        initiatorOrigin: expectedOrigin,
        rangeHeader: "bytes=-0",
      },
      sessionId,
      stageDir,
      "/index.html"
    );
    assert.equal(r416.status, 416);
  });

  it("enforces centralized webRequest policy across all forbidden schemes and frames", () => {
    assert.equal(evaluateNetworkRequestPolicy(`${expectedOrigin}/index.html`, "mainFrame", sessionId, "/index.html").allow, true);
    assert.equal(evaluateNetworkRequestPolicy(`${expectedOrigin}/assets/logo.svg`, "mainFrame", sessionId, "/index.html").allow, false);
    assert.equal(evaluateNetworkRequestPolicy(`${expectedOrigin}/index.html`, "subFrame", sessionId, "/index.html").allow, false);
    assert.equal(evaluateNetworkRequestPolicy(`${expectedOrigin}/assets/logo.svg`, "image", sessionId, "/index.html").allow, true);
    assert.equal(evaluateNetworkRequestPolicy("data:image/png;base64,AAAA", "image", sessionId, "/index.html").allow, true);
    assert.equal(evaluateNetworkRequestPolicy("blob:mf-asset://id/1", "script", sessionId, "/index.html").allow, true);

    for (const bad of [
      "https://example.com/script.js",
      "http://localhost:8080/api",
      "ws://localhost:9000",
      "wss://example.com/socket",
      "ftp://example.com/file.bin",
      "file:///C:/Windows/win.ini",
      "mf-asset://other-session/index.html",
    ]) {
      assert.equal(
        evaluateNetworkRequestPolicy(bad, "xhr", sessionId, "/index.html").allow,
        false,
      `Expected block for ${bad}`
      );
    }
  });

  it("supports percent-encoded spaces, nested space paths, and Unicode filenames with single-decode containment", async () => {
    const tmpBase = path.join(repoRoot, "tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const spaceRoot = fs.mkdtempSync(path.join(tmpBase, "unit-sec-space-"));
    try {
      const spaceNames = [
        "4 fhd.html",
        "my animation final.html",
        "nested folder/with spaces/scene final.html",
        "animasi ✨ café.html",
      ];
      for (const rel of spaceNames) {
        const full = path.join(spaceRoot, ...rel.split("/"));
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, `<html><body>${rel}</body></html>`);
      }

      for (const rel of spaceNames) {
        const built = buildPreviewAssetUrl(sessionId, rel);
        assert.equal(built.origin, expectedOrigin);
        assert.ok(!built.url.includes(" "), `Encoded URL must not contain raw space: ${built.url}`);

        // WebRequest policy must allow mainFrame with Chromium's percent-encoded pathname
        assert.equal(
          evaluateNetworkRequestPolicy(built.url, "mainFrame", sessionId, built.encodedPath).allow,
          true,
          `webRequest mainFrame must allow ${built.url}`
        );

        // Protocol handler parses URL cleanly, single-decodes once, and serves entry HTML with strict CSP
        const res = await evaluateAssetProtocolRequest(
          { method: "GET", url: built.url, initiatorOrigin: undefined },
          sessionId,
          spaceRoot,
          built.decodedPath
        );
        assert.equal(res.status, 200, `Expected 200 for ${built.url}`);
        assert.ok(res.headers.get("Content-Security-Policy"));
        const body = await res.text();
        assert.ok(body.includes(rel));

        // Direct subresource navigation as mainFrame to another file must still be blocked (403)
        const wrongMain = await evaluateAssetProtocolRequest(
          { method: "GET", url: built.url, initiatorOrigin: undefined },
          sessionId,
          spaceRoot,
          "/other.html"
        );
        assert.equal(wrongMain.status, 403);
      }

      // Reject double-encoded traversal/space (%2520, %252e%252e), invalid %ZZ escape, and trailing-space dir
      for (const bad of [
        `${expectedOrigin}/4%2520fhd.html`,
        `${expectedOrigin}/%252e%252e/secret.html`,
        `${expectedOrigin}/%ZZbad.html`,
        `${expectedOrigin}/folder%20/4%20fhd.html`,
      ]) {
        const parsedBad = validateAndParseAssetUrl(bad);
        assert.equal(parsedBad.ok, false, `Must reject ${bad}`);
        const badRes = await evaluateAssetProtocolRequest(
          { method: "GET", url: bad, initiatorOrigin: expectedOrigin },
          sessionId,
          spaceRoot,
          "/4 fhd.html"
        );
        assert.equal(badRes.status, 403);
        const errText = await badRes.text();
        assert.ok(errText.length > 10, "Explicit error reason must be preserved");
      }
    } finally {
      fs.rmSync(spaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("denies all preview permissions, permission checks, and device permissions while restricting WebRTC IP handling", () => {
    const violations = [];
    let reqHandler = null;
    let checkHandler = null;
    let devHandler = null;
    const mockSession = {
      setPermissionRequestHandler(fn) {
        reqHandler = fn;
      },
      setPermissionCheckHandler(fn) {
        checkHandler = fn;
      },
      setDevicePermissionHandler(fn) {
        devHandler = fn;
      },
    };

    registerPreviewPermissionPolicy(mockSession, sessionId, (v) => violations.push(v));
    assert.equal(typeof reqHandler, "function");
    assert.equal(typeof checkHandler, "function");
    assert.equal(typeof devHandler, "function");

    const grantedResults = [];
    for (const perm of ["geolocation", "media", "notifications", "clipboard-read", "display-capture", "hid"]) {
      reqHandler({}, perm, (granted) => grantedResults.push({ perm, granted }), {
        requestingUrl: `${expectedOrigin}/index.html`,
      });
    }
    assert.deepEqual(
      grantedResults,
      ["geolocation", "media", "notifications", "clipboard-read", "display-capture", "hid"].map((perm) => ({
        perm,
        granted: false,
      }))
    );

    assert.equal(checkHandler({}, "geolocation", expectedOrigin, {}), false);
    assert.equal(checkHandler(null, "notifications", expectedOrigin, {}), false);
    assert.equal(checkHandler({}, "media", expectedOrigin, {}), false);

    assert.equal(devHandler({ deviceType: "hid", origin: expectedOrigin }), false);
    assert.equal(devHandler({ deviceType: "usb", origin: expectedOrigin }), false);
    assert.equal(devHandler({ deviceType: "serial", origin: expectedOrigin }), false);

    assert.equal(violations.length, 9);
    assert.ok(violations.every((v) => v.source === "permission" && v.sessionId === sessionId));

    // Also verifies optional setDevicePermissionHandler guard when absent
    registerPreviewPermissionPolicy(
      {
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
      },
      sessionId
    );

    // WebRTC WebContents IP handling policy check
    let appliedPolicy = null;
    const webrtcResult = applyPreviewWebRtcPolicy({
      setWebRTCIPHandlingPolicy(policy) {
        appliedPolicy = policy;
      },
      getWebRTCIPHandlingPolicy() {
        return appliedPolicy;
      },
    });
    assert.equal(webrtcResult.applied, true);
    assert.equal(webrtcResult.policy, PREVIEW_WEBRTC_IP_HANDLING_POLICY);
    assert.equal(PREVIEW_WEBRTC_IP_HANDLING_POLICY, "disable_non_proxied_udp");
  });

  it("enforces Phase 10B/10C CSP directives, 'wasm-unsafe-eval' without 'unsafe-eval', lockdown shim, and strips author CSP tags", () => {
    assert.ok(EXPORT_RUNTIME_CSP_META.includes("worker-src 'self'"));
    assert.ok(EXPORT_RUNTIME_CSP_META.includes("'wasm-unsafe-eval'"));
    assert.equal(EXPORT_RUNTIME_CSP_META.includes("'unsafe-eval'"), false);
    assert.equal(EXPORT_RUNTIME_CSP_META.match(/worker-src/g)?.length, 1);
    assert.ok(EXPORT_WORKER_SCRIPT_HTTP_CSP.includes("worker-src 'none'"));
    assert.ok(EXPORT_WORKER_SCRIPT_HTTP_CSP.includes("connect-src 'self'"));
    assert.ok(EXPORT_WORKER_SCRIPT_HTTP_CSP.includes("script-src 'self' 'wasm-unsafe-eval'"));
    assert.equal(EXPORT_WORKER_SCRIPT_HTTP_CSP.includes("'unsafe-eval'"), false);

    assert.equal(
      evaluateNetworkRequestPolicy(`${expectedOrigin}/assets/local-worker.js`, "worker", sessionId, "/index.html").allow,
      true
    );
    assert.equal(
      evaluateNetworkRequestPolicy(`${expectedOrigin}/assets/shared-worker.js`, "sharedWorker", sessionId, "/index.html").allow,
      false
    );
    assert.equal(
      evaluateNetworkRequestPolicy(`${expectedOrigin}/assets/sw.js`, "serviceWorker", sessionId, "/index.html").allow,
      false
    );

    const maliciousHtml = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *; script-src * 'unsafe-eval'; worker-src * blob: data:;"><script src="./assets/gsap.min.js"></script></head><body>OK</body></html>`;
    const hardened = enforceExportRuntimeCspInHtml(maliciousHtml);
    assert.ok(hardened.includes(EXPORT_RUNTIME_CSP_META));
    assert.ok(hardened.includes(WORKER_LOCKDOWN_SCRIPT_TAG));
    assert.ok(!hardened.includes("worker-src *"));
    assert.ok(hardened.includes("'wasm-unsafe-eval'"));
    assert.ok(!hardened.includes("'unsafe-eval'"));
  });
});
