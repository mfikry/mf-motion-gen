import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AI_STUDIO_COMPATIBILITY_PROMPT_V2 } from "../../dist/shared/aiStudioPrompt.js";
import {
  readOnboardingRecord,
  resolveOnboardingStatePath,
  writeOnboardingCompleted,
} from "../../dist/main/onboarding/onboardingStateStore.js";
import { UI_STRINGS } from "../../dist/shared/uiStrings.js";
import { resolveShowcasePaths } from "../../dist/shared/runtimePaths.js";
import {
  DEFAULT_SHOWCASE_FILENAME,
  extractHtmlShowcaseMeta,
  listShowcaseItems,
} from "../../dist/main/showcase/showcaseService.js";

const REPO_ROOT = process.cwd();

test("Indonesian UI Glossary document exists and matches refined PO terminology", () => {
  const glossaryPath = path.join(REPO_ROOT, "docs", "INDONESIAN_UI_GLOSSARY.md");
  assert.equal(fs.existsSync(glossaryPath), true, "docs/INDONESIAN_UI_GLOSSARY.md must exist");
  const glossary = fs.readFileSync(glossaryPath, "utf8");

  const mandatoryRefinedTerms = [
    "Project",
    "File",
    "Working Copy",
    "Aset Lokal",
    "Export Settings",
    "Code Analyzer",
    "Zoom",
    "Fit",
    "Preview Siap",
    "Export FPS",
    "Quality Preset",
    "Output",
    "Render & Export",
    "Render Queue",
    "Render Progress",
    "Dependencies",
    "Resolve Offline",
    "Apply Changes",
    "Review Changes",
    "Approve & Download",
    "Dependency Berhasil Diterapkan",
    "Verify Export Parity",
    "Preview",
    "Export",
    "Unsupported for Export",
    "Render Ready",
    "Unsaved Changes",
    "Saved",
    "No Composition",
    "No Dependencies Detected",
  ];

  for (const term of mandatoryRefinedTerms) {
    assert.ok(glossary.includes(term), `Glossary doc missing refined PO term: ${term}`);
  }
});

test("Centralized UI_STRINGS matches PO revised hybrid Natural Indonesian + Technical English copy", () => {
  assert.equal(UI_STRINGS.topBar.openProjectBtn, "Buka Project...");
  assert.equal(UI_STRINGS.topBar.saveBtn, "Simpan Project");
  assert.equal(UI_STRINGS.topBar.saveAsBtn, "Save Project As...");
  assert.equal(UI_STRINGS.topBar.openHtmlBtn, "Buka HTML...");
  assert.equal(UI_STRINGS.topBar.importFolderBtn, "Import Folder...");
  assert.equal(UI_STRINGS.topBar.importZipBtn, "Import ZIP...");
  assert.equal(UI_STRINGS.topBar.addToProjectBtn, "+ Tambahkan ke Project ▾");
  assert.equal(UI_STRINGS.topBar.statusUnsavedProject, "● Unsaved Project");
  assert.equal(UI_STRINGS.topBar.statusUnsavedChanges, "● Unsaved Changes");
  assert.equal(UI_STRINGS.topBar.statusSaved, "✓ Saved");
  assert.equal(UI_STRINGS.topBar.sourceOriginalFile, "Original File");
  assert.equal(UI_STRINGS.topBar.sourceWorkingCopy, "Working Copy");
  assert.equal(UI_STRINGS.topBar.noComposition, "No Composition");

  assert.equal(UI_STRINGS.leftPanel.assetTreeTitle, "Aset Lokal");
  assert.equal(UI_STRINGS.deps.title, "Dependencies");
  assert.equal(UI_STRINGS.deps.noDepsScanned, "No Dependencies Detected");
  assert.equal(UI_STRINGS.deps.verifyParityBtn, "Verify Export Parity");
  assert.equal(UI_STRINGS.deps.consentApproveBtn, "Approve & Download");
  assert.equal(UI_STRINGS.deps.readinessLabels.render_ready.text, "Render Ready");
  assert.equal(
    UI_STRINGS.deps.readinessLabels.preview_available_export_not_verified.text,
    "Preview Tersedia — Export Belum Diverifikasi"
  );
  assert.equal(
    UI_STRINGS.deps.readinessLabels.unsupported_for_export.text,
    "Unsupported for Export"
  );

  assert.equal(UI_STRINGS.analyzer.title, "Code Analyzer");
  assert.equal(UI_STRINGS.analyzer.filterAll, "All");
  assert.equal(UI_STRINGS.analyzer.filterPersistent, "Persistent");
  assert.equal(UI_STRINGS.analyzer.filterTransient, "Transient");
  assert.equal(UI_STRINGS.analyzer.filterTimeline, "Timeline Controlled");
  assert.equal(UI_STRINGS.analyzer.filterMedia, "Media");
  assert.equal(UI_STRINGS.analyzer.filterWarning, "Warning / Ambiguous");
  assert.equal(UI_STRINGS.analyzer.inspectElementBtn, "Inspect Element");
  assert.equal(UI_STRINGS.analyzer.inspectDiffBtn, "Inspect & Diff");

  assert.equal(UI_STRINGS.preview.scaleLabel, "Zoom:");
  assert.equal(UI_STRINGS.preview.scaleFit, "Fit");
  assert.equal(UI_STRINGS.preview.seekReady, "Preview Siap");

  assert.equal(UI_STRINGS.exportPanel.title, "Export Settings");
  assert.equal(UI_STRINGS.exportPanel.qualityLabel, "Quality Preset");
  assert.equal(UI_STRINGS.exportPanel.fpsLabel, "Export FPS");
  assert.equal(UI_STRINGS.exportPanel.outputDestLabel, "Folder Output");
  assert.equal(UI_STRINGS.exportPanel.chooseFolderBtn, "Pilih Folder...");
  assert.equal(UI_STRINGS.exportPanel.changeFolderBtn, "Ganti Folder...");
  assert.equal(UI_STRINGS.exportPanel.renderExportBtn, "Render & Export");

  assert.equal(UI_STRINGS.renderProgress.title, "Render Progress");
  assert.equal(UI_STRINGS.renderQueue.title, "Render Queue");
  assert.equal(UI_STRINGS.renderQueue.statusLabels.queued, "Queued");
  assert.equal(UI_STRINGS.renderQueue.statusLabels.complete, "Completed");
  assert.equal(UI_STRINGS.renderQueue.statusLabels.failed, "Failed");
  assert.equal(UI_STRINGS.renderQueue.statusLabels.cancelled, "Cancelled");
});

