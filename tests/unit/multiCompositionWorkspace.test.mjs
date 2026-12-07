import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildSyntheticZip } from "../helpers/zipTestHelper.mjs";
import { computeFileSha256Sync } from "../../dist/main/import/sessionFsUtils.js";
import {
  openProjectArchive,
  saveProjectArchive,
} from "../../dist/main/project/projectArchiveService.js";
import { classifyHtmlCandidates, ProjectWorkspaceManager } from "../../dist/main/project/projectWorkspaceManager.js";
import { RenderQueueManager } from "../../dist/main/render/renderQueueManager.js";
import { validateCompositionPreflight } from "../../dist/main/validation/hostPreflightValidator.js";
import { MAX_COMPOSITIONS_PER_PROJECT, ProjectArchiveError } from "../../dist/shared/projectContracts.js";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-sprint8-unit-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function makeStandaloneHtml(opts = {}) {
  const fpsAttr = opts.omitFps ? "" : `data-fps="${opts.fps ?? 30}"`;
  const assetImg = opts.imgSrc ? `<img src="${opts.imgSrc}" />` : "";
  const extraScript = opts.extraScript ?? `window.__timelines = { main: { seek: () => {}, duration: () => 1 } };`;
  return `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body>
  <div id="root" data-composition-id="${opts.id ?? "main"}" data-start="0" data-duration="${opts.duration ?? 1}" data-width="${opts.width ?? 640}" data-height="${opts.height ?? 360}" ${fpsAttr}>
    ${assetImg}
  </div>
  <script>${extraScript}</script>
</body>
</html>`;
}

test("classifyHtmlCandidates statically classifies standalone vs partial vs blocked without executing JS", async () => {
  await withTempDir(async (dir) => {
    const markerFile = path.join(dir, "executed.marker");
    fs.mkdirSync(path.join(dir, "components"), { recursive: true });
    fs.mkdirSync(path.join(dir, "scenes"), { recursive: true });

    // Standalone composition (explicit attrs + inline script that would create file if executed)
    fs.writeFileSync(
      path.join(dir, "index.html"),
      makeStandaloneHtml({
        extraScript: `require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran'); window.__timelines={main:{seek:()=>{}}};`,
      })
    );
    fs.writeFileSync(
      path.join(dir, "scenes", "intro.html"),
      makeStandaloneHtml({ id: "intro", width: 1280, height: 720, duration: 2.5, fps: 60 })
    );
    // Partial fragment (no <html>/<body> wrapper)
    fs.writeFileSync(path.join(dir, "components", "card_fragment.html"), `<div class="card">Partial Only</div>`);
    // Helper HTML without composition metadata/timeline contract
    fs.writeFileSync(path.join(dir, "components", "readme.html"), `<!doctype html><html><body><p>Guide</p></body></html>`);
    // Blocked composition (external network URL)
    fs.writeFileSync(
      path.join(dir, "scenes", "blocked_cdn.html"),
      `<!doctype html><html><body><div id="root" data-composition-id="net" data-duration="1" data-width="640" data-height="360"></div><script src="https://cdn.example.com/gsap.min.js"></script></body></html>`
    );

    const results = classifyHtmlCandidates(dir, [
      "index.html",
      "scenes/intro.html",
      "components/card_fragment.html",
      "components/readme.html",
      "scenes/blocked_cdn.html",
    ]);

    // JS must NEVER be evaluated
    assert.equal(fs.existsSync(markerFile), false);

    const byRel = new Map(results.map((r) => [r.relPath, r]));
    assert.equal(byRel.get("index.html").classification, "standalone");
    assert.equal(byRel.get("index.html").defaultSelected, true);

    assert.equal(byRel.get("scenes/intro.html").classification, "standalone");
    assert.equal(byRel.get("scenes/intro.html").defaultSelected, true);
    assert.equal(byRel.get("scenes/intro.html").width, 1280);
    assert.deepEqual(byRel.get("scenes/intro.html").fps, { num: 60, den: 1 });

    assert.equal(byRel.get("components/card_fragment.html").classification, "partial_review");
    assert.equal(byRel.get("components/card_fragment.html").defaultSelected, false);
    assert.match(byRel.get("components/card_fragment.html").reason, /Fragment/i);

    assert.equal(byRel.get("components/readme.html").classification, "partial_review");
    assert.equal(byRel.get("components/readme.html").defaultSelected, false);

    assert.equal(byRel.get("scenes/blocked_cdn.html").preflightOk, false);
    assert.equal(byRel.get("scenes/blocked_cdn.html").defaultSelected, false);
    assert.ok(byRel.get("scenes/blocked_cdn.html").blockerCodes.includes("EXTERNAL_NETWORK_DISALLOWED"));
  });
});

