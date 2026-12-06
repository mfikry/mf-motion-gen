# MF Motion Gen 2.0

**Status:** Phase 6 — Release Readiness in progress (Sprints 1–10D implemented & verified on `main` @ `c09fe7c`)<br>
**Target:** Windows desktop<br>
**Product direction:** Import HTML motion projects (offline assets or approved passive HTTPS snapshots) → isolated preview/seek → deterministic render → MP4 / ProRes MOV export.

MF Motion Gen is a deterministic HTML motion-graphics import, preview, parity verification, and video export studio (initially targeting compositions authored in Gemini AI Studio). It is not a built-in AI prompt-to-motion generator or keyframe editor.

## Implemented Architecture (V2.0)

- Desktop shell: Electron `45.4.1` (Node `24.22.3` runtime, `>= 22.0.0` dev host)
- Studio UI: Vanilla TypeScript DOM + HTML/CSS (`src/renderer/`, Natural Indonesian UI)
- HTML-to-video engine: `@hyperframes/engine@0.9.93` + `@hyperframes/producer@0.9.93` + `chrome-headless-shell@158.0.8127.36`
- Deterministic animation contract: `window.__timelines` (GSAP paused timelines) / `window.__hf` (`docs/COMPATIBILITY_MATRIX_V2.md`)
- Encoding & parity probing: Bundled FFmpeg / FFprobe CLI subprocesses (`MP4 H.264` & `MOV ProRes 4444`)

Phase 3 technical proof-of-concept (HyperFrames spike Round 1 and Round 2) has successfully completed and been accepted by the Product Owner. Final application architecture, IPC design, and production security isolation will be determined through formal ADRs in Phase 4.

## Documents

- `PRD.md` — product requirements and target workflow.
- `TECHNICAL_DESIGN.md` — provisional system architecture and runtime contract.
- `TECHNOLOGY_EVALUATION.md` — evidence-based comparison of candidate technologies.
- `ROADMAP.md` — gated plan from research to release.
- `AGENTS.md` — rules for Antigravity and implementation work.
- `.gitignore` — generated/local files excluded from Git.

## Import direction

The input experience should remain simple:
- Paste complete HTML source.
- Drag/drop or choose one or multiple `.html` files.
- Support a project folder or ZIP where HTML references local images, fonts, or other assets.
- Validate whether the source follows the supported deterministic animation contract before enabling final render.

A separate Canvas JavaScript mode using `renderFrame(ctx, time, frame, totalFrames, config)` is a compatibility candidate, not the primary project format until the prototype validates it.

## Important rules

- V2 is independent of V1. Do not copy V1 code or assume its architecture.
- Visual quality is a release gate against the supplied reference videos.
- Preview/export parity and deterministic frame seeking are mandatory.
- Imported HTML/JS is untrusted code and must be isolated.
- Do not begin broad application implementation before the technical spike passes.

## Development & CI Runtime

- **Node.js `>= 22.0.0`** (`.nvmrc` / `.node-version`: `22`) is required for development and CI compatibility with `@hyperframes/engine@0.9.93`, `@hyperframes/producer@0.9.93`, and `electron@45.4.1` (internal runtime Node `v24.22.3`).
- Offline-first verification commands: `npm run build`, `npm run typecheck`, `npm run test:unit`, `npm run test:e2e`, and `npm run test:e2e:sprint2`.
