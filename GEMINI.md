# GEMINI.md — Technical Advisor Handoff & Project Instructions (MF Motion Gen 2.0)

> - **Status Dokumen:** Permanent Project Context, Architecture, & Role Instruction File
> - **Project:** MF Motion Gen 2.0 (`F:\PROJECT\MF Motion Gen`)
> - **Baseline Terakhir:** `main` (`V2.1.4`: **Showcase Auto-Play `contoh-hasil/default_preview.html` + Menu TopBar `Contoh Animasi ▾` [`contoh1`–`contoh4`, viewport-clamped popover] + Icon-Only Tutorial `?` + Build-Time Pre-Materialized Offline Font Snapshots**, *verified `PASS`, committed & pushed to `origin/main`*)
> - **Terakhir Diverifikasi:** 9 Desember 2026 (pasca-fix popover & label `2.1.4`: `npm run typecheck` + `npm run build` `PASS` [`task-14124`], `npm run prepare:showcase` `5` items staged & pre-materialized `PASS`, `121/121` unit `PASS` [`task-14132`, outside sandbox for NTFS symlinks], `dropdown` E2E `PASS` [`task-14138`], `electron-builder --win --x64` `2.1.4` `PASS` [`task-14150`], & `verify-packaged-app.mjs` Clean `PATH` `2.1.4` `PASS` [`task-14163`: auto-play `default_preview.html` offline, menu `Contoh Animasi ▾` anti-clip di non-fullscreen `1080x740`, `contoh1`–`contoh4`, `contoh3.html` tanpa manual approve, icon-only `#btnTutorial`, parity `PASS`, MP4, `.mfproj`, `consoleErrorCount: 0`]; catatan: `sprint3` pada baseline `2.1.4` sebelumnya timed out di `30/60` frames loop `45s` [`task-14043`] saat `MF Motion Gen.exe` berjalan paralel)

---

## A. ROLE & AUTHORITY MODEL

Sejak 5 Desember 2026, Product Owner menyatukan peran **Project Manager + Technical Advisor + Technical Architect + Fullstack Developer** langsung ke **Gemini** dalam satu workflow terpadu:

- **Project Manager & Sprint Planner:** menjaga fokus pada blocker material, menyusun urutan fase (`10C`, `10D`, Phase 6), menolak scope creep, dan merangkum opsi keputusan yang siap dieksekusi PO.
- **Technical Architect & Security Reviewer:** menjaga batas proses, isolasi keamanan Preview/Export, kontrak IPC, pipeline render, dan dependency hygiene.
- **Fullstack Developer & Verifier:** menginspeksi kode, mengedit file `src/`/`tests/` setelah otorisasi PO, menjalankan unit & E2E test, melakukan debugging berbasis bukti, dan melaporkan hasil apa adanya.
- **Evidence Integrity:** memastikan status `PASS`, `CONDITIONAL PASS`, `PARTIALLY VERIFIED`, `INCONCLUSIVE`, `SKIPPED_BY_DEFAULT`, `NOT RUN`, `NOT APPLICABLE`, dan `BLOCKED` tidak pernah tercampur.

### Pembagian Otoritas & Batasan Peran

- **Gemini BUKAN Product Owner** dan **tidak pernah mengambil keputusan produk, scope, arsitektur, commit, atau sign-off secara sepihak**.
- **Product Owner (User)** memegang otoritas penuh atas:
  1. Scope produk dan sprint.
  2. Acceptance criteria.
  3. Prioritas sprint dan urutan fase (`10C`, `10D`, Phase 6).
  4. Architecture decisions (termasuk memilih kandidat atau melonggarkan kontrak desain).
  5. Security trade-offs (misalnya penerimaan residual DNS risk).
  6. Approval implementasi kode, dependency baru, dan `git commit` / `git push`.
  7. Final gate dan sign-off rilis.
- **Claude** mengerjakan **V1** secara terpisah. V1 bukan baseline source code ataupun arsitektur V2 (`AGENTS.md`, `PRD.md`). *(Catatan: referensi historis di file rule lama atau laporan lama Sprint 1–10A yang menyebut ChatGPT/Antigravity merupakan jejak model kolaborasi sebelum konsolidasi 5 Desember 2026.)*

---

## B. PROJECT OVERVIEW

### 1. Tujuan Produk & Posisi

**MF Motion Gen 2.0** adalah aplikasi desktop Windows untuk **mengimpor, memvalidasi, mempreview/seek secara deterministik, merender frame-by-frame, dan mengekspor video** dari komposisi motion graphics berbasis HTML yang dibuat di luar aplikasi (terutama **Gemini AI Studio**).

Alur inti produk:

`Import / Paste HTML (atau Folder / ZIP / .mfproj) → Validate + Resolve Offline Dependencies → Isolated Preview & Seek → Deterministic Frame Capture → FFmpeg Export (MP4 / ProRes MOV)`

Bukan bagian dari scope awal: built-in AI prompt-to-motion generator, koneksi langsung ke Gemini API, full visual keyframe editor, cloud rendering, audio editor, atau dukungan universal terhadap arbitrary web pages.

### 2. Technology Stack Aktual (Terverifikasi di `package.json` & `src/`)

| Layer | Teknologi & Versi Terpasang / Aktual | Catatan Kritis |
|---|---|---|
| **Desktop Shell** | `electron@45.4.1` (Chromium `156.0.8078.100`, Node internal `v24.22.3`) | Host dev/CI mensyaratkan Node.js `>= 22.0.0` (`.nvmrc`/`.node-version`: `22`). |
| **Bahasa & Build** | TypeScript `^5.7.2` (`tsconfig.json`, ES module `"type": "module"`, target output `dist/`) | `npm run build` (`tsc -p tsconfig.json`), `npm run typecheck`. |
| **Studio UI** | **Vanilla TypeScript + HTML/CSS DOM** (`src/renderer/index.html`, `src/renderer/studioApp.ts`) | **Penting:** Dokumen awal (`PRD.md`, `AGENTS.md`, `TECHNOLOGY_EVALUATION.md`) sempat menyebut kandidat `React + TypeScript`, namun implementasi aktual **tidak memakai React**. UI seluruhnya berbahasa Indonesia natural + istilah teknis Inggris (`docs/INDONESIAN_UI_GLOSSARY.md`, `src/shared/uiStrings.ts`). |
| **HTML-to-Video Engine** | `@hyperframes/engine@0.9.93`, `@hyperframes/producer@0.9.93` | Dibungkus adapter internal (`src/worker/adapters/hyperFramesProducerAdapter.ts`). Menjalankan `chrome-headless-shell@158.0.8127.36` + server loopback lokal `@hyperframes/engine`. |
| **Timeline Deterministik** | GSAP paused timeline (`window.__timelines` / adapter HyperFrames `window.__hf`) | Seeking absolut per frame (`timeSeconds = frameIndex / fps`). |
| **Static AST Analyzer** | `acorn@8.19.0`, `acorn-walk@8.3.5` | Zero-execution JS scanner (`dependencyScanner.ts`, `jsStaticScanner.ts`); tidak memakai `eval`/`vm`. |
| **Media Encoding** | FFmpeg (lewat `@hyperframes/producer`; build dev historis `ffmpeg 7.0.2` Gyan) | Path bundling & review lisensi distribusi komersial FFmpeg masih open untuk Phase 6. |

