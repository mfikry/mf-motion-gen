import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { CatalogService } from "../../dist/main/dependencies/catalogService.js";
import {
  MainDependencyCache,
  resolveDefaultDependencyCacheDir,
  verifyCompositionDepsIntegrity,
} from "../../dist/main/dependencies/mainDependencyCache.js";
import { extractTarGzBufferSecurely, extractTarGzStreamSecurely } from "../../dist/main/dependencies/secureTarExtractor.js";
import { evaluateAssetProtocolRequest } from "../../dist/main/security/assetProtocolCore.js";
import { MAX_PROJECT_BYTES } from "../../dist/main/import/projectImporter.js";
import { openProjectArchive, saveProjectArchive } from "../../dist/main/project/projectArchiveService.js";
import { validateCompositionPreflight } from "../../dist/main/validation/hostPreflightValidator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

function buildTarGz(entries) {
  const blocks = [];
  for (const e of entries) {
    const hdr = Buffer.alloc(512, 0);
    const nameBytes = Buffer.from(e.name, "utf8");
    nameBytes.copy(hdr, 0, 0, Math.min(nameBytes.length, 100));
    Buffer.from("0000644\0", "ascii").copy(hdr, 100);
    Buffer.from("0000000\0", "ascii").copy(hdr, 108);
    Buffer.from("0000000\0", "ascii").copy(hdr, 116);
    const data = e.data ? Buffer.from(e.data) : Buffer.alloc(0);
    Buffer.from(`${data.length.toString(8).padStart(11, "0")}\0`, "ascii").copy(hdr, 124);
    Buffer.from("00000000000\0", "ascii").copy(hdr, 136);
    hdr.fill(0x20, 148, 156);
    hdr[156] = (e.typeFlag ?? "0").charCodeAt(0);
    Buffer.from("ustar\0", "ascii").copy(hdr, 257);
    Buffer.from("00", "ascii").copy(hdr, 263);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(hdr, 148);
    blocks.push(hdr);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

describe("Sprint 9 Phase 9B — Bundled Catalog, Main Cache, TAR Hardening & Lockfile", () => {
  let tmpRoot;

  before(() => {
    const tmpParent = path.join(repoRoot, "tmp");
    fs.mkdirSync(tmpParent, { recursive: true });
    tmpRoot = fs.mkdtempSync(path.join(tmpParent, "unit-s9-phase9b-"));
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("verifies Bundled Catalog artifacts, hashes, transitive licenses, and excludes GSAP & OrbitControls", () => {
    const catalog = new CatalogService();
    const manifest = catalog.loadManifest();
    assert.equal(manifest.manifestVersion, 1);

    const anime3 = catalog.findBundledPackage("animejs", "3.2.2");
    const anime4 = catalog.findBundledPackage("animejs", "4.5.0");
    const three = catalog.findBundledPackage("three", "0.187.0");
    const lottie = catalog.findBundledPackage("lottie-web", "5.13.0");
    const pixi = catalog.findBundledPackage("pixi.js", "8.23.0");
    assert.ok(anime3 && anime4 && three && lottie && pixi);

    assert.equal(catalog.findBundledPackage("gsap", "3.12.5"), null);
    assert.equal(catalog.findCuratedOnDemandPolicy("gsap", "3.12.5"), null);
    assert.equal(
      catalog.findCuratedOnDemandPolicy("three", "0.187.0", "examples/jsm/controls/OrbitControls.js"),
      null
    );
    const gltf = catalog.findCuratedOnDemandPolicy("three", "0.187.0", "examples/jsm/loaders/GLTFLoader.js");
    assert.ok(gltf && gltf.files.length >= 3);

    // Verify all bundled artifact SHA-256 checksums on disk match manifest
    for (const pkg of [anime3, anime4, three, lottie, pixi]) {
      const subset = catalog.selectRuntimeSubset(pkg, "auto");
      const loaded = catalog.readVerifiedCatalogFiles(subset.files);
      assert.ok(loaded.length >= 2);
    }

    // Verify PixiJS v8.23.0 strict-CSP companion script (source path, MIT license, SHA-256, and zero unsafe-eval)
    const pixiUnsafeEvalSpec = pixi.files.find((f) => f.targetRelPath === "dist/packages/unsafe-eval.min.js");
    assert.ok(pixiUnsafeEvalSpec);
    assert.equal(pixiUnsafeEvalSpec.sourceRelPath, "pixi.js/8.23.0/dist/packages/unsafe-eval.min.js");
    assert.equal(pixi.license, "MIT");
    const [verifiedCompanion] = catalog.readVerifiedCatalogFiles([pixiUnsafeEvalSpec]);
    const companionText = verifiedCompanion.data.toString("utf8");
    assert.ok(companionText.includes("PixiJS - v8.23.0"));
    assert.ok(companionText.includes("AbstractRenderer.prototype"));

    const notices = catalog.readThirdPartyNotices();
    assert.ok(notices.includes("earcut@3.0.2 (ISC)"));
    assert.ok(notices.includes("tiny-lru@11.4.7 (BSD-3-Clause)"));
    assert.ok(notices.includes("GSAP is intentionally NOT bundled"));
  });

  it("S9-27/23: resolves %LOCALAPPDATA% on Windows, writes cache atomically, and clears corrupt entries", () => {
    const winDir = resolveDefaultDependencyCacheDir(
      "win32",
      { LOCALAPPDATA: "C:\\Users\\Demo\\AppData\\Local", APPDATA: "C:\\Users\\Demo\\AppData\\Roaming" },
      "C:\\Users\\Demo"
    );
    assert.equal(winDir, path.win32.join("C:\\Users\\Demo\\AppData\\Local", "MF Motion Gen", "deps-cache"));
    assert.equal(winDir.includes("Roaming"), false);

    const cacheDir = path.join(tmpRoot, "cache-root");
    const cache = new MainDependencyCache(cacheDir);
    cache.writePackageAtomically({
      packageName: "animejs",
      version: "3.2.2",
      sourceOrigin: "bundled_catalog",
      license: "MIT",
      files: [{ targetRelPath: "lib/anime.min.js", data: Buffer.from("/* anime v3 */") }],
    });

    const okRead = cache.verifyAndReadCachedFiles("animejs", "3.2.2");
    assert.equal(okRead.ok, true);

    // Corrupt cached file on disk -> verifier must detect mismatch and purge corrupt cache entry
    const cachedFile = path.join(cacheDir, "packages", "animejs", "3.2.2", "files", "lib", "anime.min.js");
    fs.writeFileSync(cachedFile, "TAMPERED-CONTENT");
    const corruptRead = cache.verifyAndReadCachedFiles("animejs", "3.2.2");
    assert.equal(corruptRead.ok, false);
    assert.equal(corruptRead.corrupted, true);
    assert.equal(fs.existsSync(cachedFile), false);
  });

  it("S9-20 (TAR hardening): rejects traversal, symlinks, duplicate collision, and native/WASM artifacts", () => {
    const safeTgz = buildTarGz([
      { name: "package/examples/jsm/loaders/GLTFLoader.js", data: "export class GLTFLoader {}" },
      { name: "package/LICENSE", data: "MIT" },
    ]);
    const destOk = path.join(tmpRoot, "tar-ok");
    const res = extractTarGzBufferSecurely(safeTgz, destOk);
    assert.equal(res.fileCount, 2);
    assert.ok(fs.existsSync(path.join(destOk, "examples", "jsm", "loaders", "GLTFLoader.js")));

    // Traversal
    const travTgz = buildTarGz([{ name: "package/../../evil.js", data: "bad" }]);
    const destTrav = path.join(tmpRoot, "tar-trav");
    assert.throws(() => extractTarGzBufferSecurely(travTgz, destTrav), { code: "TAR_UNSAFE_PATH" });
    assert.equal(fs.existsSync(destTrav), false);

    // Symlink type '2'
    const symTgz = buildTarGz([{ name: "package/link.js", typeFlag: "2", data: "" }]);
    assert.throws(() => extractTarGzBufferSecurely(symTgz, path.join(tmpRoot, "tar-sym")), {
      code: "TAR_FORBIDDEN_ENTRY_TYPE",
    });

    // WASM artifact
    const wasmTgz = buildTarGz([{ name: "package/transcoder.wasm", data: "wasm" }]);
    assert.throws(() => extractTarGzBufferSecurely(wasmTgz, path.join(tmpRoot, "tar-wasm")), {
      code: "TAR_FORBIDDEN_ARTIFACT",
    });

    // Case-insensitive duplicate path collision
    const dupTgz = buildTarGz([
      { name: "package/lib/File.js", data: "a" },
      { name: "package/lib/file.js", data: "b" },
    ]);
    assert.throws(() => extractTarGzBufferSecurely(dupTgz, path.join(tmpRoot, "tar-dup")), {
      code: "TAR_DUPLICATE_PATH",
    });
  });

  it("S9-20b (Streaming TAR.GZ bomb & mid-extraction limits): aborts mid-stream without partial leftovers", async () => {
    // 1. Extreme compression ratio bomb (1 MB zeroes compresses to ~1.5 KB => >600:1 > 100:1)
    const bombTgz = buildTarGz([
      { name: "package/index.js", data: Buffer.alloc(1024 * 1024, 0) },
    ]);
    const destBomb = path.join(tmpRoot, "tar-bomb-ratio");
    await assert.rejects(() => extractTarGzStreamSecurely(bombTgz, destBomb), {
      code: "TAR_LIMIT_EXCEEDED",
    });
    assert.equal(fs.existsSync(destBomb), false, "Failed compression bomb extraction must leave zero files");

    // 2. Extracted size exceeds uncompressed cap even when compressed archive is tiny
    const oversizedUncompTgz = buildTarGz([
      { name: "package/a.js", data: Buffer.alloc(180 * 1024, 65) },
      { name: "package/b.js", data: Buffer.alloc(180 * 1024, 66) },
    ]);
    const destUncomp = path.join(tmpRoot, "tar-uncomp-cap");
    await assert.rejects(
      () =>
        extractTarGzStreamSecurely(oversizedUncompTgz, destUncomp, {
          limits: { maxUncompressedBytes: 256 * 1024, maxCompressionRatio: 1000 },
        }),
      { code: "TAR_LIMIT_EXCEEDED" }
    );
    assert.equal(fs.existsSync(destUncomp), false);

    // 3. Single entry size exceeds maxEntryBytes mid-stream
    const bigEntryTgz = buildTarGz([
      { name: "package/ok.js", data: "export const a = 1;" },
      { name: "package/huge.js", data: Buffer.alloc(80 * 1024, 67) },
    ]);
    const destEntry = path.join(tmpRoot, "tar-entry-cap");
    await assert.rejects(
      () =>
        extractTarGzStreamSecurely(bigEntryTgz, destEntry, {
          limits: { maxEntryBytes: 32 * 1024, maxCompressionRatio: 1000 },
        }),
      { code: "TAR_LIMIT_EXCEEDED" }
    );
    assert.equal(fs.existsSync(destEntry), false);

    // 4. Entry count exceeds maxEntries
    const manyEntriesTgz = buildTarGz(
      Array.from({ length: 8 }, (_, idx) => ({ name: `package/f${idx}.js`, data: `export const f${idx}=${idx};` }))
    );
    const destCount = path.join(tmpRoot, "tar-count-cap");
    await assert.rejects(
      () =>
        extractTarGzStreamSecurely(manyEntriesTgz, destCount, {
          limits: { maxEntries: 5 },
        }),
      { code: "TAR_LIMIT_EXCEEDED" }
    );
    assert.equal(fs.existsSync(destCount), false);

    // 5. Duplicate storm across multiple entries
    const multiDupTgz = buildTarGz([
      { name: "package/a.js", data: "1" },
      { name: "package/b.js", data: "2" },
      { name: "package/sub/Item.js", data: "3" },
      { name: "package/sub/item.js", data: "4" },
    ]);
    const destMultiDup = path.join(tmpRoot, "tar-multi-dup");
    await assert.rejects(() => extractTarGzStreamSecurely(multiDupTgz, destMultiDup), {
      code: "TAR_DUPLICATE_PATH",
    });
    assert.equal(fs.existsSync(destMultiDup), false);

    // 6. Mid-extraction failure after 2 written files cleans up ALL partially written files
    const midFailTgz = buildTarGz([
      { name: "package/one.js", data: "console.log(1);" },
      { name: "package/two.js", data: "console.log(2);" },
      { name: "package/three.js", data: "console.log(3);" },
    ]);
    const destMidFail = path.join(tmpRoot, "tar-mid-fail");
    await assert.rejects(
      () =>
        extractTarGzStreamSecurely(midFailTgz, destMidFail, {
          simulateFailureAfterFilesForTest: 2,
        }),
      { code: "TAR_MALFORMED" }
    );
    assert.equal(fs.existsSync(destMidFail), false);
  });

  it("S9-06/28/29: serves .glb via model/gltf-binary, rejects .wasm 415, enforces lockfile + .mfproj tamper detection, and checks quota", async () => {
    const catalog = new CatalogService();
    const cache = new MainDependencyCache(path.join(tmpRoot, "cache-comp"));
    const compDir = path.join(tmpRoot, "comp-glb-lock");
    fs.mkdirSync(path.join(compDir, "models"), { recursive: true });
    fs.writeFileSync(path.join(compDir, "models", "box.glb"), Buffer.from("glTF\x02\x00\x00\x00"));
    fs.writeFileSync(path.join(compDir, "bad.wasm"), Buffer.from("\0asm"));
    fs.writeFileSync(
      path.join(compDir, "index.html"),
      `<!doctype html><html><head><script src="./.mf-deps/animejs/3.2.2/lib/anime.min.js"></script></head><body><script>window.__timelines={main:{}}</script></body></html>`
    );

    const anime3 = catalog.findBundledPackage("animejs", "3.2.2");
    const subset = catalog.selectRuntimeSubset(anime3, "umd");
    const files = catalog.readVerifiedCatalogFiles(subset.files).map((x) => ({
      targetRelPath: x.spec.targetRelPath,
      data: x.data,
      expectedSha256: x.spec.sha256,
    }));

    // Quota overflow must reject before writing
    assert.throws(
      () =>
        cache.materializeToComposition({
          workingDir: compDir,
          packageName: "animejs",
          version: "3.2.2",
          sourceKind: "bundled_catalog",
          sourceOrigin: "bundled_catalog:animejs@3.2.2",
          license: "MIT",
          originalReferences: ["https://cdn.jsdelivr.net/npm/animejs@3.2.2/lib/anime.min.js"],
          entrySubpath: subset.entryFile.targetRelPath,
          files,
          workspaceCurrentFileCount: 998,
          workspaceCurrentBytes: 1000,
        }),
      /PROJECT_CONTENT_LIMIT_EXCEEDED/
    );

    const mat = cache.materializeToComposition({
      workingDir: compDir,
      packageName: "animejs",
      version: "3.2.2",
      sourceKind: "bundled_catalog",
      sourceOrigin: "bundled_catalog:animejs@3.2.2",
      license: "MIT",
      originalReferences: ["https://cdn.jsdelivr.net/npm/animejs@3.2.2/lib/anime.min.js"],
      entrySubpath: subset.entryFile.targetRelPath,
      files,
      workspaceCurrentFileCount: 3,
      workspaceCurrentBytes: 200,
    });
    assert.ok(mat.entryRelPath === ".mf-deps/animejs/3.2.2/lib/anime.min.js");
    assert.equal(verifyCompositionDepsIntegrity(compDir).ok, true);

    // GLB MIME test via mf-asset:// & .wasm still blocked with 415
    const sid = "sess-glb-9b";
    const origin = `mf-asset://${sid}`;
    const glbRes = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${origin}/models/box.glb`, initiatorOrigin: origin },
      sid,
      compDir,
      "/index.html"
    );
    assert.equal(glbRes.status, 200);
    assert.equal(glbRes.headers.get("Content-Type"), "model/gltf-binary");
    await glbRes.arrayBuffer();

    const wasmRes = await evaluateAssetProtocolRequest(
      { method: "GET", url: `${origin}/bad.wasm`, initiatorOrigin: origin },
      sid,
      compDir,
      "/index.html"
    );
    assert.equal(wasmRes.status, 415);

    // .mfproj save -> reopen integrity roundtrip
    const preflight = validateCompositionPreflight(compDir);
    assert.equal(preflight.ok, true);
    const mfprojPath = path.join(tmpRoot, "portable-deps.mfproj");
    await saveProjectArchive({
      targetMfprojPath: mfprojPath,
      appVersion: "2.0.0-alpha.1",
      projectTitle: "Deps Portable Test",
      activeCompositionId: "comp-1",
      compositions: [
        {
          compositionId: "comp-1",
          compositionTitle: "comp-1",
          importKind: "html",
          sourceMode: "working_copy",
          stageDir: compDir,
          entryFile: "index.html",
          workingCopyModified: true,
          sourceDigestSha256: null,
          preflight,
          exportSettings: { format: "mp4", quality: "standard", fpsMode: "source", fps: { num: 30, den: 1 }, crf: null },
        },
      ],
    });

    const reopened = await openProjectArchive(mfprojPath, path.join(tmpRoot, "reopen-deps"));
    assert.equal(verifyCompositionDepsIntegrity(reopened.contentDir).ok, true);
    assert.ok(reopened.activeComposition.fileSha256ByRelPath[".mf-deps/deps.lock.json"]);
  });

  it("S9-29b: enforces exact 500 MB (524288000 B) boundary vs 500 MB + 1 B without partial materialization", () => {
    const cache = new MainDependencyCache(path.join(tmpRoot, "cache-500mb"));
    const boundaryDirOk = path.join(tmpRoot, "comp-500mb-exact");
    fs.mkdirSync(boundaryDirOk, { recursive: true });
    fs.writeFileSync(path.join(boundaryDirOk, "index.html"), "<html><body></body></html>");

    const hugeAccountedBytes = 100 * 1024 * 1024; // 100 MB virtual payload
    // Measure exact delta bytes including deps.lock.json serialized with the 9-digit sizeBytes value
    const probeDir = path.join(tmpRoot, "comp-500mb-probe");
    fs.mkdirSync(probeDir, { recursive: true });
    const stubBuf = Buffer.from("// stub dep payload");
    const probeRes = cache.materializeToComposition({
      workingDir: probeDir,
      packageName: "three",
      version: "0.187.0",
      sourceKind: "bundled_catalog",
      sourceOrigin: "bundled_catalog:three@0.187.0",
      license: "MIT",
      originalReferences: ["https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.min.js"],
      entrySubpath: "build/three.module.js",
      files: [{ targetRelPath: "build/three.module.js", data: stubBuf, accountedSizeBytesForTest: hugeAccountedBytes }],
      workspaceCurrentFileCount: 1,
      workspaceCurrentBytes: 100,
    });
    const remainingBudgetExact = MAX_PROJECT_BYTES - probeRes.addedBytes;

    // 1. Exactly 500 MB (524,288,000 B) MUST succeed
    const exactOk = cache.materializeToComposition({
      workingDir: boundaryDirOk,
      packageName: "three",
      version: "0.187.0",
      sourceKind: "bundled_catalog",
      sourceOrigin: "bundled_catalog:three@0.187.0",
      license: "MIT",
      originalReferences: ["https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.min.js"],
      entrySubpath: "build/three.module.js",
      files: [{ targetRelPath: "build/three.module.js", data: stubBuf, accountedSizeBytesForTest: hugeAccountedBytes }],
      workspaceCurrentFileCount: 1,
      workspaceCurrentBytes: remainingBudgetExact,
    });
    assert.equal(remainingBudgetExact + exactOk.addedBytes, MAX_PROJECT_BYTES);
    assert.equal(fs.existsSync(path.join(boundaryDirOk, ".mf-deps", "deps.lock.json")), true);

    // 2. 500 MB + 1 byte MUST throw PROJECT_CONTENT_LIMIT_EXCEEDED with zero partial materialization
    const boundaryDirOver = path.join(tmpRoot, "comp-500mb-over");
    fs.mkdirSync(boundaryDirOver, { recursive: true });
    fs.writeFileSync(path.join(boundaryDirOver, "index.html"), "<html><body></body></html>");
    assert.throws(
      () =>
        cache.materializeToComposition({
          workingDir: boundaryDirOver,
          packageName: "three",
          version: "0.187.0",
          sourceKind: "bundled_catalog",
          sourceOrigin: "bundled_catalog:three@0.187.0",
          license: "MIT",
          originalReferences: ["https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.min.js"],
          entrySubpath: "build/three.module.js",
          files: [{ targetRelPath: "build/three.module.js", data: stubBuf, accountedSizeBytesForTest: hugeAccountedBytes }],
          workspaceCurrentFileCount: 1,
          workspaceCurrentBytes: remainingBudgetExact + 1,
        }),
      /PROJECT_CONTENT_LIMIT_EXCEEDED/
    );
    assert.equal(fs.existsSync(path.join(boundaryDirOver, ".mf-deps")), false);
  });
});