test("Renderer HTML uses lang='id', includes all refined PO copy, and drops overly literal terms", () => {
  const htmlPath = path.join(REPO_ROOT, "src", "renderer", "index.html");
  const html = fs.readFileSync(htmlPath, "utf8");

  assert.match(html, /<html\s+lang="id"\s*>/i, "HTML root element must declare lang='id'");

  const requiredHtmlLabels = [
    "Buka Project...",
    "Simpan Project",
    "Save Project As...",
    "Buka HTML...",
    "Import Folder...",
    "Import ZIP...",
    "+ Tambahkan ke Project",
    "Aset Lokal",
    "Dependencies",
    "No Dependencies Detected",
    "Code Analyzer",
    "Export Settings",
    "Quality Preset",
    "Export FPS",
    "Folder Output",
    "Pilih Folder...",
    "Folder sementara bawaan",
    "Render &amp; Export",
    "Render Progress",
    "Render Queue",
    "Verify Export Parity",
    "Inspect Element",
    "Inspect &amp; Diff",
    "Approve &amp; Download",
    "Apply Changes (Working Copy)",
  ];
  for (const lbl of requiredHtmlLabels) {
    assert.ok(html.includes(lbl), `index.html missing refined PO label: ${lbl}`);
  }

  const visibleMarkup = html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "");

  // Neither leftover English-only UI labels NOR rejected overly literal translations should remain in visible HTML
  const rejectedPhrases = [
    "Pohon Aset Lokal",
    "Inspektor Ekspor",
    "Penganalisis Statis Cerdas",
    "Progres Render",
    "Antrean Render",
    "Siapkan untuk Penggunaan Offline",
    "Verifikasi Kesetaraan Pratinjau dan Ekspor",
    "Preset Kualitas",
    "FPS Ekspor",
    "Tujuan Output",
    "Salinan Kerja",
    "Tinjau Perubahan",
    "Terapkan Perubahan",
    "Setujui &amp; Unduh",
    "Tempel HTML",
    "Impor Folder",
    "Impor ZIP",
    "Render Export",
    "Clear Completed",
  ];
  for (const phrase of rejectedPhrases) {
    assert.equal(
      visibleMarkup.includes(phrase),
      false,
      `Found rejected literal/stale UI phrase in index.html: "${phrase}"`
    );
  }
});