### 3. Arsitektur Proses & Boundary Keamanan

1. **Main Process (`src/main/index.ts`, `src/main/ipc/studioIpcHandler.ts`):**
   - Trusted Node process. Mengelola workspace, impor arsip, preflight, analisis statis, dependensi offline, antrean render, telemetry, logging, dan lifecycle Preview `WebContentsView`.
   - Memvalidasi IPC agar hanya menerima panggilan dari `studioWebContents` dan origin `Studio`.
2. **Studio Preload (`src/preload/studioPreload.cts`) & Studio Renderer (`src/renderer/`):**
   - `BrowserWindow` terpisah (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`) yang hanya menerima bridge IPC bernama `window.mfStudio`.
3. **Preview Runtime (`src/main/preview/previewContainerManager.ts`):**
   - Komposisi tidak tepercaya dijalankan di `WebContentsView` terpisah dengan partisi ephemeral `session.fromPartition("preview-" + sessionId, { cache: false })`.
   - Konfigurasi wajib: `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, `webSecurity: true`, `allowRunningInsecureContent: false`, `experimentalFeatures: false`, `navigateOnDragDrop: false`, **nol preload istimewa**.
   - **Protokol `mf-asset://<sessionId>/...`** (`src/main/security/assetProtocolHandler.ts`, `src/main/security/assetProtocolCore.ts`): read-only (`GET`/`HEAD`), strict path/UTF-8 canonicalization, anti-traversal/ADS/junction check, MIME allowlist, HTTP `206` Range untuk media lokal, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`.
   - **CSP Preview (`buildPreviewEntryCsp()` & `buildPreviewWorkerScriptCsp()` in `src/shared/workerSecurityContracts.ts` / `assetProtocolCore.ts`):** Entry HTML menggunakan `worker-src mf-asset://<sessionId>` + `WORKER_LOCKDOWN_SCRIPT_TAG` di awal `<head>` (memblokir `SharedWorker` & `ServiceWorker`), `script-src`/`style-src` `'unsafe-inline' mf-asset://<sessionId>`, `connect-src mf-asset://<sessionId>`, `frame-src 'none'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`; author `<meta http-equiv="Content-Security-Policy">` di-strip. Subresource `.js`/`.mjs` menerima header HTTP `Content-Security-Policy` terpisah dengan **`worker-src 'none'`**, `script-src mf-asset://<sessionId>`, `connect-src mf-asset://<sessionId>`.
   - **Network & Permission Policy (`src/main/security/networkPolicyManager.ts`):** `webRequest.onBeforeRequest` default-deny (hanya `mf-asset://<activeSessionId>`, `data:`, `blob:`, dan menolak `subFrame`, `sharedWorker`, `serviceWorker`, serta navigasi non-entry), blokir `window.open()` & `will-navigate` / `will-redirect` lintas origin, `setPermissionRequestHandler`/`setPermissionCheckHandler`/`setDevicePermissionHandler` = `false` + blokir device chooser HID/USB/Serial, dan `setWebRTCIPHandlingPolicy("disable_non_proxied_udp")`.
4. **Render Worker & Export Pipeline (`src/main/render/` & `src/worker/`):**
   - `RenderCoordinator.render()` (`src/main/render/renderCoordinator.ts`) wajib memanggil `validateCompositionPreflight()` (`src/main/validation/hostPreflightValidator.ts`) sebelum `RenderWorkerHost` di-spawn; kegagalan melempar `RenderPreflightError` (`EXTERNAL_NETWORK_DISALLOWED` / `EXTERNAL_FONT_DISALLOWED` / worker policy blockers) tanpa menyalakan worker (`workerNeverSpawned: true`).
   - `RenderQueueManager` (`src/main/render/renderQueueManager.ts`) mengeksekusi FIFO secara sekuensial (**`1` worker aktif** pada satu waktu), dengan kapasitas pending adaptif saat startup (`queueCapacityPolicy.ts`: tier **`16` s.d. `48` slot** berdasarkan RAM fisik/bebas host).
   - `BatchRenderOrchestrator` (`src/main/render/batchRenderOrchestrator.ts`) menyangga batch hingga **100 komposisi** (`MAX_COMPOSITIONS_PER_PROJECT = 100`) dan mendorong job ke antrean ketika slot terbuka.
   - `RenderWorkerHost` (`src/main/render/renderWorkerHost.ts`) mem-spawn Electron `utilityProcess` (`src/worker/renderWorker.ts`) lewat `MessageChannelMain`, memantau heartbeat/startup/capture-stall watchdog, dan membersihkan child tree (`chrome-headless-shell.exe`, `ffmpeg.exe`) via `windowsProcessTree.ts`.
   - `HyperFramesProducerAdapter` (`src/worker/adapters/hyperFramesProducerAdapter.ts`) + `exportHttpCspInterceptor.ts`: men-stage aset ke `%TEMP%/mf-motion-gen/export-stage/...`, menghapus CSP author dan menyuntikkan **`EXPORT_RUNTIME_CSP_META`** (`worker-src 'self';`) + `WORKER_LOCKDOWN_SCRIPT_TAG`, serta membungkus `executeRenderJob()` dengan `withExportHttpCspContext()` agar server HTTP internal `@hono/node-server` menyuntikkan header `Content-Security-Policy: ${EXPORT_WORKER_SCRIPT_HTTP_CSP}` (`worker-src 'none'; connect-src 'self'; script-src 'self';`) pada `.js`/`.mjs`/`.cjs` tanpa memodifikasi `node_modules/`. Output mendukung MP4 H.264 dan MOV ProRes 4444 dengan destination chooser (`renderOutputDestination.ts`), log terstruktur (`renderLogStore.ts`), telemetry Electron (`runtimeTelemetryService.ts`), dan parity checker (`compositionParityVerifier.ts`, `visualParity.ts`).
   - **Temuan Runtime Penting (`spikes/spike-4.1a-renderer/SPIKE_4_1A_REPORT.md`):** Pada Windows, `@hyperframes/engine` selalu memakai `captureMode: "screenshot"` pada `chrome-headless-shell` (karena Electron `45.4.1` tidak mendukung `Target.createTarget({ enableBeginFrameControl: true })` maupun domain CDP `HeadlessExperimental`), dan output ProRes 4444 aktual terukur `ffprobe` berformat `yuva444p12le` (meski docstring d.ts menyebut `10le`).

### 4. Asset Management, Hybrid Dependencies, & Persistence

- **Import Aman (`src/main/import/`):** Mendukung Paste HTML, Single/Batch `.html`, Folder import (`largeFolder` safe bounds & working copy staging), dan ZIP extractor custom zero-dependency (`secureZipExtractor.ts`: maks `1,000` entries, `500 MB` uncompressed, rasio ekspansi `100:1`, menolak traversal, symlink/reparse, ADS, device name Windows, case-insensitive duplicate).
- **Offline-First Hybrid Dependency Manager (`src/main/dependencies/`, `src/main/validation/dependencyScanner.ts`):**
  - Mendeteksi external CDN/ESM/importmap/`fetch`/`xhr`/Lottie/`worker`/WASM secara statis tanpa eksekusi JS.
  - Menyediakan **Bundled Catalog** (`resources/deps-catalog/catalog-manifest.json`: `animejs@3.2.2`, `animejs@4.5.0`, `three@0.187.0`, `lottie-web@5.13.0`, `pixi.js@8.23.0`), **Curated On-Demand Addon** (`three@0.187.0#GLTFLoader` + `BufferGeometryUtils`/`SkeletonUtils` yang diunduh ke cache Main setelah klik *Approve & Download*, lalu diverifikasi SHA-256), **Local User Package Ingestion** (`userPackageIngestor.ts`), dan safe tarball extractor (`secureTarExtractor.ts`).
  - Mempromosikan `original_file` ke working copy aman bila diperlukan, tetap memblokir auto-download GSAP (`gsap_deferred_by_policy`) serta `.wasm` (`Sprint 10C`).
- **Project Persistence (`src/main/project/`):**
  - Format `.mfproj` v1 (`MFPROJ_SCHEMA_VERSION = 1`, `mfproj.manifest.json`, atomic write via `projectZipWriter.ts`), mendukung 1 s.d. 100 komposisi dalam workspace (`projectWorkspaceManager.ts`), menyimpan setting export per komposisi serta integritas cache dependensi (`verifyCompositionDepsIntegrity`).
  - **Catatan kejujuran:** `.mfproj` tidak bertanda tangan kriptografis (`MFPROJ_SHA256_INTEGRITY_NOTE`); SHA-256 hanya mendeteksi korupsi atau edit tak tercatat, bukan autentikasi/provenance.

---

## C. PROJECT HISTORY (SPRINT 1–10A)

| Fase / Sprint | Checkpoint Git | Ruang Lingkup & Keputusan Teknis Utama |
|---|---|---|
| **Phase 0–3** | Pra-`9bca584` | Penetapan batas V2 terpisah dari V1, inventaris 7 video benchmark PO, dan validasi POC HyperFrames Round 1 (`NEXUS`) & Round 2 (`Breaking News`) di `poc/hyperframes-spike/` (`POC_FINAL_REVIEW.md`). Temuan kunci: atribut `data-duration` `.clip` mengontrol lifetime elemen (bukan sekadar tween durasi). PO menerima hasil visual Phase 3 sebagai dasar melanjutkan ke aplikasi. |
| **Phase 4 Drafts & Spikes** | Tercatat di `6044134` | Penyusunan 4 draft blueprint (`docs/phase4/*`, tetap berstatus Draft) + Spike 4.1-A/B (`spikes/spike-4.1a-renderer/`) yang memetakan perbedaan Electron `45.4.1` vs `chrome-headless-shell@158.0.8127.36` dan memvalidasi isolasi producer. |
| **Sprint 1–2** | `9bca584` | Fondasi renderer terisolasi (`UtilityProcess`, `RenderCoordinator`, `RenderWorkerHost`, heartbeat/watchdog, `windowsProcessTree.ts`) + preview aman berbasis `mf-asset://`, `WebContentsView`, CSP, dan `webRequest` default-deny. |
| **Sprint 3** | `71d38a6` | Studio Workbench 5 panel, integer frame math (`frameMath.ts`), rational FPS (`30000/1001`), zoom/fit, pelarangan silent fallback 30 FPS saat FPS sumber tidak diketahui, dan MP4 + ProRes MOV export. |
| **Sprint 4** | `db4ceea` | Import Folder & ZIP aman (`projectImporter.ts`, `secureZipExtractor.ts`), Local Asset Tree, digest integritas working copy, dan atribut read-only best-effort (bukan pengganti ACL). |
| **Sprint 5** | `d1d8c1c` | Smart Static Analyzer berbasis `acorn` (`jsStaticScanner.ts`, `compositionAnalyzer.ts`, `codeDiffEngine.ts`), 5 klasifikasi diagnostic (`PERSISTENT`, `TRANSIENT`, `TIMELINE_CONTROLLED`, `MEDIA`, `WARNING_AMBIGUOUS`), kebijakan conservative no-auto-fix pada kasus ambigu, serta diff preview/apply terikat SHA khusus pada working copy. |
| **Sprint 6** | `cc78527` | Workstreams A–D: Antrean sekuensial FIFO (`RenderQueueManager` + race fix pra-spawn/worker-init), Logging terstruktur (`RenderLogStore` ring buffer `200`, retensi `50`, sanitasi secret, export JSON atomic) + telemetry `app.getAppMetrics()` (external worker RAM jujur bertanda `N/A`), UI antrean/log/StatusBar, serta kalibrasi visual parity harness resmi `mf-v2-reference-1280x720-sdr-v1` (MP4 SSIM ≥ 0.985, ProRes SSIM ≥ 0.995, alpha integrity, backward seek, repeat determinism, benchmark 1080p30). |
| **Sprint 7** | `43b398f` | Portable Save/Reopen `.mfproj` v1 (`projectArchiveService.ts`, `projectZipWriter.ts`) dengan verifikasi manifest/SHA dan pengembalian setting export serta working copy. |
| **Sprint 8** | `1b80de8` | Batch HTML Import & Multi-Composition Workspace (`projectWorkspaceManager.ts`, `compositionMetadata.ts`), pengelolaan hingga 100 komposisi dalam satu project, isolasi switching preview, dan sinkronisasi status antrean per komposisi. |
| **Sprint 9 & Stabilization** | `6044134` | Hybrid Dependency Manager offline-first (`resources/deps-catalog/`, on-demand `GLTFLoader`, cache Main SHA-256, `dependencyScanner.ts`), `BatchRenderOrchestrator` (kapasitas antrean dinamis startup `16..48` berdasarkan investigasi `docs/QUEUE_CAPACITY_INVESTIGATION.md`), custom output folder picker, 4 parity gate WebGL/Lottie/Canvas (`compositionParityVerifier.ts`), UI Indonesia konsisten (`docs/INDONESIAN_UI_GLOSSARY.md`), stabilisasi 4K viewport, large-folder exclusion (`252` discovered / `5` staged), dan perbaikan overlay dropdown (`dropdownOverlayVerification.mjs`). |
| **Sprint 10A** | `385e53f` | Investigasi Passive Online Preview (`docs/sprint10/SPRINT10_ARCHITECTURE_INVESTIGATION.md`, `SPRINT10_PHASE10A_TECHNICAL_DESIGN.md` Round 6.4.1) -> Gate 0 PoC (`poc/sprint10-gate0/`) gagal pada `OPEN BLOCKER #1` -> PO memilih **Candidate D (Offline-first)** (`2026-12-02`) -> PoC isolasi Preview + mitigasi DNS (`M1`–`M6`) gagal untuk dynamic `dns-prefetch` -> PO memilih **Option A (Accept Residual DNS Risk)** (`2026-12-03`) -> **Worker Isolation (`worker-src 'none'`) + hapus Blackhole Proxy** (`2026-12-04`) -> `E2E-04` (`task-10092`, `10256`), 9 vektor Export (`task-10251`, `10286`), 13/13 regression E2E (`task-10323`–`10427`), & **Option B `§25 #4`**. Ditutup **`CONDITIONAL PASS`**. |
| **Phase 10B** | `363a370` | PoC Dedicated Local Web Worker (`poc/sprint10b-worker-poc/`, `task-10763`) membuktikan `<meta>` CSP bocor `7` TCP hits di Export & nested `blob:` worker, sedangkan HTTP CSP header pada `.js`/`.mjs` menutup ke `0` hits -> PO mengesahkan **`Opsi 1A + Opsi 2A`** + 3 poin `§8` (`docs/sprint10/SPRINT10_PHASE10B_TECHNICAL_DESIGN.md`) -> implementasi `exportHttpCspInterceptor.ts` (zero `node_modules/` patch), `workerSecurityContracts.ts`, Preview/Export HTTP CSP + lockdown shim `SharedWorker`/`ServiceWorker`, static AST guard (`dependencyScanner.ts`), `104/104` unit tests (`task-11022`), `E2E-04` Phase 10B (`task-11115`, `SSIM >= 0.9987`, `0` sentinel hits), dan **`17/17` offline E2E regression `PASS`** (`task-11122`, `11126`, `11132`, `11133`, `11195`, `11257`). |
| **Phase 10C** | `c63ca76` | **Controlled Local Single-Threaded WASM** (`docs/sprint10/SPRINT10_PHASE10C_TECHNICAL_DESIGN.md`): mengizinkan `.wasm` lokal statis (`<= 25 MB`, validasi 8-byte `\0asm\x01\x00\x00\x00`) di Entry HTML & Dedicated Worker (`'wasm-unsafe-eval'` tanpa `'unsafe-eval'`, tanpa COOP/COEP), `application/wasm` MIME di `assetProtocolCore.ts` dan `@hono/node-server` override di `exportHttpCspInterceptor.ts` (tanpa patch `node_modules/`), preflight + auto-staging `.wasm` + blokir `blob:`/`data:`/external/`SharedArrayBuffer`/`Atomics`/`WebAssembly.Memory({ shared: true })` di `dependencyScanner.ts` + recursive `+` string folding; terverifikasi `105/105` unit (`task-11484`), `localwasm` E2E (`task-11494`, Preview vs Export SSIM `0.998675–0.998706`, `BIT_IDENTICAL`, `0` hits), serta `4/4` impacted regression (`e2e04`, `sprint2`, `sprint4`, `sprint9`). |
| **Phase 10D** | `c09fe7c` | **Passive Online Preview & Online Export via `Opsi 1 — Offline Snapshot Materializer`** (`docs/sprint10/SPRINT10_PHASE10D_TECHNICAL_DESIGN.md`): `PinnedDnsResolver` zero-dep IANA CIDR + `{ all: true, verbatim: true }`, `EgressPolicyEngine` + `SessionQuotaLedger` (`<= 25 MB`/file, `<= 150 MB`/sesi, `15s` timeout, `<= 3` redirects, zero `.svg`/`.js`), `ConsentLedgerService` (DPAPI + HMAC-SHA256), `snapshotFetcher.ts` & `snapshotMaterializer.ts` (CSS `@import`/`url()` & `<img/source srcset>` ke `.mf-snapshots/` + `snapshots.lock.json`, catatan transparan `missing_acao` + `EXTERNAL_CORS_TAINT_WARNING`), `MFPROJ_SCHEMA_VERSION = 2` (backward-compatible `v1`) + parity binding `allowlistDigestSha256`, serta Studio UI two-step consent modal. Preview & Export runtime tetap 100% offline. Terverifikasi `110/110` unit (`task-11837`), `phase10d` E2E (`task-11898`, `task-11904`, SSIM `0.997937–0.998014`, `.mfproj` v2 `complete`), `7/7` impacted regression E2E, & Manual UAT PO real Google Fonts (`PASS`). |
| **Phase 6** | Head `main` | **Release Readiness, Windows Packaging, & Licensing** (`docs/phase6/PHASE6_RELEASE_READINESS_DESIGN.md`): `src/shared/runtimePaths.ts` (`app.isPackaged` safe untuk `ffmpeg.exe`, `ffprobe.exe`, `chrome-headless-shell.exe`, & `deps-catalog`), fix `visualParity.ts` bare CLI calls + sync `onRenderComplete` queue snapshot di `studioApp.ts` + `__hfWaitForSeekCompletion` pada `e2e04`/`localwasm`, `scripts/prepare-release-resources.mjs`, `THIRD_PARTY_LICENSES.txt` (GPLv3 FFmpeg CLI, Apache-2.0 HyperFrames, MIT/LGPL notices), `docs/COMPATIBILITY_MATRIX_V2.md`, serta `electron-builder` v26.18.0 (`NSIS` & `Portable x64`). Terverifikasi `112/112` unit (`task-12129`), `20/20` Full E2E Sweep + `sprint6d` 4K30/4K60 `COMPLETED` (`task-12266`), & `verify-packaged-app.mjs` pada `MF Motion Gen.exe` (`task-12372`, Clean `PATH`, `parityGateStatus: PASS`, `consoleErrorCount: 0`). |

---

## D. PRODUCT OWNER DECISIONS (BERLAKU & MENGIKAT)

Jangan membuka kembali, membatalkan, atau mengubah keputusan di bawah ini tanpa bukti teknis baru yang material atau otorisasi eksplisit PO:

| # | Keputusan PO & Tanggal | Arti, Batasan, & Konsekuensi Teknis | Status Implementasi & Dokumentasi |
|---|---|---|---|
| 1 | **Candidate D — Offline-first** (`2026-12-02`) | Mempertahankan workflow *offline-first* Sprint 1–9 (`mf-asset://`, lokal asset/package/catalog sebelum Preview & Export). Kandidat transport online **A, B (`Alt 2B`), dan C ditolak** (bukan untuk implementasi maupun PoC). | **FINAL & TERIMPLEMENTASI.** Acuan resmi di [SPRINT10_PHASE10A_PO_ARCHITECTURE_DECISION.md](docs/sprint10/SPRINT10_PHASE10A_PO_ARCHITECTURE_DECISION.md). |
| 2 | **Online Preview Ditunda** (`2026-12-02`) | Passive Online Preview tidak dirilis di Phase 10A. HTML dengan CDN eksternal tetap ditolak di Preview/Export kecuali dilokalisasi lebih dulu. | **FINAL.** `networkPolicyManager.ts` & `hostPreflightValidator.ts` menegakkan default-deny jaringan. |
| 3 | **Online Transport `PR1`–`PR6` `BLOCKED`** (`2026-12-02`) | `EgressPolicyEngine`, `PinnedDnsResolver`, `SessionQuotaLedger`, `HTTPS Gateway`, `Consent Ledger` DPAPI-HMAC, `.mfproj` v2 egress, serta **26 Test ID transport online** (`UT-01`..`UT-17`, `IT-01`..`IT-06`, `E2E-01`..`E2E-03`) tidak diotorisasi. | **FINAL.** Status eksekusi 26 test = `NOT RUN`, aplikabilitas thd Candidate D = `NOT APPLICABLE`. |
| 4 | **Online Export Ditunda ke Phase 10D (`ONLINE_EXPORT_DEFERRED_TO_10D`)** (`2026-12-02`) | Online Export tetap dilarang di Phase 10A dan baru dijadwalkan di Phase 10D (bersama validated online asset snapshot + preview/export parity gate). | **FINAL.** Ditegakkan secara perilaku di Export offline (`RenderCoordinator.render()` -> `validateCompositionPreflight()`, `EXPORT_RUNTIME_CSP_META`). |
| 5 | **Option A — Accept Residual DNS Risk** (`2026-12-03`) | Electron `45.4.1` tidak menyediakan switch `--dns-prefetch-disable`, dan 6 mitigasi per-sesi (`M1`–`M6`) gagal menahan dynamic JS `<link rel="dns-prefetch">`. PO menerima risiko residu metadata/side-channel DNS secara sadar tanpa OS containment (`Option B`), tanpa rebuild runtime (`Option C`), tanpa `A3` (`--host-resolver-rules`, historis `0/3` di `RenderWorker`), & tanpa `C2`. **Jaminan resmi:** **`Zero HTTP/WS payload egress — bukan zero-DNS guarantee`**. | **FINAL.** Tercatat di [SPRINT10A_RESIDUAL_DNS_RISK_DECISION_BRIEF.md](docs/sprint10/SPRINT10A_RESIDUAL_DNS_RISK_DECISION_BRIEF.md) & [DNS_PREFETCH_MITIGATION_FEASIBILITY.md](docs/sprint10/DNS_PREFETCH_MITIGATION_FEASIBILITY.md). |
| 6 | **Worker Isolation Mandatory** (`2026-12-04`) | Preview CSP (`buildPreviewEntryCsp()`) dan Export (`EXPORT_RUNTIME_CSP_META`) **wajib** mencantumkan & menegakkan `worker-src 'none'` terhadap `Worker`, `SharedWorker`, dan `ServiceWorker`, terverifikasi runtime via Preview `E2E-04` dan Export `chrome-headless-shell`. AST scanner bukan pengganti enforcement runtime. Dedicated Local Web Worker baru dibuka di **Phase 10B**. | **FINAL, TERIMPLEMENTASI, & `PASS`.** Diubah di `assetProtocolCore.ts`, `hyperFramesProducerAdapter.ts`, diuji di `workerIsolationVerification.mjs` (`task-10092`, `task-10256`). |
| 7 | **Kewajiban Blackhole Proxy Dihapus** (`2026-12-04`) | Kewajiban `session.setProxy("<-loopback>")` (warisan desain transport online) dihapus dari acceptance criteria Candidate D dan diganti acceptance criterion berbasis perilaku isolasi (`CSP` + `webRequest.onBeforeRequest` + uji loopback/LAN). Kedua mekanisme tidak boleh diklaim setara secara teknis. | **FINAL & TERVERIFIKASI** (`task-9541`: `0` hits ke `127.0.0.1`, `localhost`, `[::1]`, LAN `192.168.1.100`). |
| 8 | **§25 #4 Option B — Behavior-Based Acceptance** (`2026-12-04`) | Blokir Online Export dinilai berdasarkan **perilaku aktual yang diterapkan & teruji**, bukan keberadaan konstanta literal `ONLINE_EXPORT_DEFERRED_TO_10D` atau parameter `{ context: "export" }` di `src/`. `ONLINE_EXPORT_DEFERRED_TO_10D` adalah roadmap/status marker Phase 10D; `IT-06` tetap `NOT RUN`/`NOT APPLICABLE` & tidak memblokir `§25 #4`; `benchmark4KStatus: SKIPPED_BY_DEFAULT` dipisahkan sebagai evaluasi performa opsional; **tidak ada kode baru**. | **TERVERIFIKASI SELESAI DI REPO & DOKUMENTASI.** Tercatat di `SPRINT10_PHASE10A_TECHNICAL_DESIGN.md` & `SPRINT10A_CANDIDATE_D_FINAL_GATE_ASSESSMENT.md`. |
| 9 | **Phase 10B — `Opsi 1A + Opsi 2A` + `§8` Trade-Offs** (`2026-12-05`) | Membuka **Dedicated Local File Worker** (`new Worker("./...")` classic `.js` & module `.mjs`) dengan kontrak: **1)** HTTP `Content-Security-Policy` wajib (`worker-src 'none'`, `connect-src`, `script-src`) pada `.js`/`.mjs`/`.cjs` di Preview & Export tanpa menyentuh `node_modules/`; **2)** Inline `<head>` lockdown shim menutup `SharedWorker` & `ServiceWorker`; **3)** Ekstensi worker di Preflight & Preview dibatasi `.js`/`.mjs` saja; **4)** Kontrak `E2E-04` diperbarui ke Phase 10B (dokumen 10A tetap historis). `.wasm` tetap di **Phase 10C**. | **FINAL, TERIMPLEMENTASI, & VERIFIED `PASS`** (`104/104` unit, `E2E-04` Phase 10B `PASS`, `17/17` regression `PASS`). Acuan: [SPRINT10_PHASE10B_TECHNICAL_DESIGN.md](docs/sprint10/SPRINT10_PHASE10B_TECHNICAL_DESIGN.md). |
| 10 | **Phase 10C — Controlled Local Single-Threaded `.wasm`** (`2026-12-05`) | Membuka `.wasm` lokal statis (`<= 25 MB`, 8-byte `\0asm\x01\x00\x00\x00`) di halaman & Dedicated Worker memakai `'wasm-unsafe-eval'` (tanpa `'unsafe-eval'`, tanpa COOP/COEP), `application/wasm` MIME di Preview & Export (tanpa patch `node_modules/`), blokir keras `blob:`/`data:`/external `.wasm` + `SharedArrayBuffer`/`Atomics`/`WebAssembly.Memory({ shared: true })`, serta mempertahankan blokir `.wasm` di `.tgz` TAR (`S9-20`). | **FINAL, COMMITTED (`c63ca76`), & VERIFIED `PASS`** (`105/105` unit, `localwasm` E2E `PASS`, `4/4` impacted regression `PASS`). Acuan: [SPRINT10_PHASE10C_TECHNICAL_DESIGN.md](docs/sprint10/SPRINT10_PHASE10C_TECHNICAL_DESIGN.md). |
| 11 | **Phase 10D — `Opsi 1 Offline Snapshot Materializer`** (`2026-12-06`) | Passive Online Preview & Online Export diimplementasikan dengan menyedot aset pasif eksternal (`stylesheet`, `font`, `image`, `media`, zero `.svg`/`.js`) melalui HTTPS Main Process ber-DNS pinning & kuota ke `<stageDir>/.mf-snapshots/` + `snapshots.lock.json` setelah persetujuan eksplisit PO (two-step UI consent + DPAPI/HMAC ledger) + `MFPROJ_SCHEMA_VERSION = 2` (backward-compatible `v1`), sementara Preview & Export runtime tetap 100% offline. | **FINAL, COMMITTED (`c09fe7c`), & VERIFIED `PASS`** (`110/110` unit, `phase10d` E2E `PASS`, `7/7` impacted regression E2E, & Manual UAT `PASS`). Acuan: [SPRINT10_PHASE10D_TECHNICAL_DESIGN.md](docs/sprint10/SPRINT10_PHASE10D_TECHNICAL_DESIGN.md). |
| 12 | **Phase 6 — Release Scope V2.0, FFmpeg GPLv3 CLI, & `electron-builder` (`Opsi A + Opsi 1 + Opsi P1`)** (`2026-12-06`) | Scope V2.0 dikunci di **MP4 H.264 + MOV ProRes 4444 Alpha** (WebM/VP9 & standalone `renderFrame` ditunda ke **V2.1+**). FFmpeg/FFprobe `7.0.2` static (`GPLv3`, `libx264`) dan `chrome-headless-shell@158.0.8127.36` dibundle sebagai external CLI binaries di `extraResources` (`resources/bin/`) dengan `THIRD_PARTY_LICENSES.txt`; packaging Windows memakai `electron-builder` (`NSIS` + `Portable x64`). | **FINAL & COMMITTED (`d188a66`)** (`112/112` unit, `20/20` E2E, `sprint6d` 4K30/4K60 `COMPLETED`, & Clean `PATH` packaged `PASS`). Acuan: [PHASE6_RELEASE_READINESS_DESIGN.md](docs/phase6/PHASE6_RELEASE_READINESS_DESIGN.md). |
| 13 | **Deklarasi Permanen No-Audio & Prompt AI Studio V2.0 (`2.0.0` + `icon.ico`)** (`2026-12-07`) | PO menetapkan **aplikasi ini adalah studio motion graphics visual murni tanpa audio (Audio permanen OUT OF SCOPE, bukan V2.1)**. Versi dinaikkan ke **`2.0.0`**, custom `icon.ico` (`256x256`) disematkan via `signExecutable: false` + `BrowserWindow`, dan tombol UI **`Copy Prompt AI Studio`** menyalin [GEMINI_AI_STUDIO_PROMPT_V2.md](docs/GEMINI_AI_STUDIO_PROMPT_V2.md) (kontrak `window.__hf.seek` / `window.__timelines` + larangan `<audio>`/WebAudio). | **FINAL, TERIMPLEMENTASI, & VERIFIED `PASS`** (`114/114` unit, `dropdown` + `sprint2`, `package:win` `2.0.0`, & `verify-packaged-app.mjs` Clean `PATH` `PASS`; menunggu otorisasi commit & release sign-off). |

