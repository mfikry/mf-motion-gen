import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildUniqueRenderOutputPath,
  sanitizeRenderTitleSlug,
  validateWritableOutputDirectory,
} from "../../dist/main/render/renderOutputDestination.js";

test("Render Output Destination — validates writable, missing, file-not-dir, and non-writable folders", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mf-out-dir-unit-"));
  try {
    const validDir = path.join(tmpRoot, "custom-renders");
    fs.mkdirSync(validDir, { recursive: true });
    const okRes = validateWritableOutputDirectory(validDir);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.resolvedDir, fs.realpathSync(validDir));
    // Probe file must be cleaned up automatically
    assert.equal(fs.readdirSync(validDir).length, 0);

    const missingRes = validateWritableOutputDirectory(path.join(tmpRoot, "does-not-exist"));
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.errorCode, "OUTPUT_DIR_NOT_FOUND");
    assert.match(missingRes.error ?? "", /Folder tidak dapat diakses/i);

    const filePath = path.join(tmpRoot, "not-a-dir.txt");
    fs.writeFileSync(filePath, "hello", "utf8");
    const fileRes = validateWritableOutputDirectory(filePath);
    assert.equal(fileRes.ok, false);
    assert.equal(fileRes.errorCode, "OUTPUT_DIR_NOT_DIRECTORY");
    assert.match(fileRes.error ?? "", /Folder tidak dapat diakses/i);

    const deniedRes = validateWritableOutputDirectory(validDir, {
      writeProbeSync: () => {
        const err = new Error("EACCES: permission denied");
        err.code = "EACCES";
        throw err;
      },
    });
    assert.equal(deniedRes.ok, false);
    assert.equal(deniedRes.errorCode, "OUTPUT_DIR_NOT_WRITABLE");
    assert.match(deniedRes.error ?? "", /Tidak memiliki izin untuk menulis/i);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Render Output Destination — generates unique auto-named files without batch or disk collisions", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mf-out-name-unit-"));
  try {
    assert.equal(sanitizeRenderTitleSlug("anime-v3.2.2.html"), "anime-v3_2_2");
    assert.equal(sanitizeRenderTitleSlug("  01 intro scene!.htm "), "01_intro_scene");
    assert.equal(sanitizeRenderTitleSlug("   "), "composition");

    const fixedNow = new Date(2026, 10, 30, 12, 0, 0); // 2026-11-30 12:00:00
    const reserved = new Set();

    const p1 = buildUniqueRenderOutputPath({
      outputDir: tmpRoot,
      compositionTitle: "anime-v3.html",
      format: "mp4",
      now: fixedNow,
      reservedPaths: reserved,
    });
    assert.equal(path.basename(p1), "render_anime-v3_20261130_120000.mp4");

    // Simulate second composition queued in the exact same second with same title
    const p2 = buildUniqueRenderOutputPath({
      outputDir: tmpRoot,
      compositionTitle: "anime-v3.html",
      format: "mp4",
      now: fixedNow,
      reservedPaths: reserved,
    });
    assert.equal(path.basename(p2), "render_anime-v3_20261130_120000_2.mp4");

    // Simulate file already present on disk matching _3 stem
    const preExisting = path.join(tmpRoot, "render_anime-v3_20261130_120000_3.mp4");
    fs.writeFileSync(preExisting, "existing", "utf8");
    const p3 = buildUniqueRenderOutputPath({
      outputDir: tmpRoot,
      compositionTitle: "anime-v3.html",
      format: "mp4",
      now: fixedNow,
      reservedPaths: reserved,
    });
    assert.equal(path.basename(p3), "render_anime-v3_20261130_120000_4.mp4");

    const movPath = buildUniqueRenderOutputPath({
      outputDir: tmpRoot,
      compositionTitle: "hero_alpha.html",
      format: "mov",
      now: fixedNow,
      reservedPaths: reserved,
    });
    assert.equal(path.basename(movPath), "render_hero_alpha_20261130_120000.mov");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
