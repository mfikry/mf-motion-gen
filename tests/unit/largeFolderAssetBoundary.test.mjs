import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectReferencedRelativePaths,
  validateCompositionPreflight,
} from "../../dist/main/validation/hostPreflightValidator.js";
import { buildLocalAssetTreeWithMetrics } from "../../dist/main/import/projectImporter.js";
import { computeCompositionSourceContentSha256 } from "../../dist/main/verification/compositionParityVerifier.js";
import { RenderLogStore } from "../../dist/main/logging/renderLogStore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

function createCoreAssets(rootDir) {
  const files = {
    "index.html": `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="./styles/theme.css" />
  <script src="./scripts/helper.js"></script>
</head>
<body>
  <div data-composition-id="main" data-start="0" data-duration="1" data-width="640" data-height="360" data-fps="30">
    <img src="./assets/nested/logo.svg" />
    <div data-composition-src="./sub/scene.html"></div>
  </div>
  <script>
    fetch("./assets/data.json");
    window.__timelines = { main: { duration: () => 1, seek: () => {} } };
  </script>
</body>
</html>`,
    "styles/theme.css": `@font-face { font-family: 'LocalTest'; src: url('../fonts/custom.woff2'); }`,
    "fonts/custom.woff2": "wOF2-dummy",
    "scripts/helper.js": `window.__helper = true;`,
    "assets/nested/logo.svg": `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>`,
    "assets/data.json": `{"ok":true}`,
    "sub/scene.html": `<!doctype html><html><body>sub</body></html>`,
    ".mf-deps/deps.lock.json": `{"schemaVersion":1,"dependencies":[]}`,
    ".mf-deps/pkg/index.js": `window.__dep = 1;`,
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, "utf8");
  }
}

