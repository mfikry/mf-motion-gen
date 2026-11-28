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

test("saveProjectArchive enforces cumulative file (<=999) and >50 composition limits across multiple compositions", async () => {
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

    // 51 compositions rejected cleanly
    const fiftyOneDir = path.join(dir, "single");
    fs.mkdirSync(fiftyOneDir, { recursive: true });
    fs.writeFileSync(path.join(fiftyOneDir, "index.html"), makeStandaloneHtml());
    const preSingle = validateCompositionPreflight(fiftyOneDir, { entryFile: "index.html" });
    const tooManyItems = Array.from({ length: MAX_COMPOSITIONS_PER_PROJECT + 1 }, (_, idx) => ({
      compositionId: `comp_${idx + 1}`,
      compositionTitle: `C${idx + 1}`,
      importKind: "paste",
      sourceMode: "working_copy",
      stageDir: fiftyOneDir,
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

test("ProjectWorkspaceManager enforces 50-comp quota, partial batch reporting, and synthetic ZIP candidate prep", async () => {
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

    // Build 50 trivial HTML files to verify composition quota enforcement
    const fiftyDir = path.join(dir, "fifty");
    fs.mkdirSync(fiftyDir, { recursive: true });
    const fiftyPaths = [];
    for (let i = 0; i < 51; i++) {
      const fPath = path.join(fiftyDir, `comp_${i}.html`);
      fs.writeFileSync(fPath, makeStandaloneHtml({ id: `c_${i}` }));
      fiftyPaths.push(fPath);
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
          sessionId: "mock-sess",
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

    const batchRes = await mgr.importBatchHtmlFiles(fiftyPaths, {
      addToCurrent: false,
      previewManager: fakePreviewManager,
      invalidateProjectFn: async () => {},
    });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.workspace.compositions.length, MAX_COMPOSITIONS_PER_PROJECT);
    assert.equal(batchRes.batchReport[50].status, "quota_exceeded");
    assert.equal(batchRes.batchReport[50].errorCode, "PROJECT_TOO_MANY_COMPOSITIONS");

    // Clean up staged pending scan dir & workspace
    await mgr.closeWorkspace(async () => {}, fakePreviewManager);
    fs.rmSync(pending.workingDir, { recursive: true, force: true });
  });
});