---

## E. SECURITY & REGRESSION EVIDENCE

Aturan keras saat membaca evidence: **jangan pernah mencampur status `PASS`, `CONDITIONAL PASS`, `PARTIALLY VERIFIED`, `INCONCLUSIVE`, `SKIPPED_BY_DEFAULT`, `NOT RUN`, `NOT APPLICABLE`, dan `BLOCKED`.**

### 1. Klasifikasi Evidence per Jenis & Batas Cakupannya

| Jenis Evidence | Cakupan Sebenarnya | Hasil Teramati & ID Task / Artefak | Batasan Wajib (Do Not Overclaim) |
|---|---|---|---|
| **Preview Network Isolation (Runtime)** | Preview `WebContentsView` (`mf-asset://` via `CSP` + `webRequest.onBeforeRequest`) pada Electron `45.4.1` | **`PASS` untuk jalur langsung (`task-9541`, `poc/sprint10-candidate-d-isolation/verify-network-isolation.mjs`):** `0` sentinel hits pada `fetch`/`XHR`/`<img>`/`<script>`/`<link>`/`<iframe src>` HTTP/HTTPS (`ISO-HTTP-01..07`), `ws://`/`wss://` (`ISO-WS-01..02`), loopback `127.0.0.1`/`localhost`/`[::1]` (`ISO-LOOP-01..03`), LAN `192.168.1.100` (`ISO-LAN-01`), dan `<link rel="preconnect">` (`ISO-DNS-02`); `URL_REQUEST_START_JOB: 0`; `window.open` & navigasi non-entry diblokir (`ISO-NAV-01..02`). | **1)** **`ISO-RED-01..03` (Redirect chain `302`) = `INCONCLUSIVE`** (Hop 1 langsung ditolak sehingga target `302` tidak pernah tercapai/diuji); **2)** Pengukuran via Chromium NetLog + sentinel lokal, bukan packet capture OS/NIC (Wireshark/ETW); **3)** `ISO-DNS-01` (`dns-prefetch` dinamis JS) membocorkan `80` B UDP DNS (`1.1.1.1:53` di baseline `task-9634`), diterima PO via `Option A`. |
| **Preview Hardening Permission & WebRTC (Runtime)** | `PreviewContainerManager` + `networkPolicyManager.ts` pada Session 1 & 2 | **`PASS` (`task-9519`, `tests/e2e/candidateDPreviewHardeningVerification.mjs`, `tmp/candidate-d-hardening-e2e/candidate_d_hardening_report.json` — dijalankan ulang `2026-12-04` exit `0`):** `geolocation`, `notifications`, `camera`, `microphone`, `usb`/`hid`/`serial`, `permissions.query`, dan `iframe srcdoc` permissions ditolak (`false`); `getWebRTCIPHandlingPolicy() === "disable_non_proxied_udp"`; STUN probe ke listener lokal mencatat `udpStunHits: 0`, `webrtcCandidateCount: 0`, `nonProxiedUdpCandidateCount: 0`. | Tidak ada kamera fisik pada host uji (`getUserMedia` video mengembalikan `NotFoundError`, sementara handler permission sendiri teruji langsung mengembalikan `false` di unit test `securityProtocol.test.mjs`). |
| **Worker Isolation (`E2E-04` Preview & Export Runtime)** | `buildPreviewEntryCsp()` + `EXPORT_RUNTIME_CSP_META` (`worker-src 'none'`) di Preview (`mf-asset://`) & Export (`http://localhost` via `chrome-headless-shell@158.0.8127.36`) | **`PASS` (`task-10092`, `task-10256`, `tests/e2e/workerIsolationVerification.mjs`, `tmp/worker-isolation-e2e/e2e04_worker_isolation_report.json`):** **Preview:** Dedicated & SharedWorker (`mf-asset://` & `blob:`) memicu `4` event CSP `worker-src`; `https://` memicu Same-Origin `SecurityError`; `serviceWorker.register` ditolak skema `mf-asset://` (`TypeError`, `registrationCount = 0`); `0` canary. **Export:** `20/20` telemetry boolean `true`, `authorWildcardStripped: true`, `0` canary, `registrationCount = 0`, MP4 export sukses `15 frames` (`5117` B). Probe diagnostik terisolasi mengonfirmasi `worker-src` event pada `local-worker.js`, `shared-worker.js`, dan `sw.js` (`SecurityError: ... violates the Content Security Policy`). | **Pemisahan wajib:** Penolakan ServiceWorker di Preview disebabkan keterbatasan skema protokol `mf-asset://` sebelum CSP (bukan bukti langsung CSP), sedangkan di Export (`http://localhost`) terbukti langsung oleh CSP `worker-src 'none'`. Label telemetry JSON `serviceWorkerBlockedByCspOrSecurityError` bersifat `OR` dan tidak dipakai tunggal tanpa probe diagnostik. |
| **Export Dynamic Network Egress (Runtime)** | Jalur Export aktual: `RenderCoordinator -> RenderWorkerHost -> HyperFramesProducerAdapter -> chrome-headless-shell@158.0.8127.36` | **`PASS` untuk 9 vektor (`task-10251` + `task-10286`):** **1) `task-10251`** (`poc/sprint10-candidate-d-export-isolation/export_dynamic_egress_report.json`): `fetch` HTTP, `XMLHttpRequest` HTTP, `WebSocket` WS, `fetch` HTTPS, `WebSocket` WSS (`5` event `securitypolicyviolation` `connect-src 'self'`, `0` koneksi/byte pasca-Export setelah positive control). **2) `task-10286`** (`export_sendbeacon_eventsource_report.json`): `navigator.sendBeacon` HTTP/HTTPS, `EventSource` HTTP/HTTPS (`4` event CSP `connect-src`, `0` koneksi/byte pasca-Export setelah positive control; `sendBeacon() === true` bukan bukti terkirim & constructor `EventSource` sukses bukan bukti koneksi terbuka karena `opened: false`, `readyStateAtEnd: 2`). | Berlaku spesifik untuk **Export `RenderWorker`** (`EXPORT_RUNTIME_CSP_META`), bukan otomatis bukti Preview `WebContentsView`. Bukan bukti packet capture OS/NIC. |
| **Static Analysis & Preflight (Static)** | `hostPreflightValidator.ts`, `dependencyScanner.ts`, `jsStaticScanner.ts` | **`PASS`:** Memblokir URL/font eksternal (`EXTERNAL_NETWORK_DISALLOWED`/`EXTERNAL_FONT_DISALLOWED`), `importmap`/`esm_import` unlisted CDN, dan worker statis sebelum Preview/RenderWorker (`sprint1`: `workerNeverSpawned: true`). | **Bukan pengganti runtime enforcement** (`CSP`, `webRequest`, dan browser sandbox tetap wajib). |
| **Unit Tests** | `npm run test:unit` (19 file unit test saat ini di `package.json`; `100` subtest tercatat pada `task-10088`) | **`PASS` (`100/100` pada `task-10088`, `0` fail, `0` skipped)** pasca-perubahan Worker Isolation (`2026-12-04`). | Log `task-10088` memverifikasi 15 suite (`100/100`); periksa daftar lengkap file di `package.json` (`19` file terdaftar pada commit `6044134`). |
| **Offline E2E Regression Sprint 1–9** | Seluruh offline workflow pasca-implementasi Worker Isolation (`worker-src 'none'`) | **`PASS` penuh (`2026-12-04`):** `sprint2` (`task-10096`), `sprint4` (`task-10100`), `sprint8` (`task-10104`), `sprint9` (`task-10108`), `e2e04` (`task-10092`/`10256`), `candidateDPreviewHardening` (`task-9519` re-run `2026-12-04`), plus **13/13 suite tersisa (`13 PASS, 0 FAIL, 0 NOT RUN, 0 BLOCKED`)** pada `poc/sprint10-candidate-d-regression/remaining_regression_report.json` (`sprint1` `task-10323`, `sprint3` `task-10417`, `sprint5` `task-10422`, `sprint6c` `task-10368`, `sprint6d` `task-10427`, `sprint7` `task-10381`, `outputdir` `task-10387`, `stabilization` `task-10392`, `largefolder` `task-10397`, `batch23` `task-10402`, `batch100` `task-10407`, `dyncap` `task-10412`, `dropdown` `task-10363`). | **Transparansi kegagalan awal:** `sprint3` (`task-10328`), `sprint5` (`task-10334`), & `sprint6d` (`task-10373`) gagal pada run pertama saat *environmental contention strongly supported by evidence* (`npm start` Electron `PID 14756` mengunci shared `AppData\Roaming\Electron` cache & meluncurkan >20 `chrome-headless-shell`/`ffmpeg` 4K60 lewat `PID 62684`), dan ketiganya lulus saat re-run tanpa ubah kode/test/fixture/config (`task-10343`). |
| **Benchmarks (1080p30 vs 4K30/4K60)** | `sprint6d` (`task-10427`) & `stabilization` (`task-10392`) | **`benchmark1080p30`: `PASS`** (`7858 ms`, `90/90` frames, `peakElectronMB: 886.25`, `mp4Gate minSsim: 0.988615`, `proresGate minSsim: 0.997648`, `alphaPassed: true`, `BIT_IDENTICAL_FRAMES`). Render 4K `3840x2160` fungsional lulus di `stabilization` (`task-10392`). | **`benchmark4KStatus` = `SKIPPED_BY_DEFAULT`** (butuh `MF_RUN_4K_BENCHMARK=1`). Jangan mengklaim throughput benchmark 4K30/4K60 sudah lulus. External worker RAM (`chrome-headless-shell`/`ffmpeg`) tetap `N/A`. |
| **Gate 0 Online PoC (`poc/sprint10-gate0/`)** | Historis arsitektur transport online (`protocol.handle("https")` + `setProxy`) | **`OPEN BLOCKER #1` = `FAIL`** (`onBeforeSendHeaders` `0` panggilan), **`#2` = `PARTIALLY VERIFIED`** (`407,954` B fixture < `10 MB`; font tanpa `ACAO` ikut termuat), **`#3` = `PARTIALLY VERIFIED`** (loopback lolos jika tanpa `"<-loopback>"`; `Alt-Svc`/OS DNS tak terverifikasi). | Hanya arsip historis; **26 Online Transport Test ID (`UT-01`..`17`, `IT-01`..`06`, `E2E-01`..`03`) tetap `NOT RUN` (`NOT APPLICABLE` thd Candidate D)**. |

