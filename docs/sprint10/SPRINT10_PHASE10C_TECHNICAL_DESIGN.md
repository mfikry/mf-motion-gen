# MF Motion Gen 2.0 — Sprint 10C Technical Design & Security Architecture
## Phase 10C: Controlled Local Single-Threaded WASM

- **Status:** **PO Approved, Implemented, & Verified `PASS` (`2026-12-05`)**
- **Target File:** `docs/sprint10/SPRINT10_PHASE10C_TECHNICAL_DESIGN.md`
- **Prerequisite Baseline:** Phase 10B (`363a370`, `PASS` — Controlled Dedicated Local Web Worker, HTTP CSP + Pre-Author Lockdown Shim)
- **Pinned Runtime:** Windows x64, `electron@45.4.1` (`Chromium 156.0.8078.100`), `@hyperframes/engine@0.9.93`, `@hyperframes/producer@0.9.93`, `chrome-headless-shell@158.0.8127.36`

---

## 1. Keputusan Product Owner & Kontrak Scope Phase 10C

Berdasarkan otorisasi PO (`2026-12-05`) menyetujui rekomendasi teknis Phase 10C:

1. **Hanya File `.wasm` Lokal Statis Single-Threaded:**
   - **Diizinkan:** File `.wasm` lokal relatif (mis. `./assets/calc.wasm`) yang dimuat di Entry HTML maupun dari dalam Dedicated Local Worker (`.js`/`.mjs`) via `fetch()` / `XMLHttpRequest` / `WebAssembly.instantiateStreaming()` / `WebAssembly.instantiate()`, selama lolos containment check (`resolveContainedLocalFile`), header WASM valid (8 byte pertama = magic `\0asm` + version `1`), dan batas ukuran per file **`<= 25 MB` (`26_214_400` bytes)** (selain batas project existing `500 MB` / `1,000` files).
   - **Tetap Diblokir Keras:**
     - `SharedArrayBuffer`, `Atomics`, `new WebAssembly.Memory({ shared: true })`, serta header COOP/COEP (**WASM Threads tetap Non-Goal**).
     - `blob:` / `data:` `.wasm` (`UNSUPPORTED_BLOB_WASM`), URL eksternal `.wasm` (`EXTERNAL_NETWORK_DISALLOWED`), `mf-asset://` hardcoded (`HARDCODED_MF_ASSET_DISALLOWED`), file `> 25 MB` (`WASM_SIZE_LIMIT_EXCEEDED`), biner `.wasm` korup/palsu (`INVALID_WASM_BINARY`), serta `new Worker("./x.wasm")`.
     - `.wasm` di dalam tarball npm user package `.tgz` ([secureTarExtractor.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/main/dependencies/secureTarExtractor.ts#L33)) tetap ditolak (`S9-20` utuh); komposisi memperoleh `.wasm` lewat Folder/ZIP/HTML lokal.

---

## 2. Arsitektur Runtime Preview & Export (Preview–Export Parity)

1. **CSP (`'wasm-unsafe-eval'` Tanpa `'unsafe-eval'` & Tanpa COOP/COEP):**
   - Menambahkan `'wasm-unsafe-eval'` pada direktif `script-src` di:
     - `buildPreviewEntryCsp()` (`script-src 'unsafe-inline' 'wasm-unsafe-eval' <origin>`)
     - `buildPreviewWorkerScriptCsp()` (`script-src 'wasm-unsafe-eval' <origin>`)
     - `EXPORT_RUNTIME_CSP_VALUE` (`script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'`)
     - `EXPORT_WORKER_SCRIPT_HTTP_CSP` (`script-src 'self' 'wasm-unsafe-eval'`)
   - `'unsafe-eval'` **tetap absen**, sehingga `eval()` dan `new Function()` tetap diblokir di halaman maupun worker.
   - COOP/COEP tidak dikirim, sehingga `crossOriginIsolated === false` dan `SharedArrayBuffer` tidak tersedia di runtime.
2. **Preview `mf-asset://` (`src/main/security/assetProtocolCore.ts`):**
   - Menambahkan `".wasm": "application/wasm"` ke `PREVIEW_ASSET_MIME_MAP`.
   - Saat melayani `.wasm`, `evaluateAssetProtocolRequest()` memverifikasi ukuran `<= 25 MB` (`413`) dan 8-byte header `\0asm\x01\x00\x00\x00` (`415`), lalu mengirim `Content-Type: application/wasm`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`.
3. **Export HTTP MIME Override Tanpa Patch `node_modules/` (`src/worker/security/exportHttpCspInterceptor.ts`):**
   - Audit `@hyperframes/producer@0.9.93` (`dist/index.js:615-644`) membuktikan tabel `MIME_TYPES` belum mencantumkan `.wasm` (mengembalikan `application/octet-stream`, yang menggagalkan `WebAssembly.instantiateStreaming()` di `chrome-headless-shell`).
   - `exportHttpCspInterceptor.ts` menimpa header `.wasm` (status `200`/`206`/`304`, loopback GET/HEAD dalam `withExportHttpCspContext`) menjadi `Content-Type: application/wasm`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, tanpa menyentuh `node_modules/`.
4. **Preflight & Auto-Staging (`src/main/validation/dependencyScanner.ts` & `hostPreflightValidator.ts`):**
   - Referensi `.wasm` lokal statis divalidasi di `handleWasmCheck()` dan dimasukkan ke `localFetchTargets` sehingga `collectReferencedRelativePaths()` menyertakannya ke `%TEMP%/mf-motion-gen/export-stage/...`.
   - `Literal` string maupun argumen `fetch()`/`XHR`/`import` di halaman dan worker sama-sama diperiksa; referensi `SharedArrayBuffer` / `Atomics` / `WebAssembly.Memory({ shared: true })` di AST menghasilkan `UNSUPPORTED_WASM_SHARED_MEMORY`.

---

## 3. Rencana Uji Wajib

1. **Unit Tests (`npm run test:unit`):**
   - CSP Preview & Export menyertakan `'wasm-unsafe-eval'` tanpa `'unsafe-eval'`.
   - `assetProtocolCore`: `.wasm` valid -> `200 application/wasm`; `.wasm` header korup (mis. `bad.wasm` `4` byte `\0asm`) -> `415`; `.wasm` `> 25 MB` -> `413`.
   - `exportHttpCspInterceptor`: `@hono/node-server` `.wasm` -> `Content-Type: application/wasm` di dalam Export context (memperbaiki fallback `application/octet-stream`); server luar context tetap tidak tersentuh.
   - `dependencyScanner` + `preflightValidator`: `.wasm` lokal valid (`<= 25 MB`, header `\0asm\x01\x00\x00\x00`) -> `ok: true` + masuk `localFetchTargets` & `collectReferencedRelativePaths()`; `.wasm` `> 25 MB` -> `WASM_SIZE_LIMIT_EXCEEDED`; header rusak -> `INVALID_WASM_BINARY`; `blob:`/`data:` -> `UNSUPPORTED_BLOB_WASM`; external `.wasm` -> `EXTERNAL_NETWORK_DISALLOWED`; `SharedArrayBuffer`/`Atomics`/`WebAssembly.Memory({ shared: true })` -> `UNSUPPORTED_WASM_SHARED_MEMORY`; TAR `.wasm` (`S9-20`) tetap diblokir.
2. **E2E (`tests/e2e/localWasmVerification.mjs`):**
   - Komposisi yang menggerakkan visual lewat `WebAssembly.instantiateStreaming(fetch("./assets/motion.wasm"))` di Entry HTML **dan** di dalam Dedicated Local Worker (`.js`), berjalan di Preview (`mf-asset://`) dan Export (`chrome-headless-shell@158`), tervalidasi Preview–Export visual parity (`SSIM >= 0.985`), repeat Export `BIT_IDENTICAL`, `eval()`/`new Function()`/`SharedArrayBuffer` tetap gagal, `0` hits ke sentinel eksternal, serta `RenderCoordinator` menolak `.wasm` tidak valid sebelum worker di-spawn.
   - Re-run regression suite terdampak (`e2e04`, `sprint2`, `sprint4`, `sprint9`) + `npm run test:unit`, `typecheck`, `build`.

---

## 4. Hasil Verifikasi Aktual (`2026-12-05`)

1. **`npm run typecheck` & `npm run build` (`task-11476`):** `PASS` (exit code `0`).
2. **`npm run test:unit` (`task-11484`):** **`105/105 PASS`** pada `16` suites (`0` fail, `0` cancelled, `0` skipped), mencakup CSP `'wasm-unsafe-eval'` tanpa `'unsafe-eval'`, Preview `mf-asset://` `application/wasm` / `413` / `415`, Export HTTP `.wasm` MIME override di `@hono/node-server`, validasi preflight `.wasm` halaman & worker + dynamic concatenation `prefix + "/model.wasm"` vs static external concat + blokir `blob:`/`data:`/external/`SharedArrayBuffer`/`Atomics`/`WebAssembly.Memory({ shared: true })` + S9-20 TAR `.wasm` block.
3. **`node scripts/run-electron-e2e.mjs localwasm` (`task-11494`):** **`PASS`** (`electron@45.4.1`, `chrome-headless-shell@158.0.8127.36`):
   - **Preview (`mf-asset://`):** `wasmStatus: 200`, `wasmMime: "application/wasm"`, `WebAssembly.instantiateStreaming()` sukses di entry page & Dedicated Worker (`pageX: 40→460`, `workerX: 460→40`), `backwardSeekSsim: 1`, `eval`/`new Function`/`SharedArrayBuffer`/worker external `fetch` tetap terblokir, `0` sentinel hits, `0` network violations.
   - **Export (`chrome-headless-shell`):** Repeat determinism **`BIT_IDENTICAL`**, Preview vs Export SSIM (`0.998679` first, `0.998675` middle, `0.998706` last — ambang `>= 0.985`), seluruh probe keamanan & `application/wasm` MIME telemetry `true`, `0` sentinel hits.
4. **Regresi E2E Terdampak:** `e2e04` (`task-11510` — `PASS`), `sprint2` (`task-11516` — `PASS`), `sprint4` (`task-11522` — `PASS`), `sprint9` (`task-11528` — `PASS`). *(Catatan: 13 suite offline E2E lain yang tidak terdampak tidak diulang di Phase 10C karena sudah lulus penuh di baseline Phase 10B `363a370`.)*