describe("Large Source Folder & Local Asset Ownership Boundary", () => {
  let rootTmp;

  before(() => {
    const tmpParent = path.join(repoRoot, "tmp");
    fs.mkdirSync(tmpParent, { recursive: true });
    rootTmp = fs.mkdtempSync(path.join(tmpParent, "unit-large-boundary-"));
  });

  after(() => {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  it("collectReferencedRelativePaths returns only HTML + referenced assets + .mf-deps and excludes unreferenced files", () => {
    const dir = path.join(rootTmp, "selective-collect");
    createCoreAssets(dir);

    // Populate unreferenced junk inside normal folders and excluded folders
    for (const rel of [
      "unused_big_video.bin",
      "other_draft.html",
      "images/unused.png",
      ".git/objects/pack/pack-1.pack",
      "node_modules/some-pkg/index.js",
      ".cache/thumb.jpg",
    ]) {
      const p = path.join(dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, "unreferenced", "utf8");
    }

    const preflight = validateCompositionPreflight(dir, { entryFile: "index.html" });
    assert.equal(preflight.ok, true);
    assert.ok(preflight.assetMetrics);
    assert.equal(preflight.assetMetrics.lastCompletedStage, "preflight");

    const collected = collectReferencedRelativePaths(dir, "index.html", preflight).sort();
    assert.deepEqual(collected, [
      ".mf-deps/deps.lock.json",
      ".mf-deps/pkg/index.js",
      "assets/data.json",
      "assets/nested/logo.svg",
      "fonts/custom.woff2",
      "index.html",
      "scripts/helper.js",
      "styles/theme.css",
      "sub/scene.html",
    ]);
    assert.equal(preflight.assetMetrics.scannedFileCount, 7); // entry + 5 local assets + 1 stylesheet (deps live in .mf-deps)
  });

  it("buildLocalAssetTreeWithMetrics bounds traversal, marks ignored summary, and NEVER drops referenced assets in excluded/deep dirs", () => {
    const dir = path.join(rootTmp, "bounded-tree");
    fs.mkdirSync(dir, { recursive: true });

    // Intentionally place valid HTML assets inside an excluded folder name AND deeper than default maxDepth
    const deepRel = "a/b/c/d/e/f/g/h/deep-asset.svg";
    const exclRefRel = "dist/critical-widget.js";
    fs.mkdirSync(path.dirname(path.join(dir, deepRel)), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(dir, exclRefRel)), { recursive: true });
    fs.writeFileSync(path.join(dir, deepRel), "<svg xmlns='http://www.w3.org/2000/svg'/>", "utf8");
    fs.writeFileSync(path.join(dir, exclRefRel), "window.__widget = 1;", "utf8");
    fs.writeFileSync(
      path.join(dir, "index.html"),
      `<!doctype html><html><head><script src="./${exclRefRel}"></script></head><body><img src="./${deepRel}"/><script>window.__timelines={main:{duration:()=>1,seek:()=>{}}};</script></body></html>`,
      "utf8"
    );

    // Add unreferenced clutter inside excluded directories and >40 sibling files
    for (const rel of [
      "dist/unreferenced-bundle.js",
      "node_modules/pkg-x/index.js",
      ".git/HEAD",
      ".cache/cache.db",
    ]) {
      const p = path.join(dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, "noise", "utf8");
    }
    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(path.join(dir, `extra_unreferenced_${i}.txt`), "x", "utf8");
    }

    const preflight = validateCompositionPreflight(dir, { entryFile: "index.html" });
    assert.equal(preflight.ok, true);

    const { nodes, metrics } = buildLocalAssetTreeWithMetrics(dir, "index.html", preflight, undefined, {
      sourceMode: "original_file",
      maxDepth: 3,
      maxEntries: 15,
    });

    const flatten = (arr) => {
      const out = [];
      for (const n of arr) {
        out.push(n);
        if (n.children) out.push(...flatten(n.children));
      }
      return out;
    };
    const flat = flatten(nodes);
    assert.ok(flat.some((n) => n.relativePath === exclRefRel && n.validationStatus === "verified"), "Referenced file inside dist/ MUST remain visible & verified");
    assert.ok(flat.some((n) => n.relativePath === deepRel && n.validationStatus === "verified"), "Deep referenced asset beyond maxDepth MUST remain visible & verified");
    assert.ok(!flat.some((n) => n.relativePath === "dist/unreferenced-bundle.js"), "Unreferenced sibling in dist/ should be skipped");
    assert.ok(flat.some((n) => n.validationStatus === "ignored"), "Tree MUST include explicit ignored diagnostic summary node");
    assert.ok(metrics.ignoredDirectoryCount >= 2, "Must count ignored excluded directories");
    assert.equal(metrics.truncatedByLimit, true);
  });

  it("computeCompositionSourceContentSha256 matches identically between Minimal Folder A and Polluted Folder B in original_file mode", () => {
    const dirA = path.join(rootTmp, "parity-a");
    const dirB = path.join(rootTmp, "parity-b");
    createCoreAssets(dirA);
    createCoreAssets(dirB);

    // Add 350 unreferenced files across nested/excluded dirs only in Folder B
    for (let d = 0; d < 5; d++) {
      const sub = path.join(dirB, `junk_bucket_${d}`, ".git", "objects");
      fs.mkdirSync(sub, { recursive: true });
      for (let f = 0; f < 70; f++) {
        fs.writeFileSync(path.join(sub, `blob_${f}.dat`), `unused-${d}-${f}`, "utf8");
      }
    }

    const preA = validateCompositionPreflight(dirA, { entryFile: "index.html" });
    const preB = validateCompositionPreflight(dirB, { entryFile: "index.html" });
    const shaA = computeCompositionSourceContentSha256(dirA, {
      sourceMode: "original_file",
      entryFile: "index.html",
      preflight: preA,
    });
    const shaB = computeCompositionSourceContentSha256(dirB, {
      sourceMode: "original_file",
      entryFile: "index.html",
      preflight: preB,
    });
    assert.equal(shaA, shaB, "original_file parity SHA MUST ignore unrelated files in Folder B");

    // Modifying a referenced asset MUST still invalidate parity hash immediately
    fs.writeFileSync(path.join(dirB, "assets", "data.json"), `{"ok":false}`, "utf8");
    const shaBModified = computeCompositionSourceContentSha256(dirB, {
      sourceMode: "original_file",
      entryFile: "index.html",
      preflight: preB,
    });
    assert.notEqual(shaBModified, shaA, "Editing referenced JSON asset MUST change parity SHA");
  });

  it("RenderLogStore persists preflight and worker staging assetMetrics accurately", () => {
    const store = new RenderLogStore();
    store.ensureJob({
      jobId: "job-metrics-1",
      sessionId: "sess-1",
      title: "large-folder.html",
      format: "mp4",
      fps: { num: 30, den: 1 },
    });
    store.updateStatus("job-metrics-1", "rendering");
    store.recordPreflight("job-metrics-1", {
      ok: true,
      stageDir: "F:\\junk",
      entryPath: "F:\\junk\\index.html",
      blockers: [],
      warnings: [],
      checkedLocalAssets: ["a", "b", "c", "d"],
      checkedStylesheets: [],
      externalReferences: [],
      elapsedMs: 11,
      assetMetrics: {
        sourceDirSizeBytesEstimate: null,
        discoveredFileCount: 180,
        referencedAssetCount: 4,
        scannedFileCount: 5,
        hashedFileCount: 5,
        stagedFileCount: 0,
        totalStagedBytes: 0,
        ignoredDirectoryCount: 3,
        ignoredFileCount: 20,
        scanDurationMs: 11,
        hashDurationMs: 5,
        stagingDurationMs: 0,
        largestProcessedAssetBytes: 1200,
        largestProcessedAssetRelPath: "index.html",
        lastCompletedStage: "preflight",
      },
    });
    store.recordWorkerDiagnostics({
      jobId: "job-metrics-1",
      workerPid: 12345,
      workerExitCode: 0,
      stderrTail: null,
      ffmpegStderrTail: null,
      failureReason: null,
      cancellationReason: null,
      watchdogReason: null,
      cleanupActionCount: 0,
      survivingOrphans: 0,
      wallMs: 1200,
      framesRendered: 30,
      totalFrames: 30,
      assetMetrics: {
        sourceDirSizeBytesEstimate: null,
        discoveredFileCount: 5,
        referencedAssetCount: 4,
        scannedFileCount: 5,
        hashedFileCount: 0,
        stagedFileCount: 5,
        totalStagedBytes: 2450,
        ignoredDirectoryCount: 0,
        ignoredFileCount: 0,
        scanDurationMs: 0,
        hashDurationMs: 0,
        stagingDurationMs: 14,
        largestProcessedAssetBytes: 1200,
        largestProcessedAssetRelPath: "index.html",
        lastCompletedStage: "finalizing",
      },
    });
    store.updateStatus("job-metrics-1", "complete");

    const log = store.getJobLog("job-metrics-1");
    assert.ok(log);
    assert.equal(log.assetMetrics?.stagedFileCount, 5);
    assert.equal(log.assetMetrics?.totalStagedBytes, 2450);
    // Preserves preflight discovery & ignored metrics even after worker finishes staging
    assert.equal(log.assetMetrics?.ignoredDirectoryCount, 3);
    assert.equal(log.assetMetrics?.ignoredFileCount, 20);
    assert.equal(log.assetMetrics?.hashedFileCount, 5);
    assert.equal(log.assetMetrics?.lastCompletedStage, "finalizing");
    assert.ok(log.entries.some((e) => e.event === "asset_staging_summary"));
  });
});