*(Catatan lokasi artefak: `poc/...` berada di repository working tree sebagai untracked files; laporan E2E JSON di `tmp/...` serta `task-*.log` merupakan artefak eksekusi lokal.)*

---

## F. CURRENT PROJECT STATUS (SNAPSHOT 8 DESEMBER 2026 — V2.1.3 TIMED + LIFETIME OFFLINE LICENSING READY)

### 1. Ringkasan Gate & Status Aktual

- **Sprint 10A (Candidate D Baseline):** `385e53f` (**`CONDITIONAL PASS`** — `§25` blocker mandatory `PASS`; redirect chain `ISO-RED-01..03` = `INCONCLUSIVE`).
- **Phase 10B (Controlled Dedicated Local Web Worker):** `363a370` (**`PASS`**).
- **Phase 10C (Controlled Local Single-Threaded WASM):** `c63ca76` (**`PASS`**).
- **Phase 10D (`Opsi 1 — Offline Snapshot Materializer`):** `c09fe7c` (**`PASS`** — unit, E2E, 7/7 regression, & Manual UAT PO).
- **Phase 6 (`d188a66`) -> V2.0.0 (`5212a57`) -> V2.0.1 (`d0b4acb`):** **Committed & Verified `PASS`.**
- **V2.1.1 Offline Node-Locked Licensing + Separate Admin Keygen `.exe` (`ff1d807`):** **Committed & Verified `PASS`.**
- **V2.1.2 Responsive Tabbed & Collapsible Pro Studio UI/UX (`c1c7d67`):** **Committed & Pushed to `origin/main`, Verified `PASS`.**
- **V2.1.3 Custom-Days Offline Licensing + Dual-Anchor DPAPI + Prompt 10s (`2026-12-08`–`2026-12-09`):** **Terimplementasi, Terverifikasi `PASS`, & Committed to `origin/main`** — payload Ed25519 tipe `0x02` (`19B` + `64B` sig, kompatibel penuh dgn `0x01` Lifetime), masa aktif bebas `1..65.535` hari tepat `N × 24 jam`, **Dual-Anchor High-Water Mark DPAPI** (`%APPDATA%\MF Motion Gen\studio-license-v2.dat` + `%LOCALAPPDATA%\MFMotionGenCache\studio-clock-anchor-v2.dat`), re-check 30s & IPC gate `LICENSE_EXPIRED`, StatusBar countdown, App Admin terpisah `release-admin/MF-License-Admin-1.1.0-x64.exe` (`task-13791` + smoke launch `ADMIN_LAUNCH_ALIVE=True`), & default prompt AI Studio `data-duration="10"`. Terverifikasi pasca-edit: `120/120` unit `PASS` (`task-13811`), `2.1.3` packaging (`task-13740`) + `release/SHA256SUMS.txt`, & **`verify-packaged-app.mjs` Clean `PATH` `PASS`** (`task-13748`, `parityGateStatus: PASS`, `exportedMp4Bytes: 3876`, `mfprojBytes: 10146`, `0` violations/errors).

