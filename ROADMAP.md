# MF Motion Gen 2.0 — Roadmap

**Status:** Phase 6 — Release Readiness in progress (Sprints 1–10D implemented & verified; PO release scope locked V2.0 to MP4 H.264 + MOV ProRes 4444). Progress is gated by evidence, not calendar dates.

## Phase 0 — Project foundation
- [x] Create clean V2 repository and local folder.
- [x] Add initial project documentation and agent rules.
- [x] Separate V2 from V1.
- **Exit:** foundation exists and V1 remains untouched.

## Phase 1 — Product and benchmark definition
- [x] Capture the intended HTML import UX reference.
- [x] Receive seven visual benchmark videos.
- [x] Inspect reference durations, resolution, and frame rates.
- [ ] Confirm the exact benchmark quality rubric with the product owner.
- **Exit:** benchmark inventory and import direction are confirmed.

## Phase 2 — Technology research
- [x] Compare HyperFrames, Remotion, raw browser automation, and alternate desktop shell options.
- [x] Identify deterministic-seeking and licensing risks.
- [x] Produce a provisional stack recommendation.
- [x] Pin the exact HyperFrames/browser package versions after the POC.
- **Exit:** technology candidate accepted for a POC (not yet production approval).

## Phase 3 — Technical proof of concept
- [x] Define MF Motion HTML contract and Gemini authoring prompt.
- [x] Import standalone HTML and local asset project.
- [x] Test GSAP seek-by-frame, including backward/random seeking.
- [x] Test Canvas `renderFrame` adapter viability.
- [x] Compare visible preview and exported frame output.
- [x] Repeat render for determinism.
- [x] Test 1080p30, 4K30, and 4K60.
- [x] Test transparent MOV ProRes 4444 output.
- [x] Test package validation, network restrictions, cancellation, crash recovery, and limits.
- **Exit:** visual, parity, determinism, safety, export, and performance gates pass (documented in `poc/hyperframes-spike/POC_FINAL_REVIEW.md` and `poc/hyperframes-spike/reports/POC_ROUND2_REPORT.md`; Phase 3 officially closed and accepted by Product Owner).

## Phase 4 — Application foundation
- [x] Build Electron + Vanilla TypeScript DOM Studio shell (`src/renderer/`).
- [x] Build paste/import/batch-import UX (HTML, Folder, ZIP, up to 100 compositions).
- [x] Implement source validator, AST scanner, offline dependency catalog, and Phase 10D passive snapshot materializer.
- [x] Integrate isolated `mf-asset://` `WebContentsView` preview runtime + dedicated local Web Worker + local single-threaded `.wasm`.
- [x] Implement timeline controls and `.mfproj` v2 project persistence.
- **Exit:** end-to-end preview & isolation verified across unit + E2E suites.

## Phase 5 — Render/export workflow
- [x] Integrate isolated `utilityProcess` render worker (`RenderCoordinator`, `RenderWorkerHost`, process-tree cleanup).
- [x] Implement adaptive FIFO render queue, batch orchestrator, telemetry, cancellation, and sanitized logs.
- [x] Implement MP4 (H.264) and alpha MOV (ProRes 4444 `yuva444p12le`) export + Preview/Export parity gates.
- [ ] Permanently Out of Scope: Audio / Sound tracks (`2026-12-07` PO declaration — visual-only silent motion graphics studio).
- [ ] Deferred to V2.1+: WebM/VP9 alpha and standalone Canvas `renderFrame` adapter (`2026-12-06` PO decision).
- [x] Run Phase 6 4K benchmark & full E2E regression sweep (`20/20` E2E + `sprint6d` 4K30/4K60 `COMPLETED`).
- **Exit:** render/export parity and QA pass.

## Phase 6 — Release readiness
- [x] Package Windows NSIS + Portable app (`electron-builder`) and test on Clean `PATH` / isolated appdata simulation (`verify-packaged-app.mjs` `PASS`; physical clean Windows VM install + Authenticode code signing recommended before public launch).
- [x] Audit dependencies and licenses (`THIRD_PARTY_LICENSES.txt`, FFmpeg GPLv3 CLI notice).
- [x] Document the supported HTML contract and compatibility matrix (`docs/COMPATIBILITY_MATRIX_V2.md`).
- [x] Complete Full E2E (`20/20`) + 4K benchmark (`sprint6d`) + clean packaged verification.
- [ ] Product owner final release sign-off.
- **Exit:** explicit product-owner approval.

## Working rule

Do not skip a gate because a feature is easy to code. When a gate fails, find the root cause and adjust the design before expanding implementation.