test("Renderer & Main handlers keep internal machine error codes intact and centralize user strings", () => {
  const studioTs = fs.readFileSync(path.join(REPO_ROOT, "src", "renderer", "studioApp.ts"), "utf8");
  assert.equal(studioTs.includes('"Terjadi kesalahan."'), false);
  assert.equal(studioTs.includes('"MANDIRI"'), false);

  const workspaceTs = fs.readFileSync(
    path.join(REPO_ROOT, "src", "main", "project", "projectWorkspaceManager.ts"),
    "utf8"
  );
  const ipcTs = fs.readFileSync(path.join(REPO_ROOT, "src", "main", "ipc", "studioIpcHandler.ts"), "utf8");
  const uiStringsTs = fs.readFileSync(path.join(REPO_ROOT, "src", "shared", "uiStrings.ts"), "utf8");

  assert.ok(workspaceTs.includes("PARITY_EVIDENCE_INVALID"));
  assert.ok(uiStringsTs.includes("UNSUPPORTED_FOR_EXPORT"));
  assert.ok(
    uiStringsTs.includes("MANUAL_PARITY_OVERRIDE_FORBIDDEN") || ipcTs.includes("MANUAL_PARITY_OVERRIDE_FORBIDDEN")
  );
});

test("Copy Prompt AI Studio UI button and V2 doc match exact no-audio prompt contract", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "src", "renderer", "index.html"), "utf8");
  const promptDoc = fs.readFileSync(path.join(REPO_ROOT, "docs", "GEMINI_AI_STUDIO_PROMPT_V2.md"), "utf8");

  assert.equal(UI_STRINGS.topBar.copyPromptBtn, "Copy Prompt AI Studio");
  assert.ok(html.includes('id="btnCopyPrompt"'), "index.html must include #btnCopyPrompt toolbar button");
  assert.ok(html.includes("Copy Prompt AI Studio"), "index.html must render Copy Prompt AI Studio label");

  assert.ok(
    promptDoc.includes(AI_STUDIO_COMPATIBILITY_PROMPT_V2),
    "docs/GEMINI_AI_STUDIO_PROMPT_V2.md must match AI_STUDIO_COMPATIBILITY_PROMPT_V2 verbatim"
  );
  assert.match(AI_STUDIO_COMPATIBILITY_PROMPT_V2, /Silent Visual Output Only \(NO AUDIO\)/i);
  assert.match(AI_STUDIO_COMPATIBILITY_PROMPT_V2, /data-duration="10"/);
  assert.match(AI_STUDIO_COMPATIBILITY_PROMPT_V2, /data-fps="60"/);
  assert.match(AI_STUDIO_COMPATIBILITY_PROMPT_V2, /window\.__hf/);
  assert.match(AI_STUDIO_COMPATIBILITY_PROMPT_V2, /window\.__timelines/);
});

test("Onboarding guided tour UI controls, 7 steps, and persistent userData store work cleanly", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "src", "renderer", "index.html"), "utf8");
  assert.ok(html.includes('id="btnTutorial"'), "index.html must include #btnTutorial TopBar button");
  assert.ok(html.includes('aria-label="Panduan Tutorial"'), "index.html must expose icon-only tutorial aria-label");
  assert.equal(html.includes("? Tutorial"), false, "index.html #btnTutorial must be icon-only without '? Tutorial' text");
  assert.ok(html.includes('id="tutorialOverlay"'), "index.html must include #tutorialOverlay");
  assert.equal(UI_STRINGS.topBar.tutorialBtn, "?");
  assert.equal(UI_STRINGS.onboarding.steps.length, 7);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-onboarding-unit-"));
  try {
    const initial = readOnboardingRecord(tmpDir);
    assert.equal(initial.completed, false);
    assert.equal(initial.completedAtIso, null);

    const saved = writeOnboardingCompleted(tmpDir, "2.0.1");
    assert.equal(saved.completed, true);
    assert.equal(saved.lastSeenAppVersion, "2.0.1");

    const reread = readOnboardingRecord(tmpDir);
    assert.equal(reread.completed, true);
    assert.equal(reread.lastSeenAppVersion, "2.0.1");

    // Corrupt JSON must degrade safely to uncompleted rather than throwing
    fs.writeFileSync(resolveOnboardingStatePath(tmpDir), "{not-valid-json", "utf8");
    const recovered = readOnboardingRecord(tmpDir);
    assert.equal(recovered.completed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Responsive tabbed workspace controls, collapsible toggles, splitters, and empty hero exist", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "src", "renderer", "index.html"), "utf8");
  const requiredIds = [
    "btnToggleLeftPanel",
    "btnToggleRightPanel",
    "leftSplitter",
    "rightSplitter",
    "leftTabBar",
    "rightTabBar",
    "btnTabLeftProject",
    "btnTabLeftDeps",
    "btnTabLeftAnalyzer",
    "btnTabRightExport",
    "btnTabRightQueue",
    "btnTabRightLogs",
    "btnHeroPaste",
    "btnHeroOpenHtml",
    "btnHeroCopyPrompt",
    "toastContainer",
  ];
  for (const id of requiredIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing responsive workspace control #${id}`);
  }
  assert.equal(UI_STRINGS.workspaceUi.tabLeftProject, "Project & Aset");
  assert.equal(UI_STRINGS.workspaceUi.tabLeftDeps, "Dependencies");
  assert.equal(UI_STRINGS.workspaceUi.tabLeftAnalyzer, "Analyzer");
  assert.equal(UI_STRINGS.workspaceUi.tabRightExport, "Export");
  assert.equal(UI_STRINGS.workspaceUi.tabRightQueue, "Antrean");
  assert.equal(UI_STRINGS.workspaceUi.tabRightLogs, "Log");
});