test("saveProjectArchive enforces cumulative file (<=999) and >100 composition limits across multiple compositions", async () => {
  await withTempDir(async (dir) => {
    const compADir = path.join(dir, "compA");
    const compBDir = path.join(dir, "compB");
    fs.mkdirSync(path.join(compADir, "assets"), { recursive: true });
    fs.mkdirSync(path.join(compBDir, "assets"), { recursive: true });

    fs.writeFileSync(path.join(compADir, "assets", "logo.svg"), `<svg>A</svg>`);
    fs.writeFileSync(path.join(compBDir, "assets", "logo.svg"), `<svg>B</svg>`);
    fs.writeFileSync(path.join(compADir, "index.html"), makeStandaloneHtml({ id: "compA", imgSrc: "./assets/logo.svg" }));
    fs.writeFileSync(path.join(compBDir, "index.html"), makeStandaloneHtml({ id: "compB", imgSrc: "./assets/logo.svg", fps: 60 }));

    const preA = validateCompositionPreflight(compADir, { entryFile: "index.html" });
    const preB = validateCompositionPreflight(compBDir, { entryFile: "index.html" });
    assert.equal(preA.ok, true);
    assert.equal(preB.ok, true);

    const outZip = path.join(dir, "multi.mfproj");
    const saved = await saveProjectArchive({
      targetMfprojPath: outZip,
      appVersion: "2.0.0",
      projectTitle: "Multi Unit",
      activeCompositionId: "comp_2",
      compositions: [
        {
          compositionId: "comp_1",
          compositionTitle: "Alpha",
          importKind: "html",
          sourceMode: "working_copy",
          stageDir: compADir,
          entryFile: "index.html",
          workingCopyModified: false,
          sourceDigestSha256: null,
          preflight: preA,
          exportSettings: { format: "mp4", quality: "high", fpsMode: "source", fps: { num: 30, den: 1 }, crf: 18 },
        },
        {
          compositionId: "comp_2",
          compositionTitle: "Beta",
          importKind: "folder",
          sourceMode: "working_copy",
          stageDir: compBDir,
          entryFile: "index.html",
          workingCopyModified: true,
          sourceDigestSha256: null,
          preflight: preB,
          exportSettings: { format: "mov", quality: "standard", fpsMode: "explicit", fps: { num: 24, den: 1 }, crf: null },
        },
      ],
    });
    assert.equal(saved.manifest.compositions.length, 2);
    assert.equal(saved.manifest.activeCompositionId, "comp_2");

    // Remove source dirs and reopen to confirm total portability + per-comp isolation
    fs.rmSync(compADir, { recursive: true, force: true });
    fs.rmSync(compBDir, { recursive: true, force: true });

    const opened = await openProjectArchive(outZip, path.join(dir, "reopened"));
    assert.equal(opened.compositions.length, 2);
    assert.equal(opened.activeComposition.compositionId, "comp_2");
    assert.notEqual(
      computeFileSha256Sync(path.join(opened.compositions[0].contentDir, "assets", "logo.svg")),
      computeFileSha256Sync(path.join(opened.compositions[1].contentDir, "assets", "logo.svg"))
    );

    // 101 compositions rejected cleanly
    const overLimitDir = path.join(dir, "single");
    fs.mkdirSync(overLimitDir, { recursive: true });
    fs.writeFileSync(path.join(overLimitDir, "index.html"), makeStandaloneHtml());
    const preSingle = validateCompositionPreflight(overLimitDir, { entryFile: "index.html" });
    const tooManyItems = Array.from({ length: MAX_COMPOSITIONS_PER_PROJECT + 1 }, (_, idx) => ({
      compositionId: `comp_${idx + 1}`,
      compositionTitle: `C${idx + 1}`,
      importKind: "paste",
      sourceMode: "working_copy",
      stageDir: overLimitDir,
      entryFile: "index.html",
      workingCopyModified: false,
      sourceDigestSha256: null,
      preflight: preSingle,
      exportSettings: { format: "mp4", quality: "standard", fpsMode: "source", fps: { num: 30, den: 1 }, crf: null },
    }));
    await assert.rejects(
      () =>
        saveProjectArchive({
          targetMfprojPath: path.join(dir, "too_many.mfproj"),
          appVersion: "2.0.0",
          projectTitle: "Overflow",
          activeCompositionId: "comp_1",
          compositions: tooManyItems,
        }),
      (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_TOO_MANY_COMPOSITIONS"
    );

    // Cumulative >999 content files across multiple compositions rejected cleanly without truncation
    const extraComps = [];
    for (let c = 0; c < 4; c++) {
      const cDir = path.join(dir, `quota_c_${c}`);
      fs.mkdirSync(cDir, { recursive: true });
      const imgs = [];
      for (let f = 0; f < 260; f++) {
        fs.writeFileSync(path.join(cDir, `p_${f}.svg`), `<svg/>`);
        imgs.push(`<img src="./p_${f}.svg" />`);
      }
      fs.writeFileSync(path.join(cDir, "index.html"), makeStandaloneHtml({ imgSrc: "./p_0.svg", extraScript: "" }).replace(`<img src="./p_0.svg" />`, imgs.join("")));
      const preC = validateCompositionPreflight(cDir, { entryFile: "index.html" });
      extraComps.push({
        compositionId: `q_${c}`,
        compositionTitle: `Q${c}`,
        importKind: "html",
        sourceMode: "working_copy",
        stageDir: cDir,
        entryFile: "index.html",
        workingCopyModified: false,
        sourceDigestSha256: null,
        preflight: preC,
        exportSettings: { format: "mp4", quality: "standard", fpsMode: "source", fps: { num: 30, den: 1 }, crf: null },
      });
    }
    await assert.rejects(
      () =>
        saveProjectArchive({
          targetMfprojPath: path.join(dir, "too_many_entries.mfproj"),
          appVersion: "2.0.0",
          projectTitle: "EntryQuota",
          activeCompositionId: "q_0",
          compositions: extraComps,
        }),
      (err) => err instanceof ProjectArchiveError && err.code === "PROJECT_CONTENT_LIMIT_EXCEEDED"
    );
  });
});

test("RenderQueueManager scope invalidation isolates composition removal from sibling compositions", async () => {
  await withTempDir(async (dir) => {
    const dirA = path.join(dir, "compA");
    const dirB = path.join(dir, "compB");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    let validA = true;
    let validB = true;
    const cancelledByRunner = [];
    let unblockFirst;
    const firstGate = new Promise((r) => { unblockFirst = r; });

    const queue = new RenderQueueManager({
      runner: {
        async render(req) {
          if (req.jobId === "job_a_1") {
            await firstGate;
          }
          return {
            preflight: { ok: true, warnings: [], blockers: [], checkedLocalAssets: [], checkedStylesheets: [] },
            execution: {
              workerPid: 1234,
              workerExitCode: 0,
              stderrTail: "",
              ffmpegStderrTail: "",
              cleanupActions: [],
              result: {
                jobId: req.jobId,
                status: "complete",
                outcome: "mp4_h264",
                outputPath: req.outputPath,
                wallMs: 25,
                framesRendered: 30,
                totalFrames: 30,
                warnings: [],
              },
            },
          };
        },
        cancel(jobId) {
          cancelledByRunner.push(jobId);
          return true;
        },
      },
      isCompositionValid: (projectId, compositionId, boundStageDir) => {
        if (projectId !== "proj_1") return false;
        if (compositionId === "comp_1") return validA && boundStageDir === fs.realpathSync(dirA);
        if (compositionId === "comp_2") return validB && boundStageDir === fs.realpathSync(dirB);
        return false;
      },
    });

    const jobA = queue.enqueue({
      sessionId: "sess_preview_b",
      title: "Comp A",
      request: {
        jobId: "job_a_1",
        projectId: "proj_1",
        compositionId: "comp_1",
        compositionTitle: "Comp A",
        stageDir: dirA,
        entryFile: "index.html",
        outputPath: path.join(dir, "a.mp4"),
        format: "mp4",
        quality: "standard",
        fps: { num: 30, den: 1 },
        strictness: "strict",
      },
    });
    const jobB = queue.enqueue({
      sessionId: "proj_1:comp_2",
      title: "Comp B",
      request: {
        jobId: "job_b_1",
        projectId: "proj_1",
        compositionId: "comp_2",
        compositionTitle: "Comp B",
        stageDir: dirB,
        entryFile: "index.html",
        outputPath: path.join(dir, "b.mov"),
        format: "mov",
        quality: "high",
        proresProfile: "4444",
        fps: { num: 24, den: 1 },
        strictness: "strict",
      },
    });

    assert.equal(queue.hasPendingOrActiveForScope("proj_1", "comp_1"), true);
    assert.equal(queue.hasPendingOrActiveForScope("proj_1", "comp_2"), true);

    // Removing Comp B cancels only Comp B's queued job and leaves Comp A untouched!
    validB = false;
    await queue.invalidateScope("proj_1", "comp_2", "composition_removed");
    const resB = await jobB.completion;
    assert.equal(resB.status, "cancelled");
    assert.equal(resB.errorReason, "composition_removed");
    assert.equal(queue.hasPendingOrActiveForScope("proj_1", "comp_2"), false);
    assert.equal(queue.hasPendingOrActiveForScope("proj_1", "comp_1"), true);

    unblockFirst();
    const resA = await jobA.completion;
    assert.equal(resA.status, "complete");
    await queue.shutdown();
  });
});

test("ProjectWorkspaceManager enforces 100-comp quota, Add-to-Project limit, 100-comp Save/Reopen, renderStatus lifecycle & partial batch reporting", async () => {
  await withTempDir(async (dir) => {
    const mgr = new ProjectWorkspaceManager(path.join(dir, "ws_base"));

    // ZIP containing 2 valid + 1 partial fragment
    const zipPath = path.join(dir, "pack.zip");
    buildSyntheticZip(zipPath, [
      { name: "scene_one/index.html", data: makeStandaloneHtml({ id: "s1" }) },
      { name: "scene_two/main.html", data: makeStandaloneHtml({ id: "s2", fps: 60 }) },
      { name: "partials/widget.html", data: `<div>widget</div>` },
    ]);

    const pending = await mgr.prepareZipPendingImport(zipPath, false);
    assert.equal(pending.candidates.length, 3);
    const detailsByRel = new Map(pending.candidateDetails.map((d) => [d.relPath, d]));
    assert.equal(detailsByRel.get("scene_one/index.html").classification, "standalone");
    assert.equal(detailsByRel.get("scene_one/index.html").defaultSelected, true);
    assert.equal(detailsByRel.get("scene_two/main.html").classification, "standalone");
    assert.equal(detailsByRel.get("partials/widget.html").classification, "partial_review");
    assert.equal(detailsByRel.get("partials/widget.html").defaultSelected, false);

    // Build 101 HTML files to test 10/50/70/100/101 composition quota enforcement
    const batchDir = path.join(dir, "batch101");
    fs.mkdirSync(batchDir, { recursive: true });
    const allPaths = [];
    for (let i = 0; i < 101; i++) {
      const fPath = path.join(batchDir, `comp_${String(i + 1).padStart(3, "0")}.html`);
      fs.writeFileSync(fPath, makeStandaloneHtml({ id: `c_${i + 1}` }));
      allPaths.push(fPath);
    }

    // Minimal fake previewManager stub checking lifecycle isolation without Electron BrowserWindow
    let activeMount = null;
    const fakePreviewManager = {
      getActiveSession: () => activeMount,
      async disposeActiveSession() { activeMount = null; },
      async openVerifiedDirectory(stageDir, opts) {
        const preflight = validateCompositionPreflight(stageDir, { entryFile: opts.entryFile });
        if (!preflight.ok) return { ok: false, preflight };
        activeMount = {
          sessionId: `mock-sess-${opts.compositionId}`,
          projectId: opts.projectId,
          compositionId: opts.compositionId,
          origin: "mf-asset://mock-sess",
          entryUrl: `mf-asset://mock-sess/${opts.entryFile}`,
          entryFile: opts.entryFile,
          title: opts.title,
          sourceMode: opts.sourceMode,
          importKind: opts.importKind,
          workingCopyModified: Boolean(opts.workingCopyModified),
          width: 640,
          height: 360,
          durationSec: 1,
          fps: { num: 30, den: 1 },
          totalFrames: 30,
          localAssets: [],
          assetTree: [],
          markersSec: [],
          preflight,
        };
        return { ok: true, session: activeMount };
      },
    };

    // 1. Replace with 10, 50, 70, and Add-to-Project approaching 100
    const res10 = await mgr.importBatchHtmlFiles(allPaths.slice(0, 10), {
      addToCurrent: false,
      previewManager: fakePreviewManager,
      invalidateProjectFn: async () => {},
    });
    assert.equal(res10.ok, true);
    assert.equal(res10.workspace.compositions.length, 10);

    const res70 = await mgr.importBatchHtmlFiles(allPaths.slice(0, 70), {
      addToCurrent: false,
      previewManager: fakePreviewManager,
      invalidateProjectFn: async () => {},
    });
    assert.equal(res70.ok, true);
    assert.equal(res70.workspace.compositions.length, 70);

    // Add 31 more (70 + 30 = 100 succeed, 101st fails cleanly with quota_exceeded)
    const addNear100 = await mgr.importBatchHtmlFiles(allPaths.slice(70, 101), {
      addToCurrent: true,
      previewManager: fakePreviewManager,
      invalidateProjectFn: async () => {},
    });
    assert.equal(addNear100.ok, true);
    assert.equal(addNear100.workspace.compositions.length, MAX_COMPOSITIONS_PER_PROJECT);
    assert.equal(addNear100.batchReport.length, 31);
    assert.equal(addNear100.batchReport.filter((r) => r.ok).length, 30);
    assert.equal(addNear100.batchReport[30].status, "quota_exceeded");
    assert.equal(addNear100.batchReport[30].errorCode, "PROJECT_TOO_MANY_COMPOSITIONS");

    // 2. Replace with 101 files at once -> 100 accepted, 101st explicitly rejected
    const batchRes = await mgr.importBatchHtmlFiles(allPaths, {
      addToCurrent: false,
      previewManager: fakePreviewManager,
      invalidateProjectFn: async () => {},
    });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.workspace.compositions.length, MAX_COMPOSITIONS_PER_PROJECT);
    assert.equal(batchRes.batchReport[100].status, "quota_exceeded");
    assert.equal(batchRes.batchReport[100].errorCode, "PROJECT_TOO_MANY_COMPOSITIONS");
    assert.ok(batchRes.workspace.compositions.every((c) => c.renderStatus === "ready"));

    // 3. Composition RenderStatus verification lifecycle & output verification rule
    const comp1 = batchRes.workspace.compositions[0];
    const comp2 = batchRes.workspace.compositions[1];
    const projectId = batchRes.workspace.projectId;
    const dummyOut = path.join(dir, "verified-output.mp4");
    fs.writeFileSync(dummyOut, "MP4-BYTES", "utf8");

    // Waiting in BatchOrchestrator -> "queued"
    mgr.syncQueueSnapshot(
      { version: 1, maxCapacity: 16, activeCount: 0, queuedCount: 0, counts: { queued: 0, rendering: 0, complete: 0, cancelled: 0, failed: 0 }, items: [] },
      {
        batchId: "b1", status: "running", totalRequested: 1, enqueuedCount: 0, renderingCount: 0, queuedCount: 0,
        waitingForCapacityCount: 1, activeOrQueuedInQueueCount: 0, maxQueueCapacity: 16,
        completedCount: 0, failedCount: 0, cancelledCount: 0, skippedCount: 0, lastTransitionNote: null,
        startedAtMs: Date.now(), finishedAtMs: null,
        jobs: [{ jobId: "j1", compositionId: comp1.compositionId, compositionTitle: comp1.title, format: "mp4", status: "waiting_submission", outputPath: dummyOut }],
        skippedItems: [],
      }
    );
    assert.equal(mgr.getSnapshot().compositions[0].renderStatus, "queued");
    assert.equal(mgr.getSnapshot().compositions[1].renderStatus, "ready", "Unrelated comp stays Siap");

    // Rendering -> "rendering"
    const baseItem = {
      jobId: "j1", sessionId: "s", projectId, compositionId: comp1.compositionId, title: comp1.title,
      format: "mp4", fps: { num: 30, den: 1 }, outputPath: dummyOut, boundStageDir: batchDir,
      status: "rendering", enqueuedAtMs: 1, startedAtMs: 2, finishedAtMs: null,
    };
    mgr.syncQueueSnapshot({ version: 2, maxCapacity: 16, activeCount: 1, queuedCount: 0, counts: { queued: 0, rendering: 1, complete: 0, cancelled: 0, failed: 0 }, items: [baseItem] });
    assert.equal(mgr.getSnapshot().compositions[0].renderStatus, "rendering");

    // Finalized verified output -> "rendered"
    mgr.recordJobOutcomeForComposition(baseItem, { jobId: "j1", status: "complete", outcome: "complete", outputPath: dummyOut, wallMs: 5, framesRendered: 3, totalFrames: 3, warnings: [] });
    mgr.syncQueueSnapshot({ version: 3, maxCapacity: 16, activeCount: 0, queuedCount: 0, counts: { queued: 0, rendering: 0, complete: 1, cancelled: 0, failed: 0 }, items: [] });
    assert.equal(mgr.getSnapshot().compositions[0].renderStatus, "rendered");

    // Missing output file must NEVER falsely mark "rendered" (becomes "failed")
    const missingItem = { ...baseItem, jobId: "j2", compositionId: comp2.compositionId, outputPath: path.join(dir, "missing.mp4") };
    mgr.recordJobOutcomeForComposition(missingItem, { jobId: "j2", status: "complete", outcome: "complete", outputPath: path.join(dir, "missing.mp4"), wallMs: 5, framesRendered: 3, totalFrames: 3, warnings: [] });
    mgr.syncQueueSnapshot({ version: 4, maxCapacity: 16, activeCount: 0, queuedCount: 0, counts: { queued: 0, rendering: 0, complete: 1, cancelled: 0, failed: 0 }, items: [] });
    assert.equal(mgr.getSnapshot().compositions[1].renderStatus, "failed");

    // Re-rendering previously failed comp2 -> queued -> rendering -> rendered without altering comp1 ("rendered")
    const rerenderItem = { ...baseItem, jobId: "j2-retry", compositionId: comp2.compositionId, status: "queued" };
    mgr.syncQueueSnapshot({ version: 5, maxCapacity: 16, activeCount: 0, queuedCount: 1, counts: { queued: 1, rendering: 0, complete: 1, cancelled: 0, failed: 0 }, items: [rerenderItem] });
    assert.equal(mgr.getSnapshot().compositions[1].renderStatus, "queued");
    assert.equal(mgr.getSnapshot().compositions[0].renderStatus, "rendered");
    mgr.recordJobOutcomeForComposition(rerenderItem, { jobId: "j2-retry", status: "complete", outcome: "complete", outputPath: dummyOut, wallMs: 5, framesRendered: 3, totalFrames: 3, warnings: [] });
    mgr.syncQueueSnapshot({ version: 6, maxCapacity: 16, activeCount: 0, queuedCount: 0, counts: { queued: 0, rendering: 0, complete: 2, cancelled: 0, failed: 0 }, items: [] });
    assert.equal(mgr.getSnapshot().compositions[1].renderStatus, "rendered");

    // 4. Save and Reopen 100-composition .mfproj (schemaVersion upgrades cleanly to 2, session status resets to "ready")
    const proj100Path = path.join(dir, "project_100.mfproj");
    const saved100 = await mgr.saveWorkspaceToPath({
      targetMfprojPath: proj100Path,
      appVersion: "2.0.0-alpha.1",
      projectTitle: "Batch 100",
      activeExportSettingsOverride: comp1.exportSettings,
    });
    assert.equal(saved100.outcome.manifest.compositions.length, 100);
    await mgr.closeWorkspace(async () => {}, fakePreviewManager);

    const reopened100 = await mgr.openWorkspaceFromPath({
      mfprojPath: proj100Path,
      previewManager: fakePreviewManager,
      invalidateProjectFn: async () => {},
    });
    assert.equal(reopened100.ok, true);
    assert.equal(reopened100.workspace.schemaVersion, 2);
    assert.equal(reopened100.workspace.compositions.length, 100);
    assert.ok(reopened100.workspace.compositions.every((c) => c.renderStatus === "ready"));

    // Clean up staged pending scan dir & workspace
    await mgr.closeWorkspace(async () => {}, fakePreviewManager);
    fs.rmSync(pending.workingDir, { recursive: true, force: true });
  });
});