### 2. Remaining Open Tracks & Minor Limitations

1. **Pre-Distribution / Manual Steps (di luar kode):**
   - **Authenticode Code Signing & Clean Windows VM Install Test:** Installer **`2.1.3`** & **`MF-License-Admin-1.1.0-x64.exe`** dibuild dengan `signExecutable: false` (unsigned agar `icon.ico` & metadata tetap tertanam tanpa sertifikat); pemasangan langsung `MF-Motion-Gen-Setup-2.1.3-x64.exe` pada PC/VM Windows bersih terpisah + Authenticode certificate menjadi keputusan PO sebelum distribusi publik.
   - **Permanently Out of Scope:** Audio / suara (`<audio>`, WebAudio, sound track — deklarasi PO `2026-12-07`).
   - **Deferred to V2.1+:** WebM/VP9 alpha, standalone Canvas `renderFrame` adapter, WASM threads (`SharedArrayBuffer` / COOP+COEP), & external dynamic runtime network requests (`fetch`/`ws`).
   - **Redirect Chain Preview (`ISO-RED-01`..`03`):** Tetap `INCONCLUSIVE` di Preview offline (redirect hop 1..3 pada materializer Main teruji di `egressAndSnapshot.test.mjs`).
2. **Catatan Dokumentasi Historis:**
   - Root docs spek awal (`PRD.md`, `AGENTS.md`, `TECHNICAL_DESIGN.md`) masih mencerminkan spek Phase 3/4 historis; kontrak & status aktual Rilis V2.0 mengacu ke [docs/COMPATIBILITY_MATRIX_V2.md](docs/COMPATIBILITY_MATRIX_V2.md), [docs/GEMINI_AI_STUDIO_PROMPT_V2.md](docs/GEMINI_AI_STUDIO_PROMPT_V2.md), dan `GEMINI.md` ini.

