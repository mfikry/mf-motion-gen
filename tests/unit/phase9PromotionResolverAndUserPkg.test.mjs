import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { computeFileSha256Sync } from "../../dist/main/import/sessionFsUtils.js";
import { ProjectWorkspaceManager } from "../../dist/main/project/projectWorkspaceManager.js";
import {
  computeCompositionParityBinding,
  mintVerifiedParityEvidence,
} from "../../dist/main/verification/compositionParityVerifier.js";
import { APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR } from "../../dist/main/verification/visualParity.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

function createStubPreviewManager() {
  let active = null;
  let seq = 0;
  return {
    disposeCallCount: 0,
    mountCallCount: 0,
    getActiveSession() {
      return active;
    },
    async disposeActiveSession() {
      this.disposeCallCount += 1;
      active = null;
    },
    async openVerifiedDirectory(stageDir, opts) {
      this.mountCallCount += 1;
      const sessionId = `stub-sess-${++seq}`;
      active = {
        sessionId,
        projectId: opts.projectId,
        compositionId: opts.compositionId,
        origin: `mf-asset://${sessionId}`,
        entryUrl: `mf-asset://${sessionId}/${opts.entryFile}`,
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
        preflight: {
          ok: true,
          stageDir,
          entryPath: path.join(stageDir, opts.entryFile),
          blockers: [],
          warnings: [],
          checkedLocalAssets: [],
          checkedStylesheets: [],
          externalReferences: [],
          elapsedMs: 1,
        },
      };
      return { ok: true, session: active };
    },
  };
}

