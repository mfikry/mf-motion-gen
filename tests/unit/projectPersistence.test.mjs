import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildSyntheticZip } from "../helpers/zipTestHelper.mjs";
import { extractZipSecurely, ZipSecurityError } from "../../dist/main/import/secureZipExtractor.js";
import { computeFileSha256Sync } from "../../dist/main/import/sessionFsUtils.js";
import {
  collectCompositionContentForSave,
  migrateProjectManifest,
  openProjectArchive,
  saveProjectArchive,
} from "../../dist/main/project/projectArchiveService.js";
import { atomicWriteZipArchive, writeZipArchiveStreamed } from "../../dist/main/project/projectZipWriter.js";
import { validateCompositionPreflight } from "../../dist/main/validation/hostPreflightValidator.js";
import {
  MFPROJ_MANIFEST_FILENAME,
  MFPROJ_SHA256_INTEGRITY_NOTE,
  ProjectArchiveError,
} from "../../dist/shared/projectContracts.js";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-sprint7-unit-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function makeValidHtml(extra = "") {
  return `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="640" data-height="360" data-fps="30">
    ${extra}
  </div>
</body>
</html>`;
}

test("migrateProjectManifest supports 1..100 schema v1 compositions (incl. <=50 legacy) and rejects >100, duplicates, & unsafe versions/paths", () => {
  const valid = migrateProjectManifest({
    schemaVersion: 1,
    appVersion: "2.0.0-alpha.1",
    createdAtIso: "2026-11-26T10:00:00.000Z",
    updatedAtIso: "2026-11-26T10:00:00.000Z",
    projectTitle: "Demo",
    activeCompositionId: "comp-1",
    compositions: [
      {
        compositionId: "comp-1",
        title: "Main Comp",
        importKind: "paste",
        entryFile: "index.html",
        contentRoot: "content/comp-1",
        workingCopyModified: false,
        sourceDigestSha256: null,
        fileSha256ByRelPath: {
          "index.html": "a".repeat(64),
        },
        exportSettings: {
          format: "mp4",
          quality: "high",
          fpsMode: "unset",
          fps: null,
          crf: 16,
        },
      },
    ],
  });
  assert.equal(valid.schemaVersion, 2);
  assert.deepEqual(valid.externalAllowlist, []);
  assert.equal(valid.compositions[0].exportSettings.fpsMode, "unset");
  assert.match(MFPROJ_SHA256_INTEGRITY_NOTE, /NOT cryptographic signatures/i);

  assert.throws(
    () =>
      migrateProjectManifest({
        schemaVersion: 3,
        appVersion: "2.1.0",
        createdAtIso: "2026-11-26T10:00:00.000Z",
        updatedAtIso: "2026-11-26T10:00:00.000Z",
        projectTitle: "Future",
        activeCompositionId: "comp-1",
        compositions: [],
      }),
    (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_UNSUPPORTED_VERSION"
  );

  const compStub = valid.compositions[0];
  // Sprint 8: multi-composition manifest (2..50) succeeds when IDs and contentRoots are unique
  const multi = migrateProjectManifest({
    schemaVersion: 1,
    appVersion: "2.0.0",
    createdAtIso: "2026-11-26T10:00:00.000Z",
    updatedAtIso: "2026-11-26T10:00:00.000Z",
    projectTitle: "Multi",
    activeCompositionId: "comp-2",
    compositions: [compStub, { ...compStub, compositionId: "comp-2", contentRoot: "content/comp-2" }],
  });
  assert.equal(multi.compositions.length, 2);
  assert.equal(multi.activeCompositionId, "comp-2");

  // Duplicate compositionId or contentRoot must fail
  assert.throws(
    () =>
      migrateProjectManifest({
        ...multi,
        compositions: [compStub, { ...compStub, contentRoot: "content/comp-2" }],
      }),
    (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_INVALID_MANIFEST"
  );
  assert.throws(
    () =>
      migrateProjectManifest({
        ...multi,
        compositions: [compStub, { ...compStub, compositionId: "comp-2" }],
      }),
    (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_INVALID_MANIFEST"
  );

  // Legacy <=50 and expanded 51..100 compositions must succeed cleanly under schemaVersion 1
  const fiftyLegacy = Array.from({ length: 50 }, (_, idx) => ({
    ...compStub,
    compositionId: `comp-${idx + 1}`,
    contentRoot: `content/comp-${idx + 1}`,
  }));
  const migrated50 = migrateProjectManifest({
    ...multi,
    activeCompositionId: "comp-1",
    compositions: fiftyLegacy,
  });
  assert.equal(migrated50.compositions.length, 50);

  const hundredExact = Array.from({ length: 100 }, (_, idx) => ({
    ...compStub,
    compositionId: `comp-${idx + 1}`,
    contentRoot: `content/comp-${idx + 1}`,
  }));
  const migrated100 = migrateProjectManifest({
    ...multi,
    activeCompositionId: "comp-100",
    compositions: hundredExact,
  });
  assert.equal(migrated100.compositions.length, 100);
  assert.equal(migrated100.schemaVersion, 2);

  // >100 compositions must fail with PROJECT_TOO_MANY_COMPOSITIONS
  const oneHundredOne = Array.from({ length: 101 }, (_, idx) => ({
    ...compStub,
    compositionId: `comp-${idx + 1}`,
    contentRoot: `content/comp-${idx + 1}`,
  }));
  assert.throws(
    () =>
      migrateProjectManifest({
        ...multi,
        activeCompositionId: "comp-1",
        compositions: oneHundredOne,
      }),
    (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_TOO_MANY_COMPOSITIONS"
  );

  // Phase 10D schemaVersion 2: externalAllowlist validation & tampered digest rejection
  const withAllowlist = migrateProjectManifest({
    ...multi,
    schemaVersion: 2,
    externalAllowlist: [
      {
        hostname: "fonts.googleapis.com",
        scheme: "https:",
        port: 443,
        allowedResourceTypes: ["stylesheet"],
        userApprovedAtIso: "2026-12-06T00:00:00.000Z",
      },
    ],
  });
  assert.equal(withAllowlist.externalAllowlist?.length, 1);
  assert.ok(withAllowlist.allowlistDigestSha256);

  assert.throws(
    () =>
      migrateProjectManifest({
        ...withAllowlist,
        externalAllowlist: [{ ...withAllowlist.externalAllowlist[0], hostname: "*.evil.com" }],
      }),
    (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_INVALID_MANIFEST"
  );
  assert.throws(
    () =>
      migrateProjectManifest({
        ...withAllowlist,
        allowlistDigestSha256: "f".repeat(64),
      }),
    (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_INVALID_MANIFEST"
  );

  assert.throws(
    () =>
      migrateProjectManifest({
        ...valid,
        compositions: [{ ...compStub, contentRoot: "../escape" }],
      }),
    (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_UNSAFE_PATH"
  );
});

test("writeZipArchiveStreamed round-trips through extractZipSecurely including >95:1 compressible payload stored fallback", async () => {
  await withTempDir(async (dir) => {
    const srcAsset = path.join(dir, "blank_pattern.txt");
    const destZip = path.join(dir, "out.mfproj");
    const extractDir = path.join(dir, "extracted");

    // Highly redundant 300KB file that deflates to <1KB (>300:1 if deflated!)
    fs.writeFileSync(srcAsset, Buffer.alloc(300 * 1024, 0x41));

    const res = await writeZipArchiveStreamed(
      [
        { archiveRelPath: "mfproj.manifest.json", buffer: Buffer.from('{"ok":true}', "utf8") },
        { archiveRelPath: "content/comp-1/blank_pattern.txt", sourcePath: srcAsset },
      ],
      destZip
    );
    assert.equal(res.entryCount, 2);

    const extracted = await extractZipSecurely(destZip, extractDir);
    assert.equal(extracted.fileCount, 2);
    assert.equal(
      extracted.fileSha256ByRelPath["content/comp-1/blank_pattern.txt"],
      res.fileSha256ByRelPath["content/comp-1/blank_pattern.txt"]
    );
  });
});

test("original_file mode collects ONLY entry HTML + preflight-verified local assets and warns on dynamic JS paths", async () => {
  await withTempDir(async (dir) => {
    const downloadsDir = path.join(dir, "MockDownloads");
    fs.mkdirSync(path.join(downloadsDir, "assets"), { recursive: true });
    fs.mkdirSync(path.join(downloadsDir, "styles"), { recursive: true });

    const htmlPath = path.join(downloadsDir, "hero.html");
    const cssPath = path.join(downloadsDir, "styles", "hero.css");
    const svgPath = path.join(downloadsDir, "assets", "badge.svg");
    const unrelatedPdf = path.join(downloadsDir, "bank_statement.pdf");
    const unrelatedBin = path.join(downloadsDir, "installer.zip");

    fs.writeFileSync(svgPath, `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>`, "utf8");
    fs.writeFileSync(cssPath, `body { background: #111; }`, "utf8");
    fs.writeFileSync(
      htmlPath,
      makeValidHtml(`<link rel="stylesheet" href="./styles/hero.css" /><img src="./assets/badge.svg" />
      <script>const el = document.createElement("img"); el.src = "./assets/" + "dyn.png";</script>`),
      "utf8"
    );
    fs.writeFileSync(unrelatedPdf, "TOP SECRET", "utf8");
    fs.writeFileSync(unrelatedBin, "PK\x03\x04UNRELATED", "utf8");

    const preflight = validateCompositionPreflight(downloadsDir, { entryFile: "hero.html" });
    assert.equal(preflight.ok, true);

    const collected = collectCompositionContentForSave({
      sourceMode: "original_file",
      stageDir: downloadsDir,
      entryFile: "hero.html",
      contentRoot: "content/comp-1",
      preflight,
    });

    const rels = collected.files.map((f) => f.relInComp).sort();
    assert.deepEqual(rels, ["assets/badge.svg", "hero.html", "styles/hero.css"]);
    assert.equal(collected.warnings.length > 0, true);
    assert.match(collected.warnings[0], /Single-HTML Save packaged only statically referenced/i);
  });
});

test("atomicWriteZipArchive and saveProjectArchive preserve existing valid .mfproj bit-for-bit on write/replace errors without leftover .tmp, and normal overwrite succeeds", async () => {
  await withTempDir(async (dir) => {
    const stageDir = path.join(dir, "stage");
    fs.mkdirSync(stageDir, { recursive: true });
    fs.writeFileSync(path.join(stageDir, "index.html"), makeValidHtml("<div>v1</div>"), "utf8");

    const preflight = validateCompositionPreflight(stageDir, { entryFile: "index.html" });
    assert.equal(preflight.ok, true);

    const targetDir = path.join(dir, "out");
    fs.mkdirSync(targetDir, { recursive: true });
    const targetPath = path.join(targetDir, "existing.mfproj");

    const initialSave = await saveProjectArchive({
      targetMfprojPath: targetPath,
      appVersion: "2.0.0-alpha.1",
      projectTitle: "Old Valid Project",
      compositionId: "comp-1",
      compositionTitle: "Old Comp",
      importKind: "paste",
      sourceMode: "working_copy",
      stageDir,
      entryFile: "index.html",
      workingCopyModified: false,
      sourceDigestSha256: null,
      preflight,
      exportSettings: { format: "mp4", quality: "standard", fpsMode: "source", fps: { num: 30, den: 1 }, crf: 18 },
    });
    assert.equal(initialSave.manifest.projectTitle, "Old Valid Project");
    const originalHash = computeFileSha256Sync(targetPath);

    // 1. Failure during temporary archive write must preserve existing valid .mfproj & remove .tmp
    await assert.rejects(
      () =>
        saveProjectArchive({
          targetMfprojPath: targetPath,
          appVersion: "2.0.0-alpha.1",
          projectTitle: "Failed Mid Write",
          compositionId: "comp-1",
          compositionTitle: "Comp",
          importKind: "paste",
          sourceMode: "working_copy",
          stageDir,
          entryFile: "index.html",
          workingCopyModified: false,
          sourceDigestSha256: null,
          preflight,
          exportSettings: { format: "mp4", quality: "standard", fpsMode: "source", fps: { num: 30, den: 1 }, crf: 18 },
          atomicHooks: {
            writeTempArchive: async (tmpPath) => {
              fs.writeFileSync(tmpPath, "PARTIAL_CORRUPT");
              throw new Error("Simulated ENOSPC disk full during temp write");
            },
          },
        }),
      (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_WRITE_FAILED"
    );

    assert.equal(computeFileSha256Sync(targetPath), originalHash);
    assert.deepEqual(fs.readdirSync(targetDir), ["existing.mfproj"]);
    const openedAfterWriteErr = await openProjectArchive(targetPath, path.join(dir, "verify-old-1"));
    assert.equal(openedAfterWriteErr.manifest.projectTitle, "Old Valid Project");

    // 2. Failure during atomic rename/replace must preserve existing valid .mfproj & remove .tmp
    await assert.rejects(
      () =>
        saveProjectArchive({
          targetMfprojPath: targetPath,
          appVersion: "2.0.0-alpha.1",
          projectTitle: "Failed Replace Rename",
          compositionId: "comp-1",
          compositionTitle: "Comp",
          importKind: "paste",
          sourceMode: "working_copy",
          stageDir,
          entryFile: "index.html",
          workingCopyModified: false,
          sourceDigestSha256: null,
          preflight,
          exportSettings: { format: "mp4", quality: "standard", fpsMode: "source", fps: { num: 30, den: 1 }, crf: 18 },
          atomicHooks: {
            replaceFile: async () => {
              throw new Error("Simulated EBUSY lock on rename");
            },
          },
        }),
      (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_WRITE_FAILED"
    );

    assert.equal(computeFileSha256Sync(targetPath), originalHash);
    assert.deepEqual(fs.readdirSync(targetDir), ["existing.mfproj"]);
    const openedAfterReplaceErr = await openProjectArchive(targetPath, path.join(dir, "verify-old-2"));
    assert.equal(openedAfterReplaceErr.manifest.projectTitle, "Old Valid Project");

    // 3. Normal overwrite succeeds, updates target cleanly, leaves zero .tmp, and opens updated project
    fs.writeFileSync(path.join(stageDir, "index.html"), makeValidHtml("<div>v2</div>"), "utf8");
    const updatedPreflight = validateCompositionPreflight(stageDir, { entryFile: "index.html" });
    await saveProjectArchive({
      targetMfprojPath: targetPath,
      appVersion: "2.0.0-alpha.1",
      projectTitle: "Updated Valid Project",
      compositionId: "comp-1",
      compositionTitle: "Updated Comp",
      importKind: "paste",
      sourceMode: "working_copy",
      stageDir,
      entryFile: "index.html",
      workingCopyModified: true,
      sourceDigestSha256: null,
      preflight: updatedPreflight,
      exportSettings: { format: "mov", quality: "high", fpsMode: "source", fps: { num: 30, den: 1 }, crf: null },
    });

    assert.notEqual(computeFileSha256Sync(targetPath), originalHash);
    assert.deepEqual(fs.readdirSync(targetDir), ["existing.mfproj"]);
    const openedUpdated = await openProjectArchive(targetPath, path.join(dir, "verify-new"));
    assert.equal(openedUpdated.manifest.projectTitle, "Updated Valid Project");
    assert.equal(openedUpdated.activeComposition.exportSettings.format, "mov");
    assert.equal(openedUpdated.activeComposition.workingCopyModified, true);
  });
});

test("openProjectArchive rejects tampered hashes, unlisted files, missing assets, traversal, and symlinks while keeping extract dir clean", async () => {
  await withTempDir(async (dir) => {
    const stageDir = path.join(dir, "stage");
    fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(stageDir, "assets", "dot.svg"), "<svg></svg>", "utf8");
    fs.writeFileSync(path.join(stageDir, "index.html"), makeValidHtml(`<img src="./assets/dot.svg" />`), "utf8");

    const preflight = validateCompositionPreflight(stageDir, { entryFile: "index.html" });
    const mfprojPath = path.join(dir, "good.mfproj");

    const saveRes = await saveProjectArchive({
      targetMfprojPath: mfprojPath,
      appVersion: "2.0.0-alpha.1",
      projectTitle: "Integrity Test",
      compositionId: "comp-1",
      compositionTitle: "Integrity Comp",
      importKind: "folder",
      sourceMode: "working_copy",
      stageDir,
      entryFile: "index.html",
      workingCopyModified: true,
      sourceDigestSha256: null,
      preflight,
      exportSettings: {
        format: "mp4",
        quality: "high",
        fpsMode: "explicit",
        fps: { num: 60, den: 1 },
        crf: 14,
      },
    });
    assert.equal(saveRes.savedFileCount, 2);

    // Inspect saved manifest & tamper content hash vs bytes
    const manifestJson = JSON.stringify(saveRes.manifest, null, 2);

    const tamperedHashZip = path.join(dir, "tampered-hash.mfproj");
    buildSyntheticZip(tamperedHashZip, [
      { name: MFPROJ_MANIFEST_FILENAME, data: manifestJson },
      { name: "content/comp-1/index.html", data: makeValidHtml(`<img src="./assets/dot.svg" /><!--TAMPER-->`) },
      { name: "content/comp-1/assets/dot.svg", data: "<svg></svg>" },
    ]);
    const ext1 = path.join(dir, "ext1");
    await assert.rejects(
      () => openProjectArchive(tamperedHashZip, ext1),
      (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_INTEGRITY_MISMATCH"
    );
    assert.equal(fs.existsSync(ext1), false);

    // Extra unlisted file in archive
    const unlistedZip = path.join(dir, "unlisted.mfproj");
    buildSyntheticZip(unlistedZip, [
      { name: MFPROJ_MANIFEST_FILENAME, data: manifestJson },
      { name: "content/comp-1/index.html", data: fs.readFileSync(path.join(stageDir, "index.html")) },
      { name: "content/comp-1/assets/dot.svg", data: "<svg></svg>" },
      { name: "content/comp-1/extra.js", data: "console.log(1)" },
    ]);
    await assert.rejects(
      () => openProjectArchive(unlistedZip, path.join(dir, "ext2")),
      (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_INVALID_MANIFEST"
    );

    // Missing declared local asset
    const missingZip = path.join(dir, "missing.mfproj");
    buildSyntheticZip(missingZip, [
      { name: MFPROJ_MANIFEST_FILENAME, data: manifestJson },
      { name: "content/comp-1/index.html", data: fs.readFileSync(path.join(stageDir, "index.html")) },
    ]);
    await assert.rejects(
      () => openProjectArchive(missingZip, path.join(dir, "ext3")),
      (err) => err instanceof ProjectArchiveError && err.code === "MISSING_LOCAL_ASSET"
    );

    // Traversal attack rejected by extractZipSecurely before manifest load
    const traversalZip = path.join(dir, "traversal.mfproj");
    buildSyntheticZip(traversalZip, [
      { name: MFPROJ_MANIFEST_FILENAME, data: manifestJson },
      { name: "../../evil.html", data: "boom" },
    ]);
    await assert.rejects(
      () => openProjectArchive(traversalZip, path.join(dir, "ext4")),
      (err) => err instanceof ZipSecurityError
    );

    // Symlink externalFileAttr rejected by extractZipSecurely
    const symlinkZip = path.join(dir, "symlink.mfproj");
    buildSyntheticZip(symlinkZip, [
      { name: MFPROJ_MANIFEST_FILENAME, data: manifestJson },
      { name: "content/comp-1/index.html", data: "/etc/passwd", externalFileAttr: (0o120777 << 16) >>> 0 },
    ]);
    await assert.rejects(
      () => openProjectArchive(symlinkZip, path.join(dir, "ext5")),
      (err) => err instanceof ZipSecurityError
    );

    // Good round-trip succeeds cleanly
    const opened = await openProjectArchive(mfprojPath, path.join(dir, "good_extract"));
    assert.equal(opened.manifest.projectTitle, "Integrity Test");
    assert.equal(opened.activeComposition.workingCopyModified, true);
    assert.deepEqual(opened.activeComposition.exportSettings.fps, { num: 60, den: 1 });
  });
});

test("start-electron.mjs checks for missing dist/main/index.js cleanly when executed from an unbuilt directory copy", async () => {
  await withTempDir(async (dir) => {
    const fakeScripts = path.join(dir, "scripts");
    fs.mkdirSync(fakeScripts, { recursive: true });
    const srcLauncher = fs.readFileSync(
      path.join(process.cwd(), "scripts", "start-electron.mjs"),
      "utf8"
    );
    const copiedLauncher = path.join(fakeScripts, "start-electron.mjs");
    fs.writeFileSync(copiedLauncher, srcLauncher, "utf8");

    const { spawnSync } = await import("node:child_process");
    const run = spawnSync(process.execPath, [copiedLauncher], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Build output not found/i);
    assert.match(run.stderr, /npm run build/i);
  });
});