### 3. Next Decisions for Product Owner

1. **Backup Private Signing Key Admin:** simpan salinan aman `C:\Users\User\.mf-motion-gen-admin\admin-signing-key.json`.
2. **Final Release Sign-Off `2.1.3`:** setelah uji manual `release/MF-Motion-Gen-Setup-2.1.3-x64.exe` + `release-admin/MF-License-Admin-1.1.0-x64.exe`.

---

## G. WORKING RULES (INSTRUKSI PERMANEN)

### 1. Cara Berpikir Teknis
- Wajib pakai alur: **`Observasi → Hipotesis → Bukti → Root Cause → Fix`**.
- Dilarang melompat ke kesimpulan penyebab masalah atau menuduh komponen rusak sebelum ada bukti log, diff, trace, atau hasil repro yang relevan.

### 2. Efisiensi Eksekusi
- Sebelum menulis kode signifikan, sajikan ringkas: pemahaman requirement, rencana + alasan, file terdampak, risiko/edge case, dan test plan (`AGENTS.md`), lalu tunggu otorisasi PO untuk perubahan non-trivial/arsitektural.
- Jangan mengulang test yang sudah `PASS` bila area terkait tidak disentuh dan tidak ada indikasi regresi.
- Jangan mengejar acceptance criteria atau refactor di luar scope yang disetujui PO.
- Fokus pada blocker material, correctness, security, evidence jujur, dan keputusan PO.

