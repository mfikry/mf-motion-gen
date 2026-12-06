import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildPreviewEntryCsp, evaluateAssetProtocolRequest } from "../../dist/main/security/assetProtocolCore.js";
import { evaluateNetworkRequestPolicy, evaluateRedirectPolicy } from "../../dist/main/security/networkPolicyManager.js";
import { scanCompositionDependencies } from "../../dist/main/validation/dependencyScanner.js";
import { validateCompositionPreflight } from "../../dist/main/validation/hostPreflightValidator.js";
import {
  enforceExportRuntimeCspInHtml,
  EXPORT_RUNTIME_CSP_META,
} from "../../dist/worker/adapters/hyperFramesProducerAdapter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

describe("Sprint 9 Phase 9A — AST Dependency Scanner & Local Fetch Security", () => {
  let tmpRoot;

  before(() => {
    const tmpParent = path.join(repoRoot, "tmp");
    fs.mkdirSync(tmpParent, { recursive: true });
    tmpRoot = fs.mkdtempSync(path.join(tmpParent, "unit-s9-phase9a-"));
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeComp(name, files) {
    const dir = path.join(tmpRoot, name);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    return dir;
  }

  it("S9-01/02/03: detects Anime.js 3.2.2 and 4.5.0 distinctly without silent version substitution", () => {
    const stage = makeComp("anime-versions", {
      "index.html": `<!doctype html><html><head>
        <script src="https://cdn.jsdelivr.net/npm/animejs@3.2.2/lib/anime.min.js"></script>
        <script src="https://cdn.jsdelivr.net/npm/animejs@4.5.0/dist/bundles/anime.umd.min.js"></script>
        <script src="https://cdn.jsdelivr.net/npm/animejs@3/lib/anime.min.js"></script>
      </head><body><script>window.__timelines={main:{}}</script></body></html>`,
    });

    const scan = scanCompositionDependencies(stage);
    const findings = scan.findings.filter((f) => f.packageName === "animejs");
    assert.equal(findings.length, 3);

    const v3 = findings.find((f) => f.requestedVersion === "3.2.2");
    const v4 = findings.find((f) => f.requestedVersion === "4.5.0");
    const unpinned = findings.find((f) => f.rawSpecifier.includes("@3/"));

    assert.equal(v3?.classification, "resolvable_bundled");
    assert.equal(v3?.resolvedCatalogVersion, "3.2.2");
    assert.equal(v4?.classification, "resolvable_bundled");
    assert.equal(v4?.resolvedCatalogVersion, "4.5.0");
    assert.equal(unpinned?.classification, "unlisted_cdn");
    assert.equal(unpinned?.canResolveViaCatalog, false);
  });

  it("S9-04/05/07/12: parses Three.js importmap/ESM (core vs curated GLTFLoader vs deferred OrbitControls) and GSAP deferral", () => {
    const stage = makeComp("three-gsap", {
      "index.html": `<!doctype html><html><head>
        <script type="importmap">
          {
            "imports": {
              "three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.min.js",
              "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/"
            }
          }
        </script>
        <script src="https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js"></script>
      </head><body>
        <script type="module">
          import * as THREE from "three";
          import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
          import { OrbitControls } from "three/addons/controls/OrbitControls.js";
          window.renderFrame = () => {};
        </script>
      </body></html>`,
    });

    const scan = scanCompositionDependencies(stage);
    assert.equal(scan.importMap.present, true);
    assert.equal(scan.importMap.valid, true);
    assert.equal(scan.gsapDeferredCount, 1);
    assert.equal(scan.usesWebGlOrCanvasEngine, true);

    const gltf = scan.findings.find((f) => f.rawSpecifier.includes("GLTFLoader.js"));
    assert.equal(gltf?.classification, "resolvable_on_demand");
    assert.equal(gltf?.canResolveViaOnDemand, true);
    assert.equal(gltf?.resolvedCatalogVersion, "0.187.0");

    const orbit = scan.findings.find((f) => f.rawSpecifier.includes("OrbitControls.js"));
    assert.equal(orbit?.classification, "unlisted_cdn");
    assert.equal(orbit?.canResolveViaCatalog, false);
    assert.equal(orbit?.canResolveViaOnDemand, false);

    const gsap = scan.findings.find((f) => f.packageName === "gsap");
    assert.equal(gsap?.classification, "deferred_gsap");
    assert.equal(gsap?.requiresUserPackage, true);
    assert.equal(gsap?.canResolveViaCatalog, false);
    assert.equal(gsap?.canResolveViaOnDemand, false);
  });

  it("S9-09/18/19: AST-scans local ESM modules, inline styles, Lottie full CSP hazard, dynamic unresolved patterns without executing code", () => {
    delete globalThis.__sprint9ShouldNeverRun;
    const markerFile = path.join(tmpRoot, "pwned.txt");
    const stage = makeComp("ast-safety", {
      "data/bg.png": "PNG-STUB",
      "js/sub.mjs": `export const val = 1;\nglobalThis.__sprint9ShouldNeverRun = true;\n`,
      "index.html": `<!doctype html><html><head>
        <script src="https://cdnjs.cloudflare.com/ajax/libs/lottie-web/5.13.0/lottie.min.js"></script>
      </head><body>
        <div style="background-image: url('./data/bg.png')"></div>
        <script type="module">
          import { val } from "./js/sub.mjs";
          const dyn = "./x.js";
          import(dyn);
          fetch(dyn);
          eval("1+1");
          new Function("return 1");
          window.renderFrame = () => val;
        </script>
      </body></html>`,
    });

    const scan = scanCompositionDependencies(stage);
    assert.equal(globalThis.__sprint9ShouldNeverRun, undefined);
    assert.equal(fs.existsSync(markerFile), false);
    assert.ok(scan.localModuleDependencies.includes("js/sub.mjs"));
    assert.ok(scan.cspHazardCount >= 3); // lottie full + eval + new Function
    assert.ok(scan.unresolvedDynamicCount >= 2); // import(dyn) + fetch(dyn)
    assert.ok(scan.warnings.some((w) => w.code === "CSP_EVAL_DISALLOWED"));
    assert.ok(scan.warnings.some((w) => w.code === "UNRESOLVED_DYNAMIC_DEPENDENCY"));
  });

  it("S9-14/15/16/17: allows safe local ./data.json fetch via preflight + CSP while blocking remote, wasm, hardcoded mf-asset://, cross-session & redirects", async () => {
    const localStage = makeComp("local-fetch-ok", {
      "data.json": JSON.stringify({ title: "Motion", count: 42 }),
      "anim/scene.json": JSON.stringify({ v: "5.13.0" }),
      "index.html": `<!doctype html><html><head></head><body>
        <script>
          window.__timelines = { main: {} };
          async function boot() {
            const r = await fetch("./data.json");
            const x = new XMLHttpRequest();
            x.open("GET", "./anim/scene.json");
            return r.json();
          }
        </script>
      </body></html>`,
    });

    const okPreflight = validateCompositionPreflight(localStage);
    assert.equal(okPreflight.ok, true);
    assert.equal(okPreflight.blockers.length, 0);
    assert.equal(okPreflight.warnings.some((w) => w.code === "DYNAMIC_NETWORK_API_WARNING"), false);
    assert.ok(okPreflight.checkedLocalAssets.some((p) => p.endsWith(`${path.sep}data.json`)));
    assert.ok(okPreflight.checkedLocalAssets.some((p) => p.endsWith(`${path.sep}anim${path.sep}scene.json`)));

    // Protocol & CSP verification for active session fetch
    const sid = "sess-active-9a";
    const origin = `mf-asset://${sid}`;
    const entryResp = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${origin}/index.html`, initiatorOrigin: undefined },
      sid,
      localStage,
      "/index.html"
    );
    assert.equal(entryResp.status, 200);
    const csp = entryResp.headers.get("Content-Security-Policy") ?? "";
    assert.ok(csp.includes(`connect-src ${origin}`), `CSP must allow same-session connect-src: ${csp}`);
    assert.equal(csp.includes("'unsafe-eval'"), false);
    await entryResp.arrayBuffer();

    const jsonResp = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${origin}/data.json`, initiatorOrigin: origin },
      sid,
      localStage,
      "/index.html"
    );
    assert.equal(jsonResp.status, 200);
    assert.equal(jsonResp.headers.get("Content-Type"), "application/json; charset=utf-8");
    const jsonData = await jsonResp.json();
    assert.equal(jsonData.count, 42);

    // Cross-session JSON fetch blocked
    const crossResp = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${origin}/data.json`, initiatorOrigin: "mf-asset://sess-other" },
      sid,
      localStage,
      "/index.html"
    );
    assert.equal(crossResp.status, 403);
    assert.equal(evaluateNetworkRequestPolicy("mf-asset://sess-other/data.json", "xhr", sid, "/index.html").allow, false);

    // Redirect attack blocked
    assert.equal(evaluateRedirectPolicy("https://evil.example/data.json", sid).allow, false);
    assert.equal(evaluateRedirectPolicy("mf-asset://sess-other/data.json", sid).allow, false);
    assert.equal(evaluateRedirectPolicy(`${origin}/data.json`, sid).allow, true);

    // Export CSP strips author-weakened CSP meta and enforces connect-src 'self' without 'unsafe-eval'
    assert.ok(EXPORT_RUNTIME_CSP_META.includes("connect-src 'self'"));
    assert.equal(EXPORT_RUNTIME_CSP_META.includes("'unsafe-eval'"), false);
    const weakenedHtml = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'; connect-src *"></head><body></body></html>`;
    const hardened = enforceExportRuntimeCspInHtml(weakenedHtml);
    assert.equal(hardened.includes("default-src *"), false);
    assert.ok(hardened.includes(EXPORT_RUNTIME_CSP_META));

    // Custom CSP meta in composition emits AUTHOR_CSP_META_OVERRIDDEN warning and Preview strips conflicting meta + enforces strict header
    const customCspStage = makeComp("custom-author-csp", {
      "index.html": `<!doctype html><html><head>
        <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'; connect-src https://evil.example">
      </head><body><script>window.__timelines={main:{}}</script></body></html>`,
    });
    const customCspPreflight = validateCompositionPreflight(customCspStage);
    assert.equal(customCspPreflight.ok, true);
    assert.equal(customCspPreflight.dependencyScan?.authorCspMetaDetected, true);
    const cspWarn = customCspPreflight.warnings.find((w) => w.code === "AUTHOR_CSP_META_OVERRIDDEN");
    assert.ok(cspWarn, "Custom <meta Content-Security-Policy> must emit visible AUTHOR_CSP_META_OVERRIDDEN warning");

    const customCspOrigin = `mf-asset://sess-csp-override`;
    const servedEntryResp = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${customCspOrigin}/index.html`, initiatorOrigin: undefined },
      "sess-csp-override",
      customCspStage,
      "/index.html"
    );
    assert.equal(servedEntryResp.status, 200);
    const servedCspHeader = servedEntryResp.headers.get("Content-Security-Policy") ?? "";
    assert.equal(servedCspHeader.includes("'unsafe-eval'"), false);
    assert.ok(servedCspHeader.includes(`connect-src ${customCspOrigin}`));
    const servedHtmlBody = await servedEntryResp.text();
    assert.equal(servedHtmlBody.includes("https://evil.example"), false, "Conflicting author CSP meta must be stripped in Preview");
    assert.equal(servedHtmlBody.includes("Content-Security-Policy"), false);

    // Remote fetch, WebSocket, corrupt/blob wasm, and hardcoded mf-asset:// must be blocked in preflight
    const badStage = makeComp("bad-remote-wasm", {
      "corrupt.wasm": "NOT_WASM",
      "index.html": `<!doctype html><html><body>
        <script>
          window.__timelines = { main: {} };
          fetch("https://api.example.com/live.json");
          new WebSocket("wss://stream.example.com");
          fetch("./corrupt.wasm");
          fetch("blob:https://example.com/engine.wasm");
          fetch("mf-asset://abc/data.json");
        </script>
      </body></html>`,
    });
    const badPreflight = validateCompositionPreflight(badStage, { rejectDynamicNetworkHints: true });
    assert.equal(badPreflight.ok, false);
    assert.ok((badPreflight.dependencyScan?.remoteApiCount ?? 0) >= 2);
    assert.ok(badPreflight.blockers.some((b) => b.code === "EXTERNAL_NETWORK_DISALLOWED"));
    assert.ok(badPreflight.blockers.some((b) => b.code === "INVALID_WASM_BINARY"));
    assert.ok(badPreflight.blockers.some((b) => b.code === "UNSUPPORTED_BLOB_WASM"));
    assert.ok(badPreflight.blockers.some((b) => b.code === "HARDCODED_MF_ASSET_DISALLOWED"));
    assert.ok(buildPreviewEntryCsp(origin).includes(`connect-src ${origin}`));
  });

  it("PixiJS ESM Compatibility Guard: detects pixi.min.mjs / importmap ESM cleanly as unsupported without breaking UMD", () => {
    const esmCdn = makeComp("pixi-esm-cdn", {
      "index.html": `<!doctype html><html><head>
        <script type="importmap">{"imports":{"pixi.js":"https://cdn.jsdelivr.net/npm/pixi.js@8.23.0/dist/pixi.min.mjs"}}</script>
      </head><body><script type="module">import * as PIXI from "pixi.js"; window.__timelines={main:{}}</script></body></html>`,
    });
    const scanEsm = scanCompositionDependencies(esmCdn);
    assert.equal(scanEsm.hasUnsupportedPixiEsm, true);
    const pixiEsmFinding = scanEsm.findings.find((f) => f.packageName === "pixi.js");
    assert.equal(pixiEsmFinding?.canResolveViaCatalog, false);
    assert.equal(pixiEsmFinding?.isCspHazard, true);
    assert.ok(scanEsm.warnings.some((w) => w.code === "CSP_EVAL_DISALLOWED"));

    const umdCdn = makeComp("pixi-umd-ok", {
      "index.html": `<!doctype html><html><head>
        <script src="https://cdn.jsdelivr.net/npm/pixi.js@8.23.0/dist/pixi.min.js"></script>
      </head><body><script>window.__timelines={main:{}}</script></body></html>`,
    });
    const scanUmd = scanCompositionDependencies(umdCdn);
    assert.equal(scanUmd.hasUnsupportedPixiEsm, false);
    const pixiUmdFinding = scanUmd.findings.find((f) => f.packageName === "pixi.js");
    assert.equal(pixiUmdFinding?.classification, "resolvable_bundled");
    assert.equal(pixiUmdFinding?.canResolveViaCatalog, true);
  });

  it("Phase 10B: allows Dedicated Local File Workers (.js classic & .mjs module) with local helpers/fetch while rejecting SharedWorker, ServiceWorker, blob:, and nested workers", () => {
    const okWorkerComp = makeComp("phase10b-worker-allow", {
      "assets/data.json": JSON.stringify({ step: 12 }),
      "assets/classic-helper.js": "self.HELPER_OK = true;",
      "assets/mod-helper.mjs": "export const factor = 3;",
      "assets/classic-worker.js": `
        importScripts("./classic-helper.js");
        self.onmessage = async () => {
          const r = await fetch("./data.json");
          self.postMessage(await r.json());
        };
      `,
      "assets/module-worker.mjs": `
        import { factor } from "./mod-helper.mjs";
        self.onmessage = (e) => self.postMessage(e.data * factor);
      `,
      "index.html": `<!doctype html><html><body>
        <script>
          window.__timelines = { main: {} };
          const w1 = new Worker("./assets/classic-worker.js");
          const w2 = new Worker("./assets/module-worker.mjs", { type: "module" });
        </script>
      </body></html>`,
    });

    const okPreflight = validateCompositionPreflight(okWorkerComp);
    assert.equal(okPreflight.ok, true);
    assert.equal(okPreflight.blockers.length, 0);
    assert.ok(okPreflight.dependencyScan?.localModuleDependencies.includes("assets/classic-worker.js"));
    assert.ok(okPreflight.dependencyScan?.localModuleDependencies.includes("assets/classic-helper.js"));
    assert.ok(okPreflight.dependencyScan?.localModuleDependencies.includes("assets/module-worker.mjs"));
    assert.ok(okPreflight.dependencyScan?.localModuleDependencies.includes("assets/mod-helper.mjs"));
    assert.ok(okPreflight.dependencyScan?.localFetchTargets.includes("assets/data.json"));

    // Reject SharedWorker (direct + window property + bracket bypass)
    const badShared = makeComp("phase10b-shared-reject", {
      "assets/s.js": "onconnect = () => {};",
      "index.html": `<!doctype html><html><body><script>
        window.__timelines = { main: {} };
        const a = new SharedWorker("./assets/s.js");
        const b = globalThis.SharedWorker;
        const c = window["SharedWorker"];
      </script></body></html>`,
    });
    const sharedRes = validateCompositionPreflight(badShared);
    assert.equal(sharedRes.ok, false);
    assert.ok(sharedRes.blockers.some((b) => b.code === "UNSUPPORTED_SHARED_WORKER"));

    // Reject ServiceWorker
    const badSw = makeComp("phase10b-sw-reject", {
      "assets/sw.js": "// sw",
      "index.html": `<!doctype html><html><body><script>
        window.__timelines = { main: {} };
        navigator.serviceWorker.register("./assets/sw.js");
        const swc = navigator["serviceWorker"];
      </script></body></html>`,
    });
    const swRes = validateCompositionPreflight(badSw);
    assert.equal(swRes.ok, false);
    assert.ok(swRes.blockers.some((b) => b.code === "UNSUPPORTED_SERVICE_WORKER"));

    // Reject blob:, data:, dynamic, external, .cjs worker, and nested worker
    const badVariants = makeComp("phase10b-bad-variants", {
      "assets/nest-target.js": "self.postMessage(1);",
      "assets/outer-worker.js": `new Worker("./nest-target.js"); importScripts(dynamicVar);`,
      "assets/legacy.cjs": "module.exports = {};",
      "index.html": `<!doctype html><html><body><script>
        window.__timelines = { main: {} };
        new Worker("blob:https://example.com/123");
        new Worker("data:application/javascript,postMessage(1)");
        new Worker(URL.createObjectURL(new Blob(["postMessage(1)"])));
        new Worker("https://evil.example/w.js");
        new Worker("./assets/legacy.cjs");
        new Worker("./assets/outer-worker.js");
      </script></body></html>`,
    });
    const varRes = validateCompositionPreflight(badVariants);
    assert.equal(varRes.ok, false);
    assert.ok(varRes.blockers.some((b) => b.code === "UNSUPPORTED_BLOB_WORKER"));
    assert.ok(varRes.blockers.some((b) => b.code === "UNRESOLVED_DYNAMIC_WORKER"));
    assert.ok(varRes.blockers.some((b) => b.code === "EXTERNAL_NETWORK_DISALLOWED"));
    assert.ok(varRes.blockers.some((b) => b.code === "UNSAFE_ASSET_PATH"));
  });
});
