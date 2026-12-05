# MF Motion Gen 2.0 — Sprint 10B Technical Design & Security Architecture
## Phase 10B: Controlled Dedicated Local Web Worker (`Opsi 1A + Opsi 2A`)

- **Status:** **Implemented & Verified — PO Approved (`Opsi 1A + Opsi 2A`, 5 Desember 2026)**
- **Target File:** `docs/sprint10/SPRINT10_PHASE10B_TECHNICAL_DESIGN.md`
- **Prerequisite Baseline:** Sprint 10A (`385e53f`, `CONDITIONAL PASS` — Candidate D Offline-first + `Option A` Residual DNS + Worker Isolation `worker-src 'none'` + `§25 #4` Option B)
- **Empirical PoC Evidence:** `poc/sprint10b-worker-poc/` (`preview_worker_poc_report.json`, `export_worker_poc_report.json`, `phase10b_worker_poc_summary.json`, `task-10763`)
- **Pinned Runtime:** Windows x64, `electron@45.4.1` (`Chromium 156.0.8078.100`, `Node.js v24.22.3`), `@hyperframes/engine@0.9.93`, `@hyperframes/producer@0.9.93`, `@hono/node-server@2.1.11`, `chrome-headless-shell@158.0.8127.36`

---

## 1. Keputusan Product Owner (`Opsi 1A + Opsi 2A`) & Batasan Scope

Mengacu pada bukti runtime PoC Phase 10B (`poc/sprint10b-worker-poc/`, `task-10763`), PO menyetujui arah desain Phase 10B berikut:

1. **Opsi 1A — Mandatory HTTP `Content-Security-Policy` Header pada `.js` / `.mjs` / `.cjs` di Preview & Export (Zero `node_modules/` Patch):**
   - Header HTTP `Content-Security-Policy` wajib dikirim pada response subresource script (`.js`, `.mjs`, `.cjs`) baik pada Preview (`mf-asset://`) maupun pada local Export HTTP server (`http://localhost:<port>`), tanpa mengubah file apa pun di dalam `node_modules/@hyperframes/*`.
   - Entry HTML mengizinkan **only** worker same-origin (`worker-src <origin>` pada Preview, `worker-src 'self'` pada Export), sedangkan script worker itu sendiri menerima header CSP terpisah dengan `worker-src 'none'`, `connect-src <origin|'self'>`, dan `script-src <origin|'self'>` sehingga **`WorkerGlobalScope` terisolasi penuh pada kedua runtime (Preview–Export Parity)**.
2. **Opsi 2A — Strictly Dedicated Local File Worker Only:**
   - **Diizinkan:** `new Worker("./...")` dan `new Worker("./...", { type: "module" })` dengan path relatif statis menuju file lokal (`.js`, `.mjs`, `.cjs`) di dalam root komposisi yang lolos path containment, ADS check, dan Pass 5 AST scan rekursif.
   - **Tetap Diblokir Keras (Preflight + Runtime):**
     - `SharedWorker` (constructor maupun alias/properti dinamis `window.SharedWorker`, `globalThis["SharedWorker"]`, dll.).
     - `ServiceWorker` (`navigator.serviceWorker.register(...)` dan akses ke `ServiceWorkerContainer`).
     - `blob:` worker dan `data:` worker — baik pada level halaman entry maupun nested worker dari dalam Dedicated Worker.
     - Dynamic / non-literal worker URL (`new Worker(expr)`), external network worker (`http://`, `https://`, `ws://`, `wss://`), serta nested `new Worker(...)` di dalam file worker.
     - Worker eksternal jaringan, `fetch`/`XHR`/`WebSocket`/`importScripts` keluar, dan `.wasm` inside worker (WASM tetap ditunda ke **Phase 10C**).

### Batas Non-Goals Phase 10B

- Tidak membuka akses jaringan keluar / Passive Online Preview (tetap deferred; Candidate D + Option A tetap mengikat).
- Tidak membuka `SharedWorker`, `ServiceWorker`, `blob:`/`data:` worker, ataupun Local WASM (`Phase 10C`).
- Tidak memodifikasi file dalam `node_modules/@hyperframes/*` atau `node_modules/@hono/*`.

---

## 2. Mengapa Desain `<meta>` CSP Saja Tidak Aman (Ringkasan Bukti PoC `task-10763`)

PoC terisolasi di `poc/sprint10b-worker-poc/` membuktikan dua kegagalan fatal apabila CSP hanya dipasang pada entry HTML tanpa HTTP `Content-Security-Policy` response header pada file `.js`/`.mjs`:

| Pengujian PoC (`task-10763`) | Tanpa HTTP CSP Header pada `.js`/`.mjs` | Dengan HTTP CSP Header pada `.js`/`.mjs` (`caseB` Preview / `mode3` Export) |
|---|---|---|
| **Preview (`electron@45.4.1`, `caseA` vs `caseB`)** | `nestedBlobWorker` (`new Worker(blobUrl)` dari dalam Worker) **berjalan (`ran: true`)**. Egress `fetch`/`XHR`/`WS`/`importScripts` hanya tertahan oleh `webRequest.onBeforeRequest`, **bukan** oleh CSP `WorkerGlobalScope`. | `nestedBlobWorker`, `nestedLocalWorker`, `fetch`, `XHR`, `WebSocket`, dan `importScripts` eksternal **seluruhnya diblokir langsung oleh CSP `WorkerGlobalScope`** (`0` sentinel hits, `0` `webRequest` leakage). |
| **Export (`chrome-headless-shell@158.0.8127.36`, `mode1`/`mode2` vs `mode3`)** | Worker mengabaikan `<meta>` CSP entry HTML (`EXPORT_RUNTIME_CSP_META`). `fetch`, `XHR`, `importScripts`, dan `WebSocket` ke `127.0.0.1` **bocor (`7` TCP connections: `5` HTTP `200 OK` + `2` WS upgrades)** dan `nestedBlobWorker` **berjalan (`ran: true`)**. | Seluruh `7` probe eksternal + nested `blob:`/`local` worker **diblokir langsung oleh CSP `WorkerGlobalScope`** dengan **`0` TCP, `0` HTTP, `0` WS hits**. |
| **`SharedWorker` di bawah `worker-src <origin>` / `'self'`** | **Berjalan (`sharedWorkerRan: true`)**; `webRequest` di Preview melaporkan `resourceType: "script"` (sama persis dengan Dedicated Worker). | **Masih berjalan di entry** bila hanya mengandalkan `worker-src` karena `SharedWorker` tunduk pada direktif `worker-src` yang sama. Wajib diblokir lewat **Preflight/AST + pre-author runtime lockdown shim**. |
| **`ServiceWorker` di bawah `worker-src <origin>` / `'self'`** | Preview diblokir protokol `mf-asset://` (`TypeError`); Export pada server polos berhasil register (`regCount: 1`), sementara pola `fileServer.js` menolak dengan `403`. | Preview diblokir skema `mf-asset://`; Export diblokir `fileServer` `403` + AST + pre-author runtime lockdown shim. |

---

## 3. Hasil Inspeksi Mekanisme Server `@hyperframes/producer` & `@hyperframes/engine`

Audit langsung terhadap `node_modules/@hyperframes/producer/dist/` dan `node_modules/@hyperframes/engine/dist/` menemukan fakta arsitektur berikut:

1. **`createFileServer` adalah fungsi internal tertutup di dalam `@hyperframes/producer/dist/index.js`:**
   - Definisi berada pada `node_modules/@hyperframes/producer/dist/index.js:1148-1296` (dan dipublikasikan paralel pada bundle internal `distributed.js`, `public-server.js`).
   - Di jalur utama `executeRenderJob()` (`index.js:16077`) → `executeRenderPipeline()` (`index.js:16127`), `createFileServer(...)` dipanggil langsung melalui lexical closure pada **5 titik** (`L11273` probe preflight media, `L16621` frame capture utama, serta helper `L19251`, `L19370`, `L22203`).
2. **Tidak ada opsi API publik untuk mengganti URL server atau menambah header HTTP:**
   - Baik `RenderConfig` (`node_modules/@hyperframes/producer/dist/services/renderOrchestrator.d.ts:18-160`), `EngineConfig` (`node_modules/@hyperframes/engine/dist/config.d.ts:14-120`), maupun `executeRenderJob()` (`index.js:16077`) **tidak** menerima `serverUrl`, `fileServer`, `responseHeaders`, atau `csp`.
   - `FileServerOptions` (`producer/dist/services/fileServer.d.ts:129-146`) hanya menyediakan `preHeadScripts`, `headScripts`, dan `bodyScripts` untuk penyuntikan ke `.html` — bukan header HTTP aset `.js`/`.mjs`.
   - Akibatnya, pendekatan **custom `serverUrl` atau meneruskan instance `createFileServer()` buatan sendiri (Opsi E3) tidak dimungkinkan tanpa mengubah `node_modules/@hyperframes/producer`**, sehingga **Opsi E3 ditolak**.
3. **Perilaku `createFileServer` saat menyajikan aset (`index.js:1168-1295`):**
   - Menggunakan `Hono` + `{ serve } from "@hono/node-server"` (`index.js:369-370`, `L1272`: `serve({ fetch: app.fetch, port, hostname: "127.0.0.1" })`, returning `http://localhost:${boundPort}` di `L1277`).
   - Middleware `loadEachFileOnlyAsItsNamedType` (`L1168-1171`) menambahkan `X-Content-Type-Options: nosniff`.
   - Middleware `refuseServiceWorkerScripts` (`L1173-L1178`) sudah menolak request ber-header `Service-Worker` atau `Sec-Fetch-Dest: serviceworker` dengan `403 Forbidden`.
   - Handler file `.js`/`.mjs`/`.cjs` (`L1242-L1261`) mengembalikan `Response` hanya dengan `Content-Type`, `Content-Length`, `Accept-Ranges`, `Content-Range` — **tanpa `Content-Security-Policy` dan tanpa `Cache-Control: no-store`**.
4. **Bagaimana `@hono/node-server@2.1.11` menulis respons Node.js (`node_modules/@hono/node-server/dist/index.mjs`):**
   - `createAdaptorServer()` (`L1353-L1370`) memanggil `(options.createServer || createServer)(...)` menggunakan `import { STATUS_CODES, ServerResponse, createServer } from "node:http"` (`L2`).
   - Di dalam request handler (`L1031`, `L1041`), seluruh header respons ditulis via **`outgoing.writeHead(res.status, resHeaderRecord)`** pada instance standar `node:http.ServerResponse`.
5. **Status `PRODUCER_RESTRICT_PAGE_NETWORK` (`engine/dist/services/browserManager.js:641`, `captureProxy.js:60-120`):**
   - Proxy tersebut hanya memblokir IP privat/loopback selain `pageServerHost`, tetap **mengizinkan seluruh alamat IP/domain publik internet**, dan tidak menyuntikkan header CSP. Oleh karena itu `PRODUCER_RESTRICT_PAGE_NETWORK` **tidak** menggantikan header HTTP CSP maupun blokir egress eksternal Offline-first.