test("Folder import (1-file & multi-file) admits external Google Fonts compositions for offline snapshot resolution & composition switching", async () => {
  await withTempDir(async (dir) => {
    const fontsHtml = (id) => `<!doctype html>
<html>
<head>
  <meta charset="UTF-8" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@700&display=swap" rel="stylesheet" />
</head>
<body>
  <div id="root" data-composition-id="${id}" data-start="0" data-duration="2" data-width="1280" data-height="720" data-fps="60"></div>
  <script>window.__hf = { duration: 2, seek: () => {} }; window.__timelines = { main: { duration: () => 2, seek: () => {} } };</script>
</body>
</html>`;

    let activeMount = null;
    const fakePreviewManager = {
      getActiveSession: () => activeMount,
      async disposeActiveSession() { activeMount = null; },
      async openVerifiedDirectory(stageDir, opts) {
        const preflight = validateCompositionPreflight(stageDir, { entryFile: opts.entryFile });
        if (!preflight.ok) return { ok: false, preflight };
        activeMount = {
          sessionId: `mock-sess-${opts.compositionId}`,
          projectId: opts.projectId,
          compositionId: opts.compositionId,
          origin: "mf-asset://mock-sess",
          entryUrl: `mf-asset://mock-sess/${opts.entryFile}`,
          entryFile: opts.entryFile,
          title: opts.title,
          sourceMode: opts.sourceMode,
          importKind: opts.importKind,
          workingCopyModified: Boolean(opts.workingCopyModified),
          width: 1280,
          height: 720,
          durationSec: 2,
          fps: { num: 60, den: 1 },
          totalFrames: 120,
          localAssets: [],
          assetTree: [],
          markersSec: [],
          preflight,
        };
        return { ok: true, session: activeMount };
      },
    };

    const mgr = new ProjectWorkspaceManager(path.join(dir, "ws-fonts"));

    // 1. Single-file folder with Google Fonts enters workspace ready for Approve & Snapshot Offline
    const folder1 = path.join(dir, "folder-single-fonts");
    fs.mkdirSync(folder1, { recursive: true });
    fs.writeFileSync(path.join(folder1, "ai_studio_code.html"), fontsHtml("main"));
    const pending1 = mgr.prepareFolderPendingImport(folder1, false);
    assert.equal(pending1.candidates.length, 1);
    const res1 = await mgr.commitPendingCandidates(pending1, [pending1.candidates[0]], {
      previewManager: fakePreviewManager,
      invalidateProjectFn: async () => {},
    });
    assert.equal(res1.ok, false);
    assert.equal(res1.needsDependencyResolution, true);
    assert.equal(res1.workspace.compositions.length, 1);
    assert.equal(res1.workspace.activeCompositionId, "comp-1");
    assert.equal(res1.batchReport[0].ok, true);
    const consent1 = mgr.getExternalConsentState("comp-1");
    assert.ok(consent1?.pendingCandidates.some((c) => c.hostname === "fonts.googleapis.com"));

    // 2. Two-file folder with Google Fonts + 1 hard-blocked SharedWorker file:
    //    both Google Fonts compositions enter workspace (2/3 imported), while SharedWorker fails preflight_blocked
    const folder2 = path.join(dir, "folder-multi-fonts");
    fs.mkdirSync(folder2, { recursive: true });
    fs.writeFileSync(path.join(folder2, "ai_studio_code.html"), fontsHtml("c1"));
    fs.writeFileSync(path.join(folder2, "ai_studio_code (2).html"), fontsHtml("c2"));
    fs.writeFileSync(
      path.join(folder2, "hard_blocked.html"),
      `<!doctype html><html><body><script>new SharedWorker("./w.js");</script></body></html>`
    );

    const pending2 = mgr.prepareFolderPendingImport(folder2, false);
    assert.equal(pending2.candidates.length, 3);
    const candMap = new Map(pending2.candidateDetails.map((d) => [d.relPath, d]));
    assert.equal(candMap.get("ai_studio_code.html").needsDependencyResolution, true);
    assert.equal(candMap.get("hard_blocked.html").needsDependencyResolution, false);

    const res2 = await mgr.commitPendingCandidates(
      pending2,
      ["ai_studio_code.html", "ai_studio_code (2).html", "hard_blocked.html"],
      {
        previewManager: fakePreviewManager,
        invalidateProjectFn: async () => {},
      }
    );
    assert.equal(res2.ok, false);
    assert.equal(res2.needsDependencyResolution, true);
    assert.equal(res2.error, undefined);
    assert.equal(res2.workspace.compositions.length, 2);
    assert.equal(res2.workspace.activeCompositionId, "comp-1");
    assert.equal(res2.batchReport.filter((r) => r.ok).length, 2);
    assert.equal(res2.batchReport[2].status, "preflight_blocked");

    // 3. Switching active composition to blocked comp-2 works cleanly without throwing
    //    AND Opsi B surfaces fonts.gstatic.com [font] companion + project-wide pending count = 2
    const switched = await mgr.switchActiveComposition("comp-2", fakePreviewManager);
    assert.equal(switched.session, null);
    assert.ok(switched.preflight);
    assert.equal(switched.dependencyStatus?.compositionId, "comp-2");
    assert.equal(mgr.getActiveWorkspace()?.activeCompositionId, "comp-2");
    const consent2 = mgr.getExternalConsentState("comp-2");
    assert.ok(consent2?.pendingCandidates.some((c) => c.hostname === "fonts.googleapis.com"));
    assert.ok(
      consent2?.pendingCandidates.some(
        (c) => c.hostname === "fonts.gstatic.com" && c.resourceTypes.includes("font")
      )
    );
    assert.equal(consent2?.projectPendingCompositionsCount, 2);

    await mgr.closeWorkspace(async () => {}, fakePreviewManager);
  });
});