describe("Sprint 9 Phase 9C & 9D — Promotion, User Package, On-Demand Resolver & Queue Lock", () => {
  let tmpRoot;

  before(() => {
    const tmpParent = path.join(repoRoot, "tmp");
    fs.mkdirSync(tmpParent, { recursive: true });
    tmpRoot = fs.mkdtempSync(path.join(tmpParent, "unit-s9-phase9cd-"));
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("S9-24/25: promotes original_file -> working_copy keeping source HTML & data.json untouched, and rolls back cleanly on failure", async () => {
    const srcDir = path.join(tmpRoot, "orig-src-anime");
    fs.mkdirSync(srcDir, { recursive: true });
    const origHtmlPath = path.join(srcDir, "index.html");
    const origDataPath = path.join(srcDir, "data.json");
    fs.writeFileSync(origDataPath, JSON.stringify({ label: "Sprint9" }));
    fs.writeFileSync(
      origHtmlPath,
      `<!doctype html><html><head>
        <script src="https://cdn.jsdelivr.net/npm/animejs@4.5.0/dist/bundles/anime.umd.min.js"></script>
      </head><body><script>fetch("./data.json"); window.__timelines={main:{}}</script></body></html>`
    );

    const origHtmlShaBefore = computeFileSha256Sync(origHtmlPath);
    const origDataShaBefore = computeFileSha256Sync(origDataPath);

    const wsMgr = new ProjectWorkspaceManager(path.join(tmpRoot, "ws-promo"), {
      dependencyCacheDir: path.join(tmpRoot, "cache-promo"),
    });
    const stubPreview = createStubPreviewManager();

    const opened = await wsMgr.replaceWithSingleOriginalHtml(origHtmlPath, stubPreview, async () => {});
    assert.equal(opened.ok, false);
    assert.equal(opened.needsDependencyResolution, true);
    assert.equal(stubPreview.getActiveSession(), null, "Blocked CDN HTML must NOT mount in Preview");

    const status = wsMgr.getCompositionDependencyStatus("comp-1", false);
    assert.ok(status.uxStates.includes("original_file_resolve_requires_promotion"));
    assert.ok(status.uxStates.includes("bundled_catalog_available"));

    const animeFinding = status.scan.findings.find((f) => f.packageName === "animejs");
    assert.ok(animeFinding);

    // 1. Test simulated apply failure rollback preserves original_file & leaves no partial staging
    const previewFail = await wsMgr.previewDependencyResolution(
      { compositionId: "comp-1", findingId: animeFinding.id },
      () => false
    );
    assert.equal(previewFail.ok, true);
    assert.ok(previewFail.preview.diffText.includes("./.mf-deps/animejs/4.5.0/"));

    const failedApply = await wsMgr.applyPendingDependencyOperation({
      proposalId: previewFail.preview.proposalId,
      previewManager: stubPreview,
      hasPendingOrActiveRender: () => false,
      simulateWriteFailureForTest: true,
    });
    assert.equal(failedApply.ok, false);
    assert.equal(wsMgr.getActiveComposition().sourceMode, "original_file");
    assert.equal(stubPreview.getActiveSession(), null);
    assert.equal(computeFileSha256Sync(origHtmlPath), origHtmlShaBefore);

    // 2. Real apply promotes cleanly to working_copy, preserves data.json, and mounts Preview
    const previewOk = await wsMgr.previewDependencyResolution(
      { compositionId: "comp-1", findingId: animeFinding.id },
      () => false
    );
    assert.equal(previewOk.ok, true);
    const applied = await wsMgr.applyPendingDependencyOperation({
      proposalId: previewOk.preview.proposalId,
      previewManager: stubPreview,
      hasPendingOrActiveRender: () => false,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.promotedToWorkingCopy, true);
    assert.equal(applied.preflightOk, true);
    assert.ok(stubPreview.getActiveSession(), "Resolved working copy must mount in Preview");

    const comp = wsMgr.getActiveComposition();
    assert.equal(comp.sourceMode, "working_copy");
    assert.ok(fs.existsSync(path.join(comp.stageDir, "data.json")));
    assert.ok(fs.existsSync(path.join(comp.stageDir, ".mf-deps", "deps.lock.json")));
    assert.equal(computeFileSha256Sync(origHtmlPath), origHtmlShaBefore, "Original HTML MUST remain byte-identical");
    assert.equal(computeFileSha256Sync(origDataPath), origDataShaBefore);
  });

  it("S9-13/26: attaches local GSAP via User-Provided Package and enforces render queue lock", async () => {
    const gsapSrcPath = path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js");
    assert.ok(fs.existsSync(gsapSrcPath), "Existing test fixture gsap.min.js missing");

    const srcDir = path.join(tmpRoot, "orig-gsap");
    fs.mkdirSync(srcDir, { recursive: true });
    const htmlPath = path.join(srcDir, "scene.html");
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><head>
        <script src="https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js"></script>
      </head><body><script>window.__timelines={main:{}}</script></body></html>`
    );
    const origSha = computeFileSha256Sync(htmlPath);

    const wsMgr = new ProjectWorkspaceManager(path.join(tmpRoot, "ws-gsap"), {
      dependencyCacheDir: path.join(tmpRoot, "cache-gsap"),
    });
    const stubPreview = createStubPreviewManager();

    const opened = await wsMgr.replaceWithSingleOriginalHtml(htmlPath, stubPreview, async () => {});
    assert.equal(opened.dependencyStatus.uxStates.includes("gsap_deferred_by_policy"), true);

    // S9-26: Locked while render job active/queued
    assert.throws(
      () => wsMgr.promoteOriginalCompositionToWorkingCopy("comp-1", () => true),
      /RENDER_QUEUE_LOCKED/
    );
    const lockedAttach = await wsMgr.previewUserPackageAttachment(
      { compositionId: "comp-1", filePath: gsapSrcPath, targetPackageName: "gsap" },
      () => true
    );
    assert.equal(lockedAttach.ok, false);

    // Unlock and attach GSAP cleanly
    const previewAttach = await wsMgr.previewUserPackageAttachment(
      { compositionId: "comp-1", filePath: gsapSrcPath, targetPackageName: "gsap" },
      () => false
    );
    assert.equal(previewAttach.ok, true);
    assert.ok(previewAttach.preview.diffText.includes("gsap.min.js"));

    const applyAttach = await wsMgr.applyPendingDependencyOperation({
      proposalId: previewAttach.preview.proposalId,
      previewManager: stubPreview,
      hasPendingOrActiveRender: () => false,
    });
    assert.equal(applyAttach.ok, true);
    assert.equal(applyAttach.preflightOk, true);
    assert.equal(computeFileSha256Sync(htmlPath), origSha);
    assert.equal(applyAttach.dependencyStatus.hasPortableLock, true);
  });

  it("S9-21/22/23 & S9-05: enforces on-demand consent, allowlist, SHA-256 verification, redirect blocking, and GLTFLoader importmap resolution", async () => {
    const threePackRoot = path.join(repoRoot, "resources", "deps-catalog", "three", "0.187.0");
    assert.ok(fs.existsSync(threePackRoot));

    const gltfContent = Buffer.from("// curated GLTFLoader stub matched to manifest hash in override");
    const manifestJson = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "resources", "deps-catalog", "catalog-manifest.json"), "utf8")
    );
    const gltfPkg = manifestJson.packages.find((p) => p.id === "three@0.187.0#GLTFLoader");
    assert.ok(gltfPkg);

    // Serve minimal mock CDN payloads using actual SHA-256 or build a local catalog copy for exact SHA test
    // Compute exact real content buffers whose SHA matches a custom test catalog dir so HTTP server tests exact SHA + tamper + redirect!
    const customCatalogDir = path.join(tmpRoot, "test-catalog");
    fs.cpSync(path.join(repoRoot, "resources", "deps-catalog"), customCatalogDir, { recursive: true });

    const mockPayloads = {
      "examples/jsm/loaders/GLTFLoader.js": Buffer.from(
        "import * as THREE from 'three'; export class GLTFLoader { constructor() {} }"
      ),
      "examples/jsm/utils/BufferGeometryUtils.js": Buffer.from("export function toTrianglesDrawMode(g){return g;}"),
      "examples/jsm/utils/SkeletonUtils.js": Buffer.from("export function clone(o){return o;}"),
    };
    const testManifest = JSON.parse(fs.readFileSync(path.join(customCatalogDir, "catalog-manifest.json"), "utf8"));
    const testGltfEntry = testManifest.packages.find((p) => p.id === "three@0.187.0#GLTFLoader");
    for (const fSpec of testGltfEntry.files) {
      const buf = mockPayloads[fSpec.targetRelPath];
      fSpec.sha256 = crypto.createHash("sha256").update(buf).digest("hex");
      fSpec.sizeBytes = buf.length;
    }
    fs.writeFileSync(path.join(customCatalogDir, "catalog-manifest.json"), JSON.stringify(testManifest, null, 2));

    let requestCount = 0;
    let mode = "ok";
    const server = http.createServer((req, res) => {
      requestCount += 1;
      const reqUrl = req.url ?? "/";
      if (mode === "redirect_evil") {
        res.statusCode = 302;
        res.setHeader("Location", "https://evil.example.com/payload.js");
        res.end();
        return;
      }
      if (mode === "tamper") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/javascript");
        res.end("TAMPERED_BYTECODE()");
        return;
      }
      for (const [sub, buf] of Object.entries(mockPayloads)) {
        if (reqUrl.endsWith("/" + sub)) {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/javascript");
          res.end(buf);
          return;
        }
      }
      res.statusCode = 404;
      res.end("Not found");
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const cacheDir = path.join(tmpRoot, "cache-ondemand");
      const wsMgr = new ProjectWorkspaceManager(path.join(tmpRoot, "ws-ondemand"), {
        catalogDir: customCatalogDir,
        dependencyCacheDir: cacheDir,
      });

      // Reject unlisted & GSAP & OrbitControls & wildcards/ranges & disallowed hosts strictly
      await assert.rejects(
        () => wsMgr.onDemandResolver.resolveCuratedOnDemand({ packageName: "gsap", exactVersion: "3.12.5", userApproved: true }),
        /deferred/i
      );
      await assert.rejects(
        () =>
          wsMgr.onDemandResolver.resolveCuratedOnDemand({
            packageName: "three",
            exactVersion: "0.187.0",
            subpath: "examples/jsm/controls/OrbitControls.js",
            userApproved: true,
          }),
        /out of Sprint 9/i
      );
      await assert.rejects(
        () =>
          wsMgr.onDemandResolver.resolveCuratedOnDemand({
            packageName: "lodash",
            exactVersion: "4.17.21",
            sourceUrl: "https://cdn.jsdelivr.net/npm/lodash@4.17.21/lodash.min.js",
            userApproved: true,
          }),
        /not in the curated Sprint 9 allowlist/i
      );
      await assert.rejects(
        () =>
          wsMgr.onDemandResolver.resolveCuratedOnDemand({
            packageName: "three",
            exactVersion: "latest",
            subpath: "examples/jsm/loaders/GLTFLoader.js",
            sourceUrl: "https://cdn.jsdelivr.net/npm/three@latest/examples/jsm/loaders/GLTFLoader.js",
            userApproved: true,
          }),
        /exact pinned semver/i
      );
      await assert.rejects(
        () =>
          wsMgr.onDemandResolver.resolveCuratedOnDemand({
            packageName: "three",
            exactVersion: "^0.187.0",
            subpath: "examples/jsm/loaders/GLTFLoader.js",
            userApproved: true,
          }),
        /exact pinned semver/i
      );
      await assert.rejects(
        () =>
          wsMgr.onDemandResolver.resolveCuratedOnDemand({
            packageName: "three",
            exactVersion: "0.186.0",
            subpath: "examples/jsm/loaders/GLTFLoader.js",
            sourceUrl: "https://unpkg.com/three@0.186.0/examples/jsm/loaders/GLTFLoader.js",
            userApproved: true,
          }),
        /not in the curated Sprint 9 allowlist/i
      );
      await assert.rejects(
        () =>
          wsMgr.onDemandResolver.resolveCuratedOnDemand({
            packageName: "three",
            exactVersion: "0.187.0",
            subpath: "examples/jsm/hacked/FakeGLTFLoader.js",
            userApproved: true,
          }),
        /not in the curated Sprint 9 allowlist/i
      );
      await assert.rejects(
        () =>
          wsMgr.onDemandResolver.resolveCuratedOnDemand({
            packageName: "three",
            exactVersion: "0.187.0",
            subpath: "examples/jsm/loaders/GLTFLoader.js",
            sourceUrl: "https://cdnjs.cloudflare.com/ajax/libs/three.js/0.187.0/three.min.js",
            userApproved: true,
          }),
        /not in curated allowlisted CDN hosts/i
      );

      // Reject without user consent (0 HTTP requests sent)
      await assert.rejects(
        () =>
          wsMgr.onDemandResolver.resolveCuratedOnDemand({
            packageName: "three",
            exactVersion: "0.187.0",
            subpath: "examples/jsm/loaders/GLTFLoader.js",
            userApproved: false,
            overrideSourceUrlsForTest: {
              "examples/jsm/loaders/GLTFLoader.js": [`${baseUrl}/examples/jsm/loaders/GLTFLoader.js`],
              "examples/jsm/utils/BufferGeometryUtils.js": [`${baseUrl}/examples/jsm/utils/BufferGeometryUtils.js`],
              "examples/jsm/utils/SkeletonUtils.js": [`${baseUrl}/examples/jsm/utils/SkeletonUtils.js`],
            },
            allowLocalHttpForTest: true,
          }),
        /CONSENT_REQUIRED/
      );
      assert.equal(requestCount, 0, "Zero network requests allowed before user consent");

      // Redirect attack rejected
      mode = "redirect_evil";
      await assert.rejects(
        () =>
          wsMgr.onDemandResolver.resolveCuratedOnDemand({
            packageName: "three",
            exactVersion: "0.187.0",
            subpath: "examples/jsm/loaders/GLTFLoader.js",
            userApproved: true,
            overrideSourceUrlsForTest: {
              "examples/jsm/loaders/GLTFLoader.js": [`${baseUrl}/examples/jsm/loaders/GLTFLoader.js`],
              "examples/jsm/utils/BufferGeometryUtils.js": [`${baseUrl}/examples/jsm/utils/BufferGeometryUtils.js`],
              "examples/jsm/utils/SkeletonUtils.js": [`${baseUrl}/examples/jsm/utils/SkeletonUtils.js`],
            },
            allowLocalHttpForTest: true,
          }),
        /not in curated allowlisted CDN hosts/i
      );

      // Integrity tamper rejected
      mode = "tamper";
      await assert.rejects(
        () =>
          wsMgr.onDemandResolver.resolveCuratedOnDemand({
            packageName: "three",
            exactVersion: "0.187.0",
            subpath: "examples/jsm/loaders/GLTFLoader.js",
            userApproved: true,
            overrideSourceUrlsForTest: {
              "examples/jsm/loaders/GLTFLoader.js": [`${baseUrl}/examples/jsm/loaders/GLTFLoader.js`],
              "examples/jsm/utils/BufferGeometryUtils.js": [`${baseUrl}/examples/jsm/utils/BufferGeometryUtils.js`],
              "examples/jsm/utils/SkeletonUtils.js": [`${baseUrl}/examples/jsm/utils/SkeletonUtils.js`],
            },
            allowLocalHttpForTest: true,
          }),
        /SHA-256 verification failed/
      );
      assert.equal(fs.existsSync(path.join(cacheDir, "packages", "three")), false);

      // Valid download after explicit consent -> cached, then 2nd resolve works offline with 0 new requests
      mode = "ok";
      const srcDir = path.join(tmpRoot, "orig-three-gltf");
      fs.mkdirSync(srcDir, { recursive: true });
      const htmlPath = path.join(srcDir, "index.html");
      fs.writeFileSync(
        htmlPath,
        `<!doctype html><html><head>
          <script type="importmap">
            {
              "imports": {
                "three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.min.js",
                "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/"
              }
            }
          </script>
        </head><body>
          <script type="module">
            import * as THREE from "three";
            import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
            window.renderFrame = () => ({ THREE, GLTFLoader });
          </script>
        </body></html>`
      );

      const stubPreview = createStubPreviewManager();
      await wsMgr.replaceWithSingleOriginalHtml(htmlPath, stubPreview, async () => {});
      const status1 = wsMgr.getCompositionDependencyStatus("comp-1", false);
      const gltfFinding = status1.scan.findings.find((f) => f.rawSpecifier.includes("GLTFLoader"));
      const coreFinding = status1.scan.findings.find((f) => f.rawSpecifier.includes("three.module"));
      assert.ok(gltfFinding && coreFinding);

      // Consent check via previewDependencyResolution returns consentRequired when !userApproved
      const needsConsent = await wsMgr.previewDependencyResolution(
        { compositionId: "comp-1", findingId: gltfFinding.id, userApproved: false },
        () => false
      );
      assert.equal(needsConsent.ok, false);
      assert.equal(needsConsent.consentRequired, true);

      // Approve download + apply
      const approvedPrev = await wsMgr.previewDependencyResolution(
        {
          compositionId: "comp-1",
          findingId: gltfFinding.id,
          userApproved: true,
          overrideTestResolverOpts: {
            overrideSourceUrlsForTest: {
              "examples/jsm/loaders/GLTFLoader.js": [`${baseUrl}/examples/jsm/loaders/GLTFLoader.js`],
              "examples/jsm/utils/BufferGeometryUtils.js": [`${baseUrl}/examples/jsm/utils/BufferGeometryUtils.js`],
              "examples/jsm/utils/SkeletonUtils.js": [`${baseUrl}/examples/jsm/utils/SkeletonUtils.js`],
            },
            allowLocalHttpForTest: true,
          },
        },
        () => false
      );
      assert.equal(approvedPrev.ok, true);
      const reqsAfterFirst = requestCount;
      assert.ok(reqsAfterFirst >= 3);

      const applyGltf = await wsMgr.applyPendingDependencyOperation({
        proposalId: approvedPrev.preview.proposalId,
        previewManager: stubPreview,
        hasPendingOrActiveRender: () => false,
      });
      assert.equal(applyGltf.ok, true);

      // Now resolve bundled three@0.187.0 core -> completes full offline preflight & mounts!
      const status2 = wsMgr.getCompositionDependencyStatus("comp-1", false);
      const coreFinding2 = status2.scan.findings.find((f) => f.rawSpecifier.includes("three.module"));
      const corePrev = await wsMgr.previewDependencyResolution(
        { compositionId: "comp-1", findingId: coreFinding2.id },
        () => false
      );
      assert.equal(corePrev.ok, true);
      const applyCore = await wsMgr.applyPendingDependencyOperation({
        proposalId: corePrev.preview.proposalId,
        previewManager: stubPreview,
        hasPendingOrActiveRender: () => false,
      });
      assert.equal(applyCore.ok, true);
      assert.equal(applyCore.preflightOk, true);
      assert.equal(applyCore.dependencyStatus.renderReadiness, "preview_available_export_not_verified");

      // Render Ready Evidence Gate: rejects forged/failing evidence, transitions to render_ready ONLY with valid bound evidence,
      // and invalidates back to preview_available_export_not_verified upon export settings, lockfile, or source mutations!
      const compRec = wsMgr.getActiveComposition();
      const binding = computeCompositionParityBinding({
        projectId: compRec.projectId,
        compositionId: compRec.compositionId,
        stageDir: compRec.stageDir,
        width: compRec.width,
        height: compRec.height,
        exportSettings: compRec.exportSettings,
      });

      const validSamples = [
        { label: "first", frameIndex: 0, timeSec: 0, maePerChannel: 0.5, rmsePerChannel: 0.7, pctWithinTol2: 99, pctWithinTol5: 100, ssimAll: 0.998, psnrDb: 45, psnrInfinite: false },
        { label: "middle", frameIndex: 15, timeSec: 0.5, maePerChannel: 0.5, rmsePerChannel: 0.7, pctWithinTol2: 99, pctWithinTol5: 100, ssimAll: 0.998, psnrDb: 45, psnrInfinite: false },
        { label: "last", frameIndex: 29, timeSec: 0.966, maePerChannel: 0.5, rmsePerChannel: 0.7, pctWithinTol2: 99, pctWithinTol5: 100, ssimAll: 0.998, psnrDb: 45, psnrInfinite: false },
      ];
      assert.throws(
        () =>
          mintVerifiedParityEvidence({
            binding,
            approvedThreshold: APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR.MP4_H264,
            samples: [
              { ...validSamples[0], ssimAll: 0.5, maePerChannel: 20, pctWithinTol5: 50 },
              validSamples[1],
              validSamples[2],
            ],
          }),
        /PARITY_GATE_FAILED/
      );

      const { evidence } = mintVerifiedParityEvidence({
        binding,
        approvedThreshold: APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR.MP4_H264,
        samples: validSamples,
      });
      assert.throws(
        () => wsMgr.attachAutomatedParityEvidence("comp-1", { ...evidence, sourceContentSha256: "deadbeef" }),
        /PARITY_EVIDENCE_INVALID/
      );

      const readyStatus = wsMgr.attachAutomatedParityEvidence("comp-1", evidence);
      assert.equal(readyStatus.renderReadiness, "render_ready");

      // 1) Mutating export configuration invalidates Render Ready -> Preview Available — Export Not Verified
      wsMgr.updateCompositionExportSettings("comp-1", {
        ...compRec.exportSettings,
        quality: "high",
      });
      assert.equal(
        wsMgr.getCompositionDependencyStatus("comp-1", false).renderReadiness,
        "preview_available_export_not_verified"
      );

      // Re-verify under updated export profile, then 2) mutate deps.lock.json -> invalidates
      const binding2 = computeCompositionParityBinding({
        projectId: compRec.projectId,
        compositionId: compRec.compositionId,
        stageDir: compRec.stageDir,
        width: compRec.width,
        height: compRec.height,
        exportSettings: wsMgr.getActiveComposition().exportSettings,
      });
      const ev2 = mintVerifiedParityEvidence({
        binding: binding2,
        approvedThreshold: APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR.MP4_H264,
        samples: validSamples,
      }).evidence;
      assert.equal(wsMgr.attachAutomatedParityEvidence("comp-1", ev2).renderReadiness, "render_ready");

      const lockPath = path.join(compRec.stageDir, ".mf-deps", "deps.lock.json");
      fs.chmodSync(lockPath, 0o644);
      fs.writeFileSync(lockPath, fs.readFileSync(lockPath, "utf8") + "\n");
      assert.equal(
        wsMgr.getCompositionDependencyStatus("comp-1", false).renderReadiness,
        "preview_available_export_not_verified"
      );

      // Re-verify, then 3) mutate source HTML content -> invalidates
      const binding3 = computeCompositionParityBinding({
        projectId: compRec.projectId,
        compositionId: compRec.compositionId,
        stageDir: compRec.stageDir,
        width: compRec.width,
        height: compRec.height,
        exportSettings: wsMgr.getActiveComposition().exportSettings,
      });
      const ev3 = mintVerifiedParityEvidence({
        binding: binding3,
        approvedThreshold: APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR.MP4_H264,
        samples: validSamples,
      }).evidence;
      assert.equal(wsMgr.attachAutomatedParityEvidence("comp-1", ev3).renderReadiness, "render_ready");

      const htmlTarget = path.join(compRec.stageDir, compRec.entryFile);
      fs.chmodSync(htmlTarget, 0o644);
      fs.writeFileSync(htmlTarget, fs.readFileSync(htmlTarget, "utf8") + "\n<!-- modified -->");
      assert.equal(
        wsMgr.getCompositionDependencyStatus("comp-1", false).renderReadiness,
        "preview_available_export_not_verified"
      );

      // Re-verifying cache hit makes zero new HTTP requests
      const cachedHit = await wsMgr.onDemandResolver.resolveCuratedOnDemand({
        packageName: "three",
        exactVersion: "0.187.0",
        subpath: "examples/jsm/loaders/GLTFLoader.js",
        userApproved: false,
      });
      assert.equal(cachedHit.fromCache, true);
      assert.equal(requestCount, reqsAfterFirst);
    } finally {
      server.close();
    }
  });

  it("Rollback Hardening: mounted working_copy restores files, lockfile, Preview session, and workspace on multi-stage failure", async () => {
    const srcDir = path.join(tmpRoot, "mounted-rb-src");
    fs.mkdirSync(srcDir, { recursive: true });
    const dataPath = path.join(srcDir, "data.json");
    const htmlPath = path.join(srcDir, "index.html");
    fs.writeFileSync(dataPath, JSON.stringify({ step: 1 }));
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><head>
        <script src="https://cdn.jsdelivr.net/npm/animejs@4.5.0/dist/bundles/anime.umd.min.js"></script>
      </head><body><script>fetch("./data.json"); window.__timelines={main:{}}</script></body></html>`
    );

    const wsMgr = new ProjectWorkspaceManager(path.join(tmpRoot, "ws-mounted-rb"), {
      dependencyCacheDir: path.join(tmpRoot, "cache-mounted-rb"),
    });
    const stubPreview = createStubPreviewManager();

    // First promote & resolve animejs@4.5.0 cleanly so comp-1 is an active mounted working_copy
    await wsMgr.replaceWithSingleOriginalHtml(htmlPath, stubPreview, async () => {});
    const status0 = wsMgr.getCompositionDependencyStatus("comp-1", false);
    const animeFinding = status0.scan.findings.find((f) => f.packageName === "animejs");
    const prev0 = await wsMgr.previewDependencyResolution(
      { compositionId: "comp-1", findingId: animeFinding.id },
      () => false
    );
    const apply0 = await wsMgr.applyPendingDependencyOperation({
      proposalId: prev0.preview.proposalId,
      previewManager: stubPreview,
      hasPendingOrActiveRender: () => false,
    });
    assert.equal(apply0.ok, true);
    assert.equal(wsMgr.getActiveComposition().sourceMode, "working_copy");

    const gsapSrcPath = path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js");
    const compBefore = wsMgr.getActiveComposition();
    const lockPathBefore = path.join(compBefore.stageDir, ".mf-deps", "deps.lock.json");
    const htmlBeforePath = path.join(compBefore.stageDir, compBefore.entryFile);
    const expectedHtmlSha = computeFileSha256Sync(htmlBeforePath);
    const expectedLockSha = computeFileSha256Sync(lockPathBefore);
    const expectedDigest = compBefore.sourceDigestSha256;
    const expectedMountedSessionId = stubPreview.getActiveSession().sessionId;

    const stages = [
      "after_staging_created",
      "after_deps_materialized",
      "after_html_rewrite",
      "validation_failure",
      "after_swap_before_mount",
      "during_mount",
    ];

    for (const stage of stages) {
      const attachPrev = await wsMgr.previewUserPackageAttachment(
        { compositionId: "comp-1", filePath: gsapSrcPath, targetPackageName: "gsap" },
        () => false
      );
      assert.equal(attachPrev.ok, true, `Preview attach should prepare cleanly before stage ${stage}`);

      const failed = await wsMgr.applyPendingDependencyOperation({
        proposalId: attachPrev.preview.proposalId,
        previewManager: stubPreview,
        hasPendingOrActiveRender: () => false,
        simulateFailureAtStageForTest: stage,
      });

      assert.equal(failed.ok, false, `Expected failure injection at stage ${stage}`);
      const compAfter = wsMgr.getActiveComposition();
      assert.equal(compAfter.sourceMode, "working_copy");
      assert.equal(compAfter.sourceDigestSha256, expectedDigest);
      assert.equal(computeFileSha256Sync(path.join(compAfter.stageDir, compAfter.entryFile)), expectedHtmlSha);
      assert.equal(computeFileSha256Sync(path.join(compAfter.stageDir, ".mf-deps", "deps.lock.json")), expectedLockSha);
      assert.equal(fs.existsSync(path.join(compAfter.stageDir, ".mf-deps", "gsap")), false);

      // Confirm zero leftover temp staging/backup folders under comps/
      const compsDir = path.join(wsMgr.getActiveWorkspace().projectTempRoot, "comps");
      const leftovers = fs.readdirSync(compsDir).filter((n) => n.startsWith(".apply-") || n.startsWith(".bak-"));
      assert.deepEqual(leftovers, [], `No leftover staging/backup dirs allowed after rollback at ${stage}`);

      // Confirm live Preview session stays mounted for comp-1
      const activeSess = stubPreview.getActiveSession();
      assert.ok(activeSess && activeSess.compositionId === "comp-1", `Preview must remain active after ${stage}`);
      if (stage !== "during_mount") {
        assert.equal(activeSess.sessionId, expectedMountedSessionId);
      }
    }
  });

  it("Multi-Composition 500 MB Quota & PixiJS ESM Unsupported Gate", async () => {
    const compDirA = path.join(tmpRoot, "quota-multi-src");
    fs.mkdirSync(compDirA, { recursive: true });
    const htmlA = path.join(compDirA, "a.html");
    const htmlB = path.join(compDirA, "b.html");
    fs.writeFileSync(htmlA, `<!doctype html><html><body><script>window.__timelines={main:{}}</script></body></html>`);
    fs.writeFileSync(htmlB, `<!doctype html><html><body><script>window.__timelines={main:{}}</script></body></html>`);

    const wsMgr = new ProjectWorkspaceManager(path.join(tmpRoot, "ws-quota-multi"), {
      dependencyCacheDir: path.join(tmpRoot, "cache-quota-multi"),
    });
    const stubPreview = createStubPreviewManager();

    const batchRes = await wsMgr.importBatchHtmlFiles([htmlA, htmlB], {
      previewManager: stubPreview,
      invalidateProjectFn: async () => {},
    });
    assert.equal(batchRes.ok, true);
    const comp1 = wsMgr.getComposition("comp-1");
    const comp2 = wsMgr.getComposition("comp-2");
    assert.ok(comp1 && comp2);

    // Simulate Comp 1 (300 MB) + Comp 2 (200 MB - 10 KB) => 11 KB dep push crosses 500 MB cumulatively!
    comp1.cachedTotalBytes = 300 * 1024 * 1024;
    comp2.cachedTotalBytes = 200 * 1024 * 1024 - 10 * 1024;
    const gsapSrcPath = path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js");
    const attachPrev = await wsMgr.previewUserPackageAttachment(
      { compositionId: "comp-2", filePath: gsapSrcPath, targetPackageName: "gsap" },
      () => false
    );
    assert.equal(attachPrev.ok, true);
    const overApply = await wsMgr.applyPendingDependencyOperation({
      proposalId: attachPrev.preview.proposalId,
      previewManager: stubPreview,
      hasPendingOrActiveRender: () => false,
      overrideFilesForTest: [
        {
          targetRelPath: "gsap.min.js",
          data: Buffer.from("// gsap"),
          accountedSizeBytesForTest: 20 * 1024, // crosses 500 MB cumulatively with Comp 1 + Comp 2
        },
      ],
    });
    assert.equal(overApply.ok, false);
    assert.match(overApply.error ?? "", /PROJECT_CONTENT_LIMIT_EXCEEDED/);
    assert.equal(fs.existsSync(path.join(comp2.stageDir, ".mf-deps", "gsap")), false);
    assert.equal(fs.existsSync(path.join(comp1.stageDir, "a.html")), true);

    // Local PixiJS ESM composition must stay unsupported_for_export and refuse Render Ready
    const pixiEsmDir = path.join(tmpRoot, "local-pixi-esm");
    fs.mkdirSync(pixiEsmDir, { recursive: true });
    fs.writeFileSync(path.join(pixiEsmDir, "pixi.min.mjs"), `export const Application = class {};`);
    fs.writeFileSync(
      path.join(pixiEsmDir, "pixi-esm.html"),
      `<!doctype html><html><head><script type="importmap">{"imports":{"pixi.js":"./pixi.min.mjs"}}</script></head><body><script type="module">import * as PIXI from "pixi.js"; window.__timelines={main:{}}</script></body></html>`
    );
    const openedPixiEsm = await wsMgr.replaceWithSingleOriginalHtml(
      path.join(pixiEsmDir, "pixi-esm.html"),
      stubPreview,
      async () => {}
    );
    assert.equal(openedPixiEsm.ok, true);
    const esmStatus = wsMgr.getCompositionDependencyStatus("comp-1", false);
    assert.equal(esmStatus.renderReadiness, "unsupported_for_export");
    assert.ok(esmStatus.uxStates.includes("csp_or_runtime_compatibility_warning"));

    const esmComp = wsMgr.getActiveComposition();
    const binding = computeCompositionParityBinding({
      projectId: esmComp.projectId,
      compositionId: esmComp.compositionId,
      stageDir: esmComp.stageDir,
      width: esmComp.width,
      height: esmComp.height,
      exportSettings: esmComp.exportSettings,
    });
    const fakePassSamples = [
      { label: "first", frameIndex: 0, timeSec: 0, maePerChannel: 0.5, rmsePerChannel: 0.7, pctWithinTol2: 99, pctWithinTol5: 100, ssimAll: 0.998, psnrDb: 45, psnrInfinite: false },
      { label: "middle", frameIndex: 15, timeSec: 0.5, maePerChannel: 0.5, rmsePerChannel: 0.7, pctWithinTol2: 99, pctWithinTol5: 100, ssimAll: 0.998, psnrDb: 45, psnrInfinite: false },
      { label: "last", frameIndex: 29, timeSec: 0.966, maePerChannel: 0.5, rmsePerChannel: 0.7, pctWithinTol2: 99, pctWithinTol5: 100, ssimAll: 0.998, psnrDb: 45, psnrInfinite: false },
    ];
    const forgedEv = mintVerifiedParityEvidence({
      binding,
      approvedThreshold: APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR.MP4_H264,
      samples: fakePassSamples,
    }).evidence;
    assert.throws(() => wsMgr.attachAutomatedParityEvidence("comp-1", forgedEv), /UNSUPPORTED_FOR_EXPORT/);
  });
});