---

## 4. Desain Solusi Konkret Export HTTP CSP Injection (Zero `node_modules/` Edits)

Karena seluruh eksekusi `@hyperframes/producer` berjalan terisolasi di dalam child process **`Electron.utilityProcess`** ([src/worker/renderWorker.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/worker/renderWorker.ts#L14-L22)) — bukan di Main Process dan bukan shared dengan `Studio` — penyuntikan HTTP CSP header pada Export dapat dilakukan secara deterministik dan bersih di boundary Node.js `RenderWorker`.

### Perbandingan Dua Kandidat Implementasi Node HTTP Interceptor

| Aspek | Kandidat E1 *(Recommended)* — Bootstrap Wrapper `http.createServer` + `syncBuiltinESMExports()` + `AsyncLocalStorage` | Kandidat E2 *(Fallback Alternatif)* — Wrapper `http.Server.prototype.emit("request")` / `ServerResponse.prototype.writeHead` |
|---|---|---|
| **Titik Pasang** | Modul baru `src/worker/security/exportHttpCspInterceptor.ts` dipanggil di `src/worker/renderWorker.ts` **sebelum** lazy `import("./adapters/hyperFramesProducerAdapter.js")`, atau di entry bootstrap worker, memanggil `module.syncBuiltinESMExports()`. | Sama (`exportHttpCspInterceptor.ts`), membungkus `http.Server.prototype.emit` untuk event `"request"` tanpa bergantung urutan import ESM. |
| **Ketergantungan Urutan Import ESM** | Mengandalkan pemanggilan `syncBuiltinESMExports()` sebelum `@hono/node-server` mengevaluasi `import { createServer } from "node:http"`. *(Catatan: `renderWorker.ts:14-22` saat ini SUDAH lazy-load `hyperFramesProducerAdapter.js`, namun unit test yang mengimpor `HyperFramesProducerAdapter` langsung bisa memuat `@hono/node-server` lebih awal!)* | **Bebas urutan import ESM** — tetap bekerja meskipun test/module mengimpor `@hyperframes/producer` sebelum interceptor diaktifkan, selama wrapper dipasang pada `Server.prototype.emit` / `ServerResponse.prototype.writeHead` sebelum job `render()` mulai mendengar koneksi. |
| **Rekomendasi Arsitektural** | Gunakan **kombinasi terbaik (`E1 + guard E2`)** atau **E2 yang terikat ketat `AsyncLocalStorage`**: bungkus `http.Server.prototype.emit` pada event `"request"` (hanya saat `exportCspStorage.getStore()` aktif untuk job `HyperFramesProducerAdapter.render()`) guna membungkus `res.writeHead` per-request! | Bebas masalah ESM binding ordering di production `renderWorker` **dan** unit test Node.js, nol modifikasi `node_modules/`, nol side effect saat di luar `exportCspStorage.run(...)`. |

### Spesifikasi Teknis `installExportHttpCspHook()` & `withExportHttpCspContext()`

Buat modul internal terisolasi `src/worker/security/exportHttpCspInterceptor.ts`:

1. **Idempotent Hook Installation (`installExportHttpCspHook()`):**
   - Dipanggil sekali (idempoten) di constructor/awal `HyperFramesProducerAdapter.render()` dan di bootstrap `renderWorker.ts`.
   - Membungkus `http.Server.prototype.emit` **hanya** untuk event `"request"` apabila `exportCspContextStorage.getStore()` aktif (`ctx.active === true`).
   - Guard keamanan agar tidak pernah memengaruhi server selain local Export file server:
     - Pastikan `req` berasal dari loopback `127.0.0.1` / `::1` / `::ffff:127.0.0.1` (`req.socket.localAddress` loopback), `req.method === "GET" || req.method === "HEAD"`.
2. **Aturan Penyuntikan Header pada `res.writeHead` (`injectExportHttpHeaders`):**
   - Parse pathname bersih dari `req.url`: hilangkan query/fragment (`const rawPath = (req.url ?? "/").split(/[?#]/, 1)[0]`), normalkan lowercase `ext = path.posix.extname(rawPath === "/" ? "/index.html" : rawPath).toLowerCase()`.
   - Saat `res.writeHead(statusCode, reasonOrHeaders, maybeHeaders)` dipanggil dan status berada di rentang sukses (`200`–`299` atau `304`):
     - **Untuk Worker/Module Script (`ext === ".js" || ext === ".mjs" || ext === ".cjs"`):**
       - Pastikan header `Content-Security-Policy` diset/ditimpa ke:
         ```text
         default-src 'none'; script-src 'self'; connect-src 'self'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';
         ```
       - Pastikan `Cache-Control: no-store` dan `X-Content-Type-Options: nosniff` ikut terpasang.
     - **Untuk Entry / Sub-HTML (`ext === ".html" || ext === ".htm"`):**
       - Suntikkan juga HTTP header `Content-Security-Policy` yang selaras dengan `EXPORT_RUNTIME_CSP_VALUE` (`worker-src 'self'; connect-src 'self'; ...`) sebagai lapisan tambahan di atas `<meta>` tag agar header & meta identik.
   - Pastikan pembungkusan `writeHead` menangani kedua overload signature Node.js (`writeHead(status, headers)` dan `writeHead(status, statusMessage, headers)`) serta membaca header existing via `res.getHeader(...)` / objek argument `headers` tanpa melempar error atau merusak `Content-Length` / streaming `206`.
   - Catat counter telemetri per job di `ctx` (mis. `injectedScriptCspCount`, `injectedHtmlCspCount`) agar dapat diaudit di unit test dan E2E telemetry!

---

## 5. Desain Perubahan Per Komponen

### 5.1 Kontrak Bersama (`src/shared/renderContracts.ts`)

Tambahkan `PreflightCode` yang eksplisit & audit-friendly agar penolakan worker tak diizinkan terbaca jelas oleh UI Studio dan unit test:
- `"UNSUPPORTED_SHARED_WORKER"` — penggunaan `SharedWorker` (constructor, properti global, atau bypass alias).
- `"UNSUPPORTED_SERVICE_WORKER"` — penggunaan `navigator.serviceWorker` / registrasi ServiceWorker.
- `"UNSUPPORTED_BLOB_WORKER"` — penggunaan `blob:` / `data:` pada `new Worker(...)` atau `URL.createObjectURL(...)` di worker URL.
- `"UNRESOLVED_DYNAMIC_WORKER"` — argumen non-literal pada `new Worker(expr)` atau nested `new Worker(...)` di dalam file worker lokal.

*(Tetap pertahankan `"EXTERNAL_NETWORK_DISALLOWED"` untuk `new Worker("https://...")` atau `importScripts("https://...")` eksternal.)*

### 5.2 Preview Runtime (`src/main/security/assetProtocolCore.ts`)

1. **CSP Halaman Entry (`buildPreviewEntryCsp(expectedOrigin)`):**
   - Ubah direktif `worker-src` dari `"worker-src 'none'"` menjadi:
     ```ts
     `worker-src ${expectedOrigin}`
     ```
   - Tetap tanpa `'unsafe-eval'`, tanpa `blob:`, tanpa `data:`, dengan `script-src 'unsafe-inline' ${expectedOrigin}` dan `connect-src ${expectedOrigin}`.
2. **CSP Response Header untuk Script Worker (`buildPreviewWorkerScriptCsp(expectedOrigin)`):**
   - Tambahkan helper exported baru:
     ```ts
     export function buildPreviewWorkerScriptCsp(expectedOrigin: string): string {
       return [
         "default-src 'none'",
         `script-src ${expectedOrigin}`,
         `connect-src ${expectedOrigin}`,
         "worker-src 'none'",
         "frame-src 'none'",
         "object-src 'none'",
         "base-uri 'none'",
         "form-action 'none'",
       ].join("; ");
     }
     ```
   - Pada `evaluateAssetProtocolRequest()` (`src/main/security/assetProtocolCore.ts:395-416`), apabila `ext === ".js" || ext === ".mjs"`:
     ```ts
     baseHeaders["Content-Security-Policy"] = buildPreviewWorkerScriptCsp(expectedOrigin);
     ```
   - *(Opsional MIME map `.cjs`: tetap bisa dipertahankan/dibatasi `.js`/`.mjs` sesuai `PREVIEW_ASSET_MIME_MAP` saat ini; apabila `.cjs` ingin didukung di worker, tambahkan hanya setelah review `dependencyScanner` & MIME tests).*
3. **Runtime Hardening `SharedWorker` & `ServiceWorker` di Entry HTML (Defense-in-Depth):**
   - Pada `evaluateAssetProtocolRequest()` saat `isEntryDocument` (`L399-403`), setelah `stripAuthorCspMetaTags(rawHtml)`, suntikkan **Worker Surface Lockdown Shim** (konstanta shared `PREVIEW_AND_EXPORT_WORKER_LOCKDOWN_SHIM` tanpa `'eval'`, tanpa privileged API) tepat di awal `<head>`:
     ```js
     (function(){
       var block = function(name){ return function(){ throw new DOMException(name + " is disabled by MF Motion Gen Phase 10B policy.", "SecurityError"); }; };
       try {
         if ("SharedWorker" in globalThis) {
           Object.defineProperty(globalThis, "SharedWorker", { configurable: false, enumerable: true, get: block("SharedWorker") });
         }
       } catch (_) {}
       try {
         if (typeof Navigator !== "undefined" && Navigator.prototype && "serviceWorker" in Navigator.prototype) {
           Object.defineProperty(Navigator.prototype, "serviceWorker", { configurable: false, enumerable: true, get: block("ServiceWorker") });
         } else if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
           Object.defineProperty(navigator, "serviceWorker", { configurable: false, enumerable: true, get: block("ServiceWorker") });
         }
       } catch (_) {}
     })();
     ```
   - **Mengapa shim ini penting:** `SharedWorker` tidak dapat dibedakan oleh `webRequest` (`resourceType: "script"`) dan tetap lolos `worker-src <origin>`. Dengan shim non-configurable ini dieksekusi lebih dulu sebelum script author berjalan, bahkan pola bypass obfuscated seperti `const k = "Shared" + "Worker"; new window[k]("./assets/local-worker.js")` gagal sinkron dengan `SecurityError`!

### 5.3 Export Runtime (`src/worker/adapters/hyperFramesProducerAdapter.ts` & `src/worker/renderWorker.ts`)

1. **Pembaruan `EXPORT_RUNTIME_CSP_META` (`hyperFramesProducerAdapter.ts:86`):**
   - Ubah `worker-src 'none';` menjadi `worker-src 'self';` (sambil tetap mempertahankan `default-src 'none';`, `script-src 'self' 'unsafe-inline';`, `connect-src 'self';`, `frame-src 'none';`, `object-src 'none';`).
   - Definisikan pula konstanta `EXPORT_WORKER_SCRIPT_HTTP_CSP`:
     ```ts
     export const EXPORT_WORKER_SCRIPT_HTTP_CSP =
       "default-src 'none'; script-src 'self'; connect-src 'self'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";
     ```
2. **Suntikkan Shim Lockdown `SharedWorker` & `ServiceWorker` di `enforceExportRuntimeCspInHtml()` (`L92-101`):**
   - Setelah menyisipkan `EXPORT_RUNTIME_CSP_META`, sisipkan inline `<script>` `PREVIEW_AND_EXPORT_WORKER_LOCKDOWN_SHIM` yang identik dengan Preview agar `window["Shared" + "Worker"]` dan `navigator["serviceWorker"]` sama-sama terkunci di Export `chrome-headless-shell`.
3. **Bungkus Eksekusi `executeRenderJob` dengan `withExportHttpCspContext()` (`hyperFramesProducerAdapter.ts:441`):**
   - Memastikan seluruh file `.js`/`.mjs`/`.cjs` yang dilayani `@hyperframes/producer`'s `createFileServer` selama `probeMedia` maupun `executeRenderJob` menerima HTTP header `Content-Security-Policy: ${EXPORT_WORKER_SCRIPT_HTTP_CSP}` + `Cache-Control: no-store`.

### 5.4 Static Analyzer & Host Preflight (`dependencyScanner.ts` & `hostPreflightValidator.ts`)

1. **Pisahkan `Worker` vs `SharedWorker` (`dependencyScanner.ts:1278-1312`):**
   - **`SharedWorker` (`ctor === "SharedWorker"`):** langsung dorong blocker **`UNSUPPORTED_SHARED_WORKER`** (`severity: "error"`), bukan masuk `enqueueJsModule`.
   - **Deteksi referensi & alias bypass `SharedWorker` & `ServiceWorker` di AST Acorn:**
     - `Identifier` bernama `SharedWorker` yang tidak terikat deklarasi lokal (`!localBindings.has("SharedWorker")` — atau cukup cek setiap `MemberExpression` `*.SharedWorker` / `*.["SharedWorker"]` + non-callee `Identifier` `SharedWorker`) -> blocker `UNSUPPORTED_SHARED_WORKER`.
     - `MemberExpression` accessing `.serviceWorker` atau computed `["serviceWorker"]` pada `navigator` / `Navigator.prototype` -> blocker `UNSUPPORTED_SERVICE_WORKER`.
   - **Validasi Strict `new Worker(arg)` (`ctor === "Worker"`):**
     - **Cegah nested worker:** Apabila file yang sedang dipindai berstatus `isWorkerEntry === true` (`Pass 5`, `enqueueJsModule` dari `sourceKind === "worker"`), maka setiap kemunculan `new Worker(...)` di dalamnya (walaupun argumennya file lokal statis!) langsung menghasilkan blocker `UNRESOLVED_DYNAMIC_WORKER` / `NESTED_WORKER_DISALLOWED` — selaras dengan `worker-src 'none'` runtime pada `.js`/`.mjs`!
     - **Pada entry HTML / non-worker module:**
       - Jika `workerUrl === null` (ekspresi dinamis `new Worker(u)` / `URL.createObjectURL(...)`): dorong blocker **`UNRESOLVED_DYNAMIC_WORKER`** (naik dari sekadar warning!).
       - Jika `/^(?:blob:|data:)/i.test(workerUrl)`: dorong blocker **`UNSUPPORTED_BLOB_WORKER`** (tidak boleh dilewati oleh `SKIP_SCHEME_RE` saat `sourceKind === "worker"`!).
       - Jika `EXTERNAL_URL_RE.test(workerUrl)` (`http://`, `https://`, `ws://`, `//`): dorong blocker **`EXTERNAL_NETWORK_DISALLOWED`**.
       - Jika bukan literal `.js`/`.mjs`/`.cjs` (periksa ekstensi setelah `cleanRefPath(workerUrl)`): tolak agar tidak terjadi mismatch MIME.
       - Jika path relatif lokal sah: jalankan `resolveContainedLocalFile()`, tambahkan ke `localModuleDependencies`, dan masukkan ke `pendingJsQueue` dengan tanda `isWorkerEntry: true` (serta `isModuleHint: detectWorkerModuleOption(node.arguments[1])` untuk memeriksa opsi `{ type: "module" }` secara akurat saat scanning `import` vs `importScripts`!).
2. **`importScripts(...)` inside Worker (`dependencyScanner.ts:1180-1217`):**
   - Untuk argumen statis lokal relatif: tetap dipindai rekursif & dimasukkan ke `localModuleDependencies` (agar `collectReferencedRelativePaths` menyalinnya ke stage Export).
   - Untuk argumen `blob:`/`data:`: blocker `UNSUPPORTED_BLOB_WORKER`; untuk external URL: `EXTERNAL_NETWORK_DISALLOWED`; untuk argumen dinamis: disarankan menjadi blocker `UNRESOLVED_DYNAMIC_WORKER` apabila berada di dalam worker script (karena `importScripts(url)` dinamis rawan).
3. **`hostPreflightValidator.ts:282-312`:**
   - Pastikan `collectReferencedRelativePaths` (`L425-427`) mencakup semua `localModuleDependencies` (sudah tersedia!) termasuk helper ES modules dari `{ type: "module" }` worker dan script target `importScripts("./...")`.
   - Pastikan `dependencyScan.blockers` otomatis menggagalkan `validateCompositionPreflight()` sehingga Preview tidak memuat dan `RenderCoordinator.render()` melempar `RenderPreflightError` (`workerNeverSpawned: true`).

---

## 6. Risiko, Edge Cases, & Mitigasi

| # | Risiko / Edge Case | Dampak & Analisis Teknis | Strategi Mitigasi |
|---|---|---|---|
| 1 | **ESM Named Import Binding pada `@hono/node-server`** | `@hono/node-server/dist/index.mjs:2` mengimpor `{ createServer } from "node:http"`. Jika modul di-load sebelum `http.createServer` dimodifikasi tanpa `syncBuiltinESMExports()`, wrapper `createServer` tidak terpanggil. | Gunakan wrapper pada `http.Server.prototype.emit` (untuk event `"request"` ketika `AsyncLocalStorage` context Export aktif) + `res.writeHead` hook, yang independen terhadap urutan import ESM sekaligus tetap terikat ketat ke konteks job RenderWorker aktif. |
| 2 | **Nested Worker (`new Worker("./helper-worker.js")` dari dalam Worker)** | Karena header CSP script `.js`/`.mjs` menetapkan **`worker-src 'none'`** (Opsi 1A+2A), chromium **akan menolak** nested worker bahkan jika menunjuk file lokal, dan `blob:` nested worker juga tertolak. | Kontrak authoring & diagnostic preflight (Pass 5 `isWorkerEntry`) wajib secara eksplisit memblokir nested `new Worker(...)` di dalam file worker dengan pesan jelas ("Nested worker tidak didukung di Phase 10B"). |
| 3 | **Siklus Hidup Worker & Orphan Cleanup saat Seek / Teardown / Error** | Di Preview, pergantian komposisi / reload harus menghentikan semua worker sesi lama (`WebContentsView` ditutup via `disposeActiveSession()`). Worker dengan `while(true)` atau interval liar dapat membebani CPU tab Preview. | `PreviewContainerManager.disposeActiveSession()` membuang `WebContentsView` & `session.fromPartition`; di Export, `chrome-headless-shell` & `windowsProcessTree.ts` mematikan seluruh process tree Chromium termasuk worker thread. Tambah uji E2E close/reopen session memastikan `0` sisa proses dan `0` bocoran pesan lintas sesi. |
| 4 | **Determinisme Seek & Preview–Export Parity untuk Komposisi Ber-Worker** | Berbeda dari GSAP timeline sinkron, `Worker.postMessage()` bersifat asinkron. Jika komposisi mengandalkan `Worker` untuk menghitung frame pada `seek(t)` namun tidak menunggu balasan worker sebelum `seek()` selesai (atau memakai timer internal `Date.now()`/`setInterval`), Export screenshot (`frameCapture.js`) dapat menangkap frame basi/kosong dan berbeda dari Preview. | Dokumentasikan aturan kontrak komposisi Phase 10B: (a) worker harus murni/deterministik terhadap payload `(frame, timeSeconds)` tanpa `Date.now()`/`Math.random()` non-seeded, (b) `seek()` komposisi harus `await` handshake pesan worker sebelum readiness/capture resolve (seperti pola promise pada `window.renderFrame`), (c) `benchmark` & `visualParity` wajib diuji memakai fixture komposisi berbasis Dedicated Worker (`canvas`/`DOM` update dari worker). |
| 5 | **Multi-Worker Capture (`workers > 1`) & Disk Caching** | Di Export paralel, tiap worker `chrome-headless-shell` membuka tab independen menuju `http://localhost:<port>`; state memori di dalam Dedicated Worker **tidak** dibagikan antar worker capture (`workers > 1`), berbeda dengan `SharedWorker` (yang memang dilarang). | Karena tiap `new Worker` terisolasi per halaman/capture tab dan `SharedWorker` diblokir, tidak ada shared state lintas worker tab — justru menjaga determinisme frame seek selama worker bersifat pure function of `t`. |
| 6 | **Bypass AST lewat Obfuscation (`window["Shared"+"Worker"]`)** | Acorn AST scanner tidak dapat mengevaluasi ekspresi string dinamis seperti `new globalThis["Shared" + "Worker"](...)`. | Pre-author runtime lockdown shim pada Preview & Export mengunci `SharedWorker` dan `navigator.serviceWorker` menjadi getter throw `SecurityError` sebelum script author dieksekusi (`configurable: false`). |
| 7 | **Query String & Cache Header pada Worker Script** | Request `new Worker("./assets/local-worker.js?v=1")` memiliki `req.url` dengan query string; parsing ekstensi langsung tanpa strip `?`/`#` akan gagal mendeteksi `.js`. | Interceptor HTTP Export & `assetProtocolCore.ts` wajib men-strip `?query` dan `#hash` sebelum memeriksa `.js`/`.mjs`/`.cjs` dan selalu mengirim `Cache-Control: no-store`. |

---

## 7. Test & Acceptance Plan (Phase 10B)

Seluruh perubahan kode baru boleh dimulai setelah PO menyetujui desain ini. Kriteria lulus wajib:

### 7.1 Unit Tests (`npm run test:unit`)

1. **`tests/unit/securityProtocol.test.mjs`:**
   - Verifikasi `buildPreviewEntryCsp(origin)` berisi `worker-src mf-asset://<sessionId>` (tanpa `'none'`, tanpa `blob:`, tanpa `data:`).
   - Verifikasi `buildPreviewWorkerScriptCsp(origin)` berisi `default-src 'none'`, `script-src <origin>`, `connect-src <origin>`, dan `worker-src 'none'`.
   - Verifikasi `evaluateAssetProtocolRequest()` melampirkan `Content-Security-Policy` header pada `.js` dan `.mjs` (termasuk dengan query string `?v=1` / spasi ter-encode), menyuntikkan lockdown shim `SharedWorker`/`ServiceWorker` di entry HTML, serta tetap menerima `initiatorOrigin === expectedOrigin`.
2. **`tests/unit/exportHttpCspInterceptor.test.mjs` (baru):**
   - Uji wrapper Node `http.Server` di dalam `AsyncLocalStorage` context Export: response `.js`, `.mjs`, `.cjs` (HTTP `200` / `206` / `HEAD`) memperoleh `Content-Security-Policy: ... worker-src 'none'; connect-src 'self'; script-src 'self';` dan `Cache-Control: no-store`; permintaan di luar `AsyncLocalStorage` context tidak dimodifikasi.
3. **`tests/unit/phase9DependencyScannerAndFetch.test.mjs` & `preflightValidator.test.mjs`:**
   - **Allow:** `new Worker("./assets/w.js")`, `new Worker("./assets/w.mjs", { type: "module" })` lokal -> `ok: true`, tercatat di `localModuleDependencies`, helper ES import / `./data.json` lokal ikut tercatat & ter-stage di `collectReferencedRelativePaths()`.
   - **Reject:** `new SharedWorker("./assets/s.js")`, `globalThis.SharedWorker`, `window["SharedWorker"]`, `navigator.serviceWorker.register("./sw.js")`, `new Worker("blob:...")`, `new Worker(URL.createObjectURL(blob))`, `new Worker("data:...")`, `new Worker("https://...")`, `new Worker(dynamicExpr)`, dan nested `new Worker("./n.js")` di dalam file worker -> semuanya menghasilkan `preflight.ok === false` dan `RenderCoordinator` melempar `RenderPreflightError` (`workerNeverSpawned: true`).

### 7.2 Electron E2E & Security Verification (`E2E-04` Contract Update + Sentinel `0` Hits)

Pembaruan kontrak **`E2E-04`** pada [tests/e2e/workerIsolationVerification.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/tests/e2e/workerIsolationVerification.mjs) dari "total worker block (10A)" menjadi **"Phase 10B Controlled Dedicated Local Worker + Hard Block SharedWorker/ServiceWorker/blob/Egress"** meliputi:

1. **Preview E2E (`electron@45.4.1`, `mf-asset://` + `networkPolicyManager.ts`):**
   - **Positive cases:** Classic `new Worker("./assets/local-worker.js")` dan module `new Worker("./assets/local-worker-module.mjs", { type: "module" })` berjalan, mengimpor modul lokal, melakukan `fetch("./assets/data.json")`, dan membalas pesan untuk update visual Preview sesuai timeline seek (`0.0s`, `0.25s`, `0.5s`).
   - **Negative cases (with live `127.0.0.1` HTTP+WS sentinel):**
     - Di dalam Classic & Module Worker: `fetch`, `XHR`, `WebSocket`, `importScripts`, eksternal nested worker, nested local worker, dan nested `blob:` worker seluruhnya diblokir **oleh CSP `WorkerGlobalScope`** (`0` hits di sentinel, dan `0` network evasion ke `webRequest`).
     - Di halaman entry: `new Worker(blobUrl)` diblokir CSP `worker-src`; `new SharedWorker(...)` & obfuscated `window["Shared" + "Worker"]` ditolak (`0` execution canary); `navigator.serviceWorker.register(...)` & `navigator["serviceWorker"]` ditolak (`0` registrasi); `new Worker("https://...")` ditolak.
   - **Teardown & Cross-Session:** Reload / ganti komposisi mematikan worker lama (`0` cross-session messages / leaks).
2. **Export E2E (`RenderCoordinator -> RenderWorkerHost -> HyperFramesProducerAdapter -> chrome-headless-shell@158.0.8127.36`):**
   - **Positive control sentinel:** listener HTTP+WS lokal di `127.0.0.1` diverifikasi menerima koneksi di luar Export untuk membuktikan keabsahan instrumen sentinel.
   - **Positive Export cases:** Komposisi dengan Dedicated Classic Worker & Module Worker berhasil melewati preflight, worker files ikut ter-stage, hasil frame capture MP4 tervalidasi `status: "complete"`, dan **Preview vs Export visual parity** (DOM/Canvas yang digerakkan Dedicated Worker pada frame awal, tengah, akhir, serta backward seek + repeat render `BIT_IDENTICAL_FRAMES`) lulus!
   - **Negative Export cases (bypassing AST via staging fixture uji khusus atau runtime eval inside worker):**
     - Dedicated Worker yang mencoba `fetch`, `XHR`, `WebSocket`, `importScripts` ke `127.0.0.1:<sentinel>`, external nested worker, nested local worker, dan nested `blob:` worker **semuanya diblokir langsung oleh HTTP CSP header `.js`/`.mjs` (`0` TCP, `0` HTTP, `0` WS hits pada sentinel)**.
     - Entry page obfuscated `window["Shared" + "Worker"]`, `navigator["serviceWorker"]`, dan `new Worker(blobUrl)` diblokir (`0` canary, `registrationCount: 0`).
3. **Full Offline Regression Check:**
   - Pastikan `npm run build`, `npm run typecheck`, `npm run test:unit`, `sprint2`, `sprint4`, `sprint6d`, `sprint8`, `sprint9`, dan seluruh suite terkait tetap `PASS` tanpa regresi.

---

## 8. Poin Trade-Off untuk Konfirmasi PO Sebelum Otorisasi Implementasi

1. **Inline `<head>` Lockdown Shim vs Strict Script CSP Tanpa `'unsafe-inline'`:**
   - Saat ini Entry HTML di Preview (`'unsafe-inline' mf-asset://<sid>`) dan Export (`'self' 'unsafe-inline'` — dibutuhkan oleh script injeksi `@hyperframes/producer`) sama-sama mengizinkan inline `<script>`. Menyuntikkan `PREVIEW_AND_EXPORT_WORKER_LOCKDOWN_SHIM` sebagai tag pertama `<head>` tidak memperlemah CSP saat ini dan efektif menutup bypass obfuscated `window["Shared" + "Worker"]`. Jika suatu saat Preview/Export beralih ke nonce-based strict `script-src`, shim tersebut tinggal diberi nonce/hash yang sama atau dipindah ke asset ter-hash.
2. **Apakah `.cjs` Worker URL Perlu Diizinkan atau Dibatasi Hanya `.js` & `.mjs`?**
   - Browser Web Worker tidak mengeksekusi modul CommonJS `require()`; `.js` dan `.mjs` adalah dua ekstensi standar browser untuk classic & module worker. Rekomendasi desain: izinkan `.js` dan `.mjs` pada Preflight + Preview `mf-asset://`, dan tetap pasang HTTP CSP `worker-src 'none'` pada `.js`/`.mjs`/`.cjs` di Export HTTP interceptor sebagai safeguard seragam.
3. **Pembaruan Status Kontrak `E2E-04`:**
   - Pada Sprint 10A, `E2E-04` menguji `worker-src 'none'` total (seluruh worker diblokir). Setelah Phase 10B diotorisasi PO, kontrak `E2E-04` diperbarui ke skenario Phase 10B (*Dedicated Local File Worker PASS* + *SharedWorker/ServiceWorker/blob/Egress BLOCKED*), sementara dokumen Sprint 10A tetap dipertahankan historisnya tanpa diubah surut.

---

## 9. Keputusan PO (`§8`), Status Implementasi, & Bukti Verifikasi Aktual (`2026-12-05`)

1. **Keputusan PO terhadap 3 Poin `§8` (`2026-12-05`):**
   - **Poin 1 (`PASS`):** Inline `<head>` lockdown shim (`PREVIEW_AND_EXPORT_WORKER_LOCKDOWN_SHIM`) diaktifkan pada Preview & Export entry HTML.
   - **Poin 2 (`PASS`):** Dedicated Local Worker dibatasi hanya `.js` & `.mjs` di Preflight dan Preview `mf-asset://`; Export HTTP CSP interceptor menjaga `.js`, `.mjs`, `.cjs`.
   - **Poin 3 (`PASS`):** Kontrak `E2E-04` ([tests/e2e/workerIsolationVerification.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/tests/e2e/workerIsolationVerification.mjs)) diperbarui ke Phase 10B.
2. **Modul Produksi & Test yang Diimplementasikan:**
   - [src/shared/workerSecurityContracts.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/shared/workerSecurityContracts.ts), [src/shared/renderContracts.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/shared/renderContracts.ts)
   - [src/worker/security/exportHttpCspInterceptor.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/worker/security/exportHttpCspInterceptor.ts), [src/worker/renderWorker.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/worker/renderWorker.ts), [src/worker/adapters/hyperFramesProducerAdapter.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/worker/adapters/hyperFramesProducerAdapter.ts)
   - [src/main/security/assetProtocolCore.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/main/security/assetProtocolCore.ts), [src/main/security/networkPolicyManager.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/main/security/networkPolicyManager.ts)
   - [src/main/validation/dependencyScanner.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/main/validation/dependencyScanner.ts), [src/main/project/projectWorkspaceManager.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/main/project/projectWorkspaceManager.ts)
   - Unit & E2E: [tests/unit/exportHttpCspInterceptor.test.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/tests/unit/exportHttpCspInterceptor.test.mjs), [tests/unit/securityProtocol.test.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/tests/unit/securityProtocol.test.mjs), [tests/unit/phase9DependencyScannerAndFetch.test.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/tests/unit/phase9DependencyScannerAndFetch.test.mjs), [tests/unit/preflightValidator.test.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/tests/unit/preflightValidator.test.mjs), [tests/e2e/workerIsolationVerification.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/tests/e2e/workerIsolationVerification.mjs), [package.json](file:///f:/PROJECT/MF%20Motion%20Gen/package.json)
3. **Verifikasi Aktual (`2026-12-05`, pasca-edit final):**
   - `npm run typecheck` & `npm run build` (`task-10952`): **`PASS`** (exit `0`).
   - `npm run test:unit` (`task-11022`, unsandboxed untuk uji junction Windows): **`104/104 PASS, 0 FAIL, 0 SKIPPED`** (`16/16` suites).
   - `E2E-04` Phase 10B (`task-11115`): **`PASS`** — Preview & Export Parity (`SSIM >= 0.9987`), repeat Export `BIT_IDENTICAL`, `0` TCP/HTTP/WS sentinel hits (pasca positive control `2` TCP / `1` HTTP / `1` WS), `20/20` telemetry bits `true`, `RenderCoordinator` menolak disallowed workers via `RenderPreflightError`.
   - Offline Regression E2E Sprint 1–9 (**`17/17 PASS, 0 FAIL`**): `sprint2` (`task-11122`), `sprint4` (`task-11126`), `sprint7` (`task-11195`), `sprint8` (`task-11132`), `sprint9` (`task-11133`), serta `dropdown`, `dyncap`, `batch23`, `batch100`, `largefolder`, `outputdir`, `stabilization`, `sprint1`, `sprint3`, `sprint5`, `sprint6c`, dan `sprint6d` (`task-11257`: `mp4Gate PASS`, `proresGate PASS`, `alphaPassed: true`, `BIT_IDENTICAL_FRAMES`, `benchmark1080p30: 7397 ms`, `residualProcesses: 0`; `benchmark4KStatus: SKIPPED_BY_DEFAULT`).