### 3. Git Safety
- **Dilarang** melakukan `git reset --hard`, `git clean`, `git checkout --`, `git commit`, atau `git push` tanpa **otorisasi eksplisit dari PO**.
- Selalu bedakan hasil verifikasi unit vs E2E, run pertama vs re-run, pass penuh vs `SKIPPED_BY_DEFAULT`/`INCONCLUSIVE`/`NOT RUN`.

### 4. Source of Truth & Penanganan Kontradiksi
Urutan prioritas otoritas fakta (dari tertinggi ke terendah):
1. **Keputusan PO terbaru** (mandat langsung PO & decision briefs yang disetujui PO).
2. **Dokumentasi desain & architecture decision terbaru yang disetujui** (`docs/sprint10/*`).
3. **Implementasi aktual di repository** (`src/`, `package.json`, `scripts/`).
4. **Test results & artefak evidence aktual** (`tests/`, `poc/sprint10-*/*.json`, `tmp/*/*.json`, task logs).
5. **Historical conversation summaries / draft lama** (`PRD.md`/`ROADMAP.md` awal, `docs/phase4/*`, referensi kolaborasi dua-agen sebelum `2026-12-05`).

Bila ada kontradiksi antar sumber (misalnya dokumen lama menyebut React sementara `src/renderer/` memakai vanilla TypeScript DOM), **identifikasi kontradiksi itu secara eksplisit kepada PO dan jangan menambalnya dengan asumsi sendiri**.

---

## H. COMMUNICATION STYLE

- Gunakan **bahasa Indonesia informal yang profesional** dengan gaya sapaan **gw / lo** kepada PO.
- Langsung ke inti persoalan (to the point); hindari pengantar panjang atau teori umum yang tidak relevan dengan keputusan teknis.
- Uraikan risiko, keterbatasan bukti, dan trade-off secara konkret berbasis angka/file/mekanisme nyata.
- Jangan mengulang konteks panjang yang sudah diketahui dari `GEMINI.md` ini atau percakapan berjalan.
- Akhiri analisis dengan rekomendasi yang **jelas, berurutan, dan siap langsung dieksekusi** (atau draft prompt Antigravity jika PO tinggal kirim).