test("Showcase menu UI and showcaseService list default_preview separately from gallery items", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "src", "renderer", "index.html"), "utf8");
  assert.ok(html.includes('id="btnShowcaseMenu"'), "index.html must include #btnShowcaseMenu button");
  assert.ok(html.includes('id="showcaseMenuPop"'), "index.html must include #showcaseMenuPop popover");
  assert.ok(html.includes('id="listShowcaseItems"'), "index.html must include #listShowcaseItems list");
  assert.ok(html.includes('id="btnOpenDefaultShowcase"'), "index.html must include #btnOpenDefaultShowcase");
  assert.equal(UI_STRINGS.topBar.showcaseMenuBtn, "Contoh Animasi ▾");
  assert.equal(UI_STRINGS.topBar.statusShowcaseDemo, "✨ Contoh Animasi");
  assert.ok(html.includes("Contoh Animasi ▾"), "index.html must render Contoh Animasi ▾ button label");

  const meta = extractHtmlShowcaseMeta(
    '<title>Showcase Title</title><div data-width="1920" data-height="1080" data-duration="10" data-fps="60"></div>',
    "default_preview.html"
  );
  assert.equal(meta.title, "Showcase Title");
  assert.equal(meta.isDefault, true);
  assert.equal(meta.width, 1920);
  assert.equal(meta.durationSec, 10);

  const paths = resolveShowcasePaths({ repoRoot: REPO_ROOT, isPackaged: false });
  assert.equal(paths.rawDir, path.join(REPO_ROOT, "contoh-hasil"));

  const listed = listShowcaseItems({ repoRoot: REPO_ROOT, isPackaged: false });
  assert.ok(listed.defaultItem, "default_preview.html must be discovered as default showcase item");
  assert.equal(listed.defaultItem.fileName.toLowerCase(), DEFAULT_SHOWCASE_FILENAME);
  assert.equal(
    listed.galleryItems.some((item) => item.fileName.toLowerCase() === DEFAULT_SHOWCASE_FILENAME),
    false,
    "galleryItems must exclude default_preview.html"
  );
  assert.ok(
    listed.galleryItems.length >= 4,
    `Expected at least 4 contoh hasil gallery items, got ${listed.galleryItems.length}`
  );
});

test("Custom frameless titlebar displays V2.1.5 branding without menubar or duplicate TopBar brand", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "src", "renderer", "index.html"), "utf8");
  const mainTs = fs.readFileSync(path.join(REPO_ROOT, "src", "main", "index.ts"), "utf8");

  assert.ok(html.includes('id="titleBar"'), "index.html must include custom #titleBar");
  assert.ok(html.includes("MF Motion Gen"), "index.html titlebar must render MF Motion Gen");
  assert.ok(html.includes("V2.1.5"), "index.html titlebar must render V2.1.5 badge");
  assert.ok(html.includes("Motion Graphics Studio"), "index.html titlebar must render Motion Graphics Studio");
  assert.ok(html.includes('id="btnWinMinimize"'), "index.html must include #btnWinMinimize");
  assert.ok(html.includes('id="btnWinMaximize"'), "index.html must include #btnWinMaximize");
  assert.ok(html.includes('id="btnWinClose"'), "index.html must include #btnWinClose");

  const topBarMatch = html.match(/<header id="topBar">([\s\S]*?)<\/header>/i);
  assert.ok(topBarMatch, "index.html must include #topBar");
  assert.equal(
    topBarMatch[1].includes("MF MOTION GEN"),
    false,
    "#topBar must not duplicate MF MOTION GEN brand label now hosted in #titleBar"
  );

  assert.match(mainTs, /frame:\s*false/, "Main BrowserWindow must use frameless mode");
  assert.match(mainTs, /autoHideMenuBar:\s*true/, "Main BrowserWindow must hide Electron menu bar");
  assert.match(mainTs, /removeMenu\(\)/, "Main BrowserWindow must remove default File/Edit/View/Window menu");
});
