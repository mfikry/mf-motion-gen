import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectReferencedRelativePaths,
  validateCompositionPreflight,
} from "../../dist/main/validation/hostPreflightValidator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

describe("Host-Side Preflight Validator", () => {
  let rootTmp;

  before(() => {
    const tmpParent = path.join(repoRoot, "tmp");
    fs.mkdirSync(tmpParent, { recursive: true });
    rootTmp = fs.mkdtempSync(path.join(tmpParent, "unit-preflight-"));
  });

  after(() => {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  function makeStage(name, files) {
    const dir = path.join(rootTmp, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    return dir;
  }

  it("passes valid offline-first composition with local JS, image, CSS, and local @font-face", () => {
    const stage = makeStage("valid-offline", {
      "assets/gsap.min.js": "// gsap stub",
      "assets/logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
      "styles/main.css": "@font-face { font-family: 'LocalSans'; src: url('../fonts/local.woff2'); }",
      "fonts/local.woff2": "wOF2-stub",
      "index.html": `<!doctype html><html><head>
        <link rel="stylesheet" href="./styles/main.css">
        <script src="./assets/gsap.min.js"></script>
      </head><body>
        <img src="./assets/logo.svg">
        <script>window.__timelines = { main: {} };</script>
      </body></html>`,
    });

    const res = validateCompositionPreflight(stage);
    assert.equal(res.ok, true);
    assert.equal(res.blockers.length, 0);
    assert.equal(res.checkedStylesheets.length, 1);
    assert.ok(res.checkedLocalAssets.length >= 4);
  });

  it("blocks missing local image asset before Producer runs", () => {
    const stage = makeStage("missing-img", {
      "assets/gsap.min.js": "// gsap stub",
      "index.html": `<!doctype html><html><head><script src="./assets/gsap.min.js"></script></head>
        <body><img src="./assets/does-not-exist.png"><script>window.__timelines={main:{}}</script></body></html>`,
    });

    const res = validateCompositionPreflight(stage);
    assert.equal(res.ok, false);
    assert.ok(res.blockers.some((b) => b.code === "MISSING_LOCAL_ASSET"));
  });

  it("blocks external Google Fonts link and CSS @import", () => {
    const stage = makeStage("external-font", {
      "assets/gsap.min.js": "// gsap stub",
      "index.html": `<!doctype html><html><head>
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter&display=swap">
        <style>@import url("https://fonts.googleapis.com/css2?family=Roboto");</style>
        <script src="./assets/gsap.min.js"></script>
      </head><body><script>window.__timelines={main:{}}</script></body></html>`,
    });

    const res = validateCompositionPreflight(stage);
    assert.equal(res.ok, false);
    const fontBlockers = res.blockers.filter((b) => b.code === "EXTERNAL_FONT_DISALLOWED");
    assert.equal(fontBlockers.length, 2);
  });

  it("blocks external CDN scripts and images", () => {
    const stage = makeStage("external-network", {
      "index.html": `<!doctype html><html><head>
        <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
      </head><body><img src="https://example.com/bg.jpg"></body></html>`,
    });

    const res = validateCompositionPreflight(stage);
    assert.equal(res.ok, false);
    assert.equal(
      res.blockers.filter((b) => b.code === "EXTERNAL_NETWORK_DISALLOWED").length,
      2
    );
  });

  it("blocks missing local @font-face font file with MISSING_CSS_FONT", () => {
    const stage = makeStage("missing-font-file", {
      "styles/app.css": `@font-face { font-family: 'X'; src: url('../fonts/missing.woff2'); }`,
      "index.html": `<!doctype html><html><head><link rel="stylesheet" href="./styles/app.css"></head>
        <body><script>window.__timelines={main:{}}</script></body></html>`,
    });

    const res = validateCompositionPreflight(stage);
    assert.equal(res.ok, false);
    assert.ok(res.blockers.some((b) => b.code === "MISSING_CSS_FONT"));
  });

  it("rejects path traversal and Windows Alternate Data Stream colons", () => {
    const stage = makeStage("unsafe-paths", {
      "assets/pic.png": "stub",
      "index.html": `<!doctype html><html><body>
        <img src="../../secret.png">
        <img src="./assets/pic.png:Zone.Identifier">
        <img src="./assets/pic%3aStream.png">
        <img src="file:///C:/Windows/win.ini">
      </body></html>`,
    });

    const res = validateCompositionPreflight(stage);
    assert.equal(res.ok, false);
    assert.ok(res.blockers.some((b) => b.code === "UNSAFE_ASSET_PATH"));
    assert.ok(res.blockers.filter((b) => b.code === "WINDOWS_ADS_REJECTED").length >= 2);
  });

  it("rejects symbolic link and Windows NTFS junction escapes", () => {
    const outsideDir = makeStage("outside-secret-dir", {
      "secret.png": "secret-data",
    });
    const stage = makeStage("symlink-escape-stage", {
      "assets/safe.txt": "ok",
      "index.html": `<!doctype html><html><body>
        <img src="./assets/linked-dir/secret.png">
        <script>window.__timelines={main:{}}</script>
      </body></html>`,
    });

    const junctionPath = path.join(stage, "assets", "linked-dir");
    fs.symlinkSync(outsideDir, junctionPath, "junction");

    const res = validateCompositionPreflight(stage);
    assert.equal(res.ok, false);
    assert.ok(res.blockers.some((b) => b.code === "ASSET_SYMLINK_ESCAPE"));

    // Also test direct file symlink if host OS permits
    const stageFileLink = makeStage("file-symlink-stage", {
      "index.html": `<!doctype html><html><body>
        <img src="./secret-link.png">
        <script>window.__timelines={main:{}}</script>
      </body></html>`,
    });
    try {
      fs.symlinkSync(path.join(outsideDir, "secret.png"), path.join(stageFileLink, "secret-link.png"), "file");
      const resFile = validateCompositionPreflight(stageFileLink);
      assert.equal(resFile.ok, false);
      assert.ok(resFile.blockers.some((b) => b.code === "ASSET_SYMLINK_ESCAPE"));
    } catch {
      // Unprivileged Windows accounts may disallow file symlinks without Developer Mode; junction test above always runs.
    }
  });

  it("collects Dedicated Worker modules + local fetch deps in collectReferencedRelativePaths and rejects disallowed workers at host preflight", () => {
    const okStage = makeStage("worker-stage-ok", {
      "assets/worker-helper.mjs": "export const val = 7;",
      "assets/worker-data.json": JSON.stringify({ n: 2 }),
      "assets/worker-mod.mjs": `import { val } from "./worker-helper.mjs"; fetch("./worker-data.json"); self.postMessage(val);`,
      "index.html": `<!doctype html><html><body>
        <script type="module">
          window.__timelines = { main: {} };
          new Worker("./assets/worker-mod.mjs", { type: "module" });
        </script>
      </body></html>`,
    });

    const okPreflight = validateCompositionPreflight(okStage);
    assert.equal(okPreflight.ok, true);
    const stagedRel = collectReferencedRelativePaths(okStage, "index.html", okPreflight);
    assert.ok(stagedRel.includes("index.html"));
    assert.ok(stagedRel.includes("assets/worker-mod.mjs"));
    assert.ok(stagedRel.includes("assets/worker-helper.mjs"));
    assert.ok(stagedRel.includes("assets/worker-data.json"));

    for (const [label, scriptSnippet, expectedCode] of [
      ["shared-worker", `new SharedWorker("./assets/worker-mod.mjs");`, "UNSUPPORTED_SHARED_WORKER"],
      ["service-worker", `navigator.serviceWorker.register("./assets/sw.js");`, "UNSUPPORTED_SERVICE_WORKER"],
      ["blob-worker", `new Worker("blob:https://local/abc");`, "UNSUPPORTED_BLOB_WORKER"],
      ["dynamic-worker", `const dyn = "./assets/worker-mod.mjs"; new Worker(dyn);`, "UNRESOLVED_DYNAMIC_WORKER"],
    ]) {
      const badStage = makeStage(`worker-reject-${label}`, {
        "assets/worker-mod.mjs": "self.postMessage(1);",
        "assets/sw.js": "// sw",
        "index.html": `<!doctype html><html><body><script>window.__timelines={main:{}}; ${scriptSnippet}</script></body></html>`,
      });
      const badRes = validateCompositionPreflight(badStage);
      assert.equal(badRes.ok, false, `Expected preflight failure for ${label}`);
      assert.ok(
        badRes.blockers.some((b) => b.code === expectedCode),
        `Expected ${expectedCode} for ${label}, got ${JSON.stringify(badRes.blockers)}`
      );
    }
  });

  it("Phase 10C: allows verified local single-threaded .wasm (main + worker) and rejects oversize/corrupt/blob/shared-memory WASM", () => {
    const validWasmBytes = Buffer.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
      0x03, 0x02, 0x01, 0x00,
      0x07, 0x08, 0x01, 0x04, 0x63, 0x61, 0x6c, 0x63, 0x00, 0x00,
      0x0a, 0x0c, 0x01, 0x0a, 0x00, 0x20, 0x00, 0x20, 0x01, 0x41, 0x0e, 0x6c, 0x6a, 0x0b,
    ]);

    const okWasmStage = makeStage("wasm-stage-ok", {
      "assets/page.wasm": validWasmBytes,
      "assets/sub/worker.wasm": validWasmBytes,
      "assets/sub/w.js": `fetch("./worker.wasm").then((r) => WebAssembly.instantiateStreaming(r));`,
      "index.html": `<!doctype html><html><body>
        <script>
          window.__timelines = { main: {} };
          fetch("./assets/page.wasm");
          new Worker("./assets/sub/w.js");
        </script>
      </body></html>`,
    });

    const okRes = validateCompositionPreflight(okWasmStage);
    assert.equal(okRes.ok, true, `Valid local WASM failed preflight: ${JSON.stringify(okRes.blockers)}`);
    assert.ok(okRes.dependencyScan?.localFetchTargets.includes("assets/page.wasm"));
    assert.ok(okRes.dependencyScan?.localFetchTargets.includes("assets/sub/worker.wasm"));
    const stagedRel = collectReferencedRelativePaths(okWasmStage, "index.html", okRes);
    assert.ok(stagedRel.includes("assets/page.wasm"));
    assert.ok(stagedRel.includes("assets/sub/worker.wasm"));
    assert.ok(stagedRel.includes("assets/sub/w.js"));

    // Oversize > 25 MB sparse WASM
    const oversizeDir = makeStage("wasm-oversize", {
      "index.html": `<!doctype html><html><body><script>window.__timelines={main:{}};fetch("./assets/huge.wasm");</script></body></html>`,
    });
    fs.mkdirSync(path.join(oversizeDir, "assets"), { recursive: true });
    const hugeFd = fs.openSync(path.join(oversizeDir, "assets", "huge.wasm"), "w");
    fs.writeSync(hugeFd, validWasmBytes);
    fs.ftruncateSync(hugeFd, 25 * 1024 * 1024 + 1);
    fs.closeSync(hugeFd);
    const oversizeRes = validateCompositionPreflight(oversizeDir);
    assert.equal(oversizeRes.ok, false);
    assert.ok(oversizeRes.blockers.some((b) => b.code === "WASM_SIZE_LIMIT_EXCEEDED"));

    // Corrupt header, data:/blob:/external WASM, and SharedArrayBuffer / shared WebAssembly.Memory
    const badHeaderDir = makeStage("wasm-bad-header", {
      "assets/bad.wasm": "NOT_WASM_HEADER",
      "index.html": `<!doctype html><html><body><script>window.__timelines={main:{}};fetch("./assets/bad.wasm");</script></body></html>`,
    });
    assert.ok(validateCompositionPreflight(badHeaderDir).blockers.some((b) => b.code === "INVALID_WASM_BINARY"));

    const dataWasmDir = makeStage("wasm-data-url", {
      "index.html": `<!doctype html><html><body><script>window.__timelines={main:{}};fetch("data:application/wasm;base64,AGFzbQEAAAA=");</script></body></html>`,
    });
    assert.ok(validateCompositionPreflight(dataWasmDir).blockers.some((b) => b.code === "UNSUPPORTED_BLOB_WASM"));

    const extWasmDir = makeStage("wasm-external-url", {
      "index.html": `<!doctype html><html><body><script>window.__timelines={main:{}};fetch("https://cdn.example/mod.wasm");</script></body></html>`,
    });
    assert.ok(validateCompositionPreflight(extWasmDir).blockers.some((b) => b.code === "EXTERNAL_NETWORK_DISALLOWED"));

    const sharedMemDir = makeStage("wasm-shared-mem", {
      "index.html": `<!doctype html><html><body><script>
        window.__timelines={main:{}};
        const m = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
        const s = typeof SharedArrayBuffer;
        Atomics.wait;
      </script></body></html>`,
    });
    const sharedRes = validateCompositionPreflight(sharedMemDir);
    assert.equal(sharedRes.ok, false);
    assert.ok(sharedRes.blockers.filter((b) => b.code === "UNSUPPORTED_WASM_SHARED_MEMORY").length >= 2);

    // Dynamic concatenation suffix `prefix + "/model.wasm"` must NOT falsely trigger UNSAFE_ASSET_PATH,
    // whereas static `"https://cdn.example" + "/mod.wasm"` still blocks as EXTERNAL_NETWORK_DISALLOWED.
    const dynConcatDir = makeStage("wasm-dyn-concat", {
      "index.html": `<!doctype html><html><body><script>window.__timelines={main:{}};function load(prefix){return fetch(prefix + "/model.wasm");}</script></body></html>`,
    });
    const dynConcatRes = validateCompositionPreflight(dynConcatDir);
    assert.equal(dynConcatRes.ok, true, `Unexpected blockers: ${JSON.stringify(dynConcatRes.blockers)}`);
    assert.ok(dynConcatRes.warnings.some((w) => w.code === "DYNAMIC_NETWORK_API_WARNING"));

    const staticConcatExtDir = makeStage("wasm-static-concat-ext", {
      "index.html": `<!doctype html><html><body><script>window.__timelines={main:{}};const u = "https://cdn.example" + "/mod.wasm";</script></body></html>`,
    });
    assert.ok(validateCompositionPreflight(staticConcatExtDir).blockers.some((b) => b.code === "EXTERNAL_NETWORK_DISALLOWED"));
  });
});
