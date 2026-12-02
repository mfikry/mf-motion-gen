# MF Motion Gen 2.0 — Sprint 10A Technical Design & Security Architecture
## Network Security & Passive Online Preview (Revision Round 3)

**Status:** Proposal for PO Review — Round 3 (**DOCUMENT REVISION ONLY — NO SOURCE CODE CHANGES**)  
**Target File:** `docs/sprint10/SPRINT10_PHASE10A_TECHNICAL_DESIGN.md`  
**Phase Scope:** Sprint 10, Phase **10A** (`Network Security + Passive Online Preview`)  
**Roadmap:** `10A -> 10B -> 10C -> 10D` *(Online Export tetap BLOCKED hingga 10D selesai dan disetujui)*  
**Target Runtime:** Windows Desktop (`electron@45.4.1`, `Node.js >= 22.0.0`, Chromium `WebContentsView`, React/TypeScript Studio UI)

> [!CAUTION]
> **Prinsip Kejujuran Teknis & Enforceability:** Dokumen ini memisahkan secara ketat **Fakta Teramati (dari audit kode & `electron.d.ts`)**, **Kandidat Arsitektur Terpilih (Pending PoC)**, dan **OPEN BLOCKER / UNVERIFIED** yang wajib dibuktikan melalui PoC nyata pada `electron@45.4.1` sebelum implementasi dimulai. Seluruh pengujian berada pada status **`NOT RUN — DESIGN STAGE`**.

---

## 1. Executive Summary

Fase **Sprint 10A** merancang arsitektur keamanan jaringan dan **Passive Online Preview** agar komposisi HTML (seperti output AI Studio yang memakai Google Fonts atau aset gambar/CSS/media eksternal pasif) dapat dipratinjau di dalam `WebContentsView` dengan kontrol **default-deny**, **session isolation**, dan **hard Preview/Export boundary**.

Revisi Round 3 menyelesaikan tujuh catatan *blocking* yang ditemukan pada review sebelumnya:

1. **Consent Ledger Cryptographic Integrity (Fix #1):** Menghapus pendekatan unkeyed SHA-256 yang rentan dihitung ulang. `Local Workstation Consent Ledger` kini memakai **HMAC-SHA256** per-record (`recordHmacSha256`) dan level-file (`ledgerHmacSha256`) dengan 256-bit secret key yang disimpan **terpisah** dalam file terenkripsi **Windows DPAPI** (`safeStorage.encryptStringAsync` / `decryptStringAsync`) di `consent-hmac-key.dpapi`, lengkap dengan siklus *provisioning*, rotasi, recovery korup, Windows profile ACL, dan **threat boundary jujur** (tidak mengklaim perlindungan mutlak terhadap *same-user malware* atau *local administrator*). Jika DPAPI tidak tersedia, verifikasi bersifat **fail-closed** (`requires_reconfirmation`).
2. **Resource Classification Trust Boundary (Fix #2):** Menetapkan **`details.resourceType` pada Main Process `webRequest.onBeforeRequest`** sebagai **satu-satunya sumber otoritatif**. `Sec-Fetch-Dest` hanya dipakai sebagai pemeriksaan silang pendukung (*crosscheck*) dan ekstensi URL **tidak pernah** menjadi sumber otoritatif. Setiap request diikat melalui *single-use per-session Authorization Ticket Registry*, dan **seluruh ambiguitas langsung menghasilkan `DENY`**.
3. **HTTP Range Representation Identity & Elimination of Re-Fetch Bypass (Fix #3):** Bucket file `25 MB` dikunci eksklusif oleh **`(sessionId, canonicalFinalUrl)`** sehingga pergantian `ETag`/`Last-Modified` tidak pernah membuat bucket baru untuk menembus `25 MB`. Aturan kanonik dirumuskan jelas untuk Strong `ETag`, Weak `ETag`, `Last-Modified`, tanpa validator, `Content-Range: */*`, redirect, query string berubah, dan conflict (`ERR_EGRESS_REPRESENTATION_CONFLICT`), serta **menghapus aturan opsional re-fetch `2x`** yang belum disetujui PO.
4. **Atomic Quota Reservation Concurrency (Fix #4):** Mengganti heuristik reservasi `2 MB` yang berisiko over-commit dengan algoritma reservasi sinkron-atomik, top-up pre-chunk, dan pelepasan `finally` di `SessionQuotaLedger` yang membuktikan invarian **`committedBytes + reservedBytes <= MAX_SESSION_EGRESS_BYTES (150 MB)`** di setiap titik waktu, termasuk untuk respons penuh tanpa `Content-Length` maupun `Range` paralel.
5. **Exact Byte Accounting Terminology (Fix #5):** Menstandardisasi istilah menjadi **`compressedEntityBodyBytes`**, **`decompressedDecodedBytes`**, dan **`sessionChargedBytes`**, serta menjelaskan eksplisit bahwa TLS overhead, HTTP headers, dan HTTP chunk framing tidak dihitung dalam kuota entity-body.
6. **IP Validator Dependency Decision (Fix #6):** Membandingkan **`ipaddr.js`** vs **Internal IANA Registry-Based Validator** secara transparan tanpa mengasumsikan `ipaddr.js` sudah disetujui, serta menetapkan penambahan dependency sebagai **`PO DECISION REQUIRED`**.
7. **26-to-29 Security Test Traceability & Preferred Transport Framing (Fix #7):** Menambahkan matriks traceability eksplisit antara **26 skenario keamanan wajib** dan **29 Test ID (`UT-01`..`UT-17`, `IT-01`..`IT-06`, `POC-01`..`POC-03`, `E2E-01`..`E2E-03`)** serta menegaskan `protocol.handle("https")` sebagai **Preferred Candidate (Pending Electron 45.4.1 PoC)**, bukan arsitektur yang sudah terbukti di runtime.

---

## 2. Scope and Non-Goals

### 2.1 In-Scope (Sprint 10A — `Network Security + Passive Online Preview`)

- `EgressPolicyEngine` di Main Process untuk evaluasi kebijakan default-deny per project dan per sesi preview.
- Kandidat utama Main-Owned HTTPS Egress Gateway (`protocol.handle("https")` + `webRequest.onBeforeRequest` + Fail-Closed Blackhole Sink) beserta `PinnedDnsResolver`.
- Validasi alamat IP global publik (IANA IPv4 & IPv6 Special-Purpose Registries), anti-DNS rebinding, kontrol redirect `<= 3` hop, dan `15s` request timeout.
- Penegakan kuota per file (`25 MB`) termasuk agregasi HTTP Range `206` per URL bucket, batas entity-body terkompresi vs dekompresi, dan invarian sesi (`150 MB`).
- Pemblokiran total SVG eksternal di 10A, pembatasan `fetch_data` ke `HTTPS GET` JSON opt-in eksplisit, serta 3-layer MIME & magic-bytes classification.
- Penguncian `PreviewContainerManager` (permission lockdown, WebRTC UDP disable, cross-project teardown).
- Manifest `.mfproj` schema v2 (`v1 -> v2` migration) dan DPAPI + HMAC `Local Workstation Consent Ledger`.
- Penguncian tegas batas Preview vs Export sehingga Online Export tetap diblokir.

### 2.2 Explicit Non-Goals (Dilarang di Sprint 10A)

- **Bukan Dedicated Local Web Worker** -> **Phase 10B**.
- **Bukan Local Single-threaded WASM** (budget limit `25 MB` WASM sudah disiapkan sebagai konstanta PO) -> **Phase 10C**.
- **Bukan Online Asset Snapshot persisten maupun Online Video Export / Preview-Export Parity** -> **Phase 10D**.
- **Tidak mengizinkan** remote `<script>`, remote ES module `import("https://...")`, `SharedWorker`, `ServiceWorker`, WASM Threads/`SharedArrayBuffer`, `WebSocket` (`ws:`/`wss:`), `WebRTC` media/data channel, `EventSource`, `navigator.sendBeacon`, `POST`/`PUT`/`PATCH`/`DELETE`, `HEAD` pada `fetch_data`, maupun aset `GLB`/binary/Lottie non-JSON.
- **Tidak menyetujui** MITM local proxy fallback (Alternatif 2B) secara otomatis tanpa persetujuan PO baru.
- **Tidak mengubah** perilaku offline Sprint 1–9 (`mf-asset://`, Bundled Catalog, On-Demand JS Resolver `./.mf-deps`, Local User Package, Dynamic Queue Capacity, Render Pipeline).

---

## 3. PO Decisions (Mandatory Fixed Constraints)

Seluruh keputusan PO berikut **dipertahankan penuh tanpa modifikasi**:

| # | Keputusan PO | Penegakan dalam Desain 10A |
|---|---|---|
| 1 | Remote arbitrary JavaScript tetap dilarang. | `script-src` tetap offline-only (`mf-asset://` sesi aktif). Request `script`, MIME JS, dan magic signature JS ditolak mutlak. |
| 2 | JS libraries hanya lewat Sprint 9 Bundled Catalog, On-Demand Resolver, atau Local User Package. | Egress 10A **tidak pernah** memuat `.js`/`.mjs` eksternal; tetap memakai lokalisasi Sprint 9. |
| 3 | Domain allowlist disimpan per project dalam `.mfproj` (exact host allowlist). | Manifest `.mfproj` v2 menyimpan `egressPolicy.allowlist` per project dengan pencocokan **exact host only** (tanpa wildcard). |
| 4 | External SVG diblokir. | Seluruh SVG eksternal (`.svg`/`.svgz`, `image/svg+xml`, atau magic prefix `<svg`/`<?xml`) diblokir di 10A (`ERR_EGRESS_EXTERNAL_SVG_BLOCKED`). |
| 5 | `fetch_data` hanya HTTPS GET JSON dengan explicit opt-in. | Hanya `HTTPS` + method `GET` + respons JSON tervalidasi + opt-in eksplisit per host. Menolak `POST`/`PUT`/`PATCH`/`DELETE`/`HEAD`, body request, `EventSource`, `sendBeacon`, `WebSocket`, `WebRTC`, GLB, dan binary payload. |
| 6 | Project eksternal wajib reconfirm consent, dan pemindahan path `.mfproj` lokal memicu satu kali reconfirmation. | Local Consent Ledger mengikat `(projectBindingId, canonicalMfprojPathSha256, policyDigestSha256)` via DPAPI-protected HMAC. |
| 7 | Online Export harus menggunakan validated asset snapshot. | Ditegakkan pada **Phase 10D**. Pada 10A Online Export tetap **BLOCKED**. |
| 8 | `SharedWorker`, `Service Worker`, WASM Threads, dan `SharedArrayBuffer` tidak didukung. | Diblokir di static analyzer (`dependencyScanner`), CSP `worker-src`, serta tanpa header COOP/COEP. |
| 9 | Resource limits:<br>- `25 MB` per online file (`26_214_400` bytes)<br>- `25 MB` per WASM file (`26_214_400` bytes)<br>- `150 MB` per session (`157_286_400` bytes)<br>- `15s` request timeout (`15_000 ms`)<br>- Maksimum `3` redirect hops | Semua batas di-enforce di Main Process (`MAX_ONLINE_FILE_BYTES`, `MAX_WASM_FILE_BYTES` dicadangkan untuk 10C, `MAX_SESSION_EGRESS_BYTES`, `EGRESS_REQUEST_TIMEOUT_MS`, `MAX_EGRESS_REDIRECT_HOPS`). |
| 10 | Roadmap resmi: **10A -> 10B -> 10C -> 10D**:<br>- **10A:** Network Security + Passive Online Preview<br>- **10B:** Dedicated Local Web Worker<br>- **10C:** Local Single-threaded WASM<br>- **10D:** Online Asset Snapshot + Preview/Export Parity Gate | Pemisahan fase dipertahankan persis di seluruh dokumen dan kontrak. |
| 11 | Online Export tidak boleh dirilis sebelum 10D. | `RenderCoordinator` menolak preflight online (`ONLINE_EXPORT_DEFERRED_TO_10D`). |

---

## 4. Existing Architecture Findings

Berdasarkan audit kode aktual repositori & `node_modules/electron/electron.d.ts` (`electron@45.4.1`):

1. **Preview Session & Protocol (`src/main/preview/previewContainerManager.ts`, `src/main/security/assetProtocolHandler.ts`, `src/main/security/assetProtocolCore.ts`):**
   - Menggunakan partisi non-persisten `session.fromPartition(\`preview-\${sessionId}\`, { cache: false })` dan `WebContentsView` (`nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, `webSecurity: true`, `allowRunningInsecureContent: false`, `experimentalFeatures: false`, `navigateOnDragDrop: false`).
   - **Celah Teramati:** Belum mendaftarkan `setPermissionRequestHandler`, `setPermissionCheckHandler`, `setDevicePermissionHandler`, ataupun `setWebRTCIPHandlingPolicy`.
2. **Network Policy (`src/main/security/networkPolicyManager.ts`, `src/shared/previewContracts.ts`):**
   - Memfilter `["<all_urls>", "ws://*/*", "wss://*/*", "file://*/*", "ftp://*/*"]` pada `onBeforeRequest`, `onHeadersReceived`, dan `onBeforeRedirect`. Seluruh `http:`/`https:` diblokir sebelum koneksi keluar dan memicu `SecurityViolationEvent`.
3. **Preflight & Dependencies (`src/main/validation/hostPreflightValidator.ts`, `src/main/dependencies/*`):**
   - `validateCompositionPreflight()` menolak semua `http://`/`https://` untuk preview dan export secara seragam.
4. **Manifest `.mfproj` (`src/shared/projectContracts.ts`, `src/main/project/projectArchiveService.ts`):**
   - `MFPROJ_SCHEMA_VERSION = 1`. `migrateProjectManifest()` menolak `ver > 1` dengan `PROJECT_UNSUPPORTED_VERSION` dan memverifikasi SHA-256 setiap file konten.
5. **Render & Export Guard (`src/main/render/renderCoordinator.ts`, `src/worker/adapters/hyperFramesProducerAdapter.ts`):**
   - Render berjalan di proses worker terpisah dengan `EXPORT_RUNTIME_CSP_META` offline-only.
6. **Temuan `electron.d.ts` (`electron@45.4.1`) & `node_modules`:**
   - `package.json` hanya memiliki `@hyperframes/engine`, `@hyperframes/producer`, `acorn`, `acorn-walk` (`electron: 45.4.1`, `typescript: ^5.7.2`, Node `>=22.0.0`).
   - `ipaddr.js` **tidak ada** di `node_modules/` maupun `package.json`.
   - `safeStorage` (`electron.d.ts:12790-12870`) menyediakan **`isAsyncEncryptionAvailable()`**, **`encryptStringAsync(plainText)`**, dan **`decryptStringAsync(encrypted)`** yang mengembalikan `{ shouldReEncrypt: boolean; result: string }` (sedangkan `encryptString`/`decryptString`/`isEncryptionAvailable` bertanda `@deprecated`). Pada Windows setelah `app` emitted `ready`, `safeStorage` menggunakan enkripsi OS (DPAPI user-scoped).
   - `protocol.handle(scheme, handler: (request: GlobalRequest) => GlobalResponse | Promise<GlobalResponse>)`, `session.setProxy`, `session.clearAuthCache`, `session.closeAllConnections`, `app.on('login')`, dan `webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')` tersedia di definisi tipe SDK.

---

## 5. Threat Model

Ringkasan vektor ancaman Sprint 10A yang harus ditangani Main Process:

| # | Threat Vector | Skenario Eksploitasi | Severity | Kontrol Pertahanan Utama |
|---|---|---|---|---|
| T1 | **SSRF Loopback / Localhost** | URL/redirect/DNS mengarah ke `localhost`, `127.0.0.1`, `::1`, `0.0.0.0`, hex/octal IP. | **Critical** | Tolak IP literal & `.localhost`; validasi semua A/AAAA via IANA global-unicast filter + pinning. |
| T2 | **SSRF RFC1918 / ULA / CGNAT** | DNS resolves ke `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`, `fe80::/10`. | **Critical** | Tolak seluruh range non-global IANA IPv4/IPv6; tolak seluruh host jika ada 1 record privat. |
| T3 | **SSRF Cloud Metadata** | Redirect atau DNS resolves ke `169.254.169.254` atau `fd00:ec2::254`. | **Critical** | Link-local `169.254.0.0/16` & ULA `fc00::/7` diblokir sebelum dial + hanya port `443`. |
| T4 | **DNS Rebinding (TOCTOU)** | DNS mengembalikan IP publik TTL 0 lalu `127.0.0.1` pada lookup kedua. | **Critical** | Single `dns.lookup(all:true)` per hop -> override `lookup()` di `https.request` ke pinned IP -> verifikasi `socket.remoteAddress`. |
| T5 | **Open Redirect / Malicious 3xx** | Domain allowlist `302` ke `unlisted.example`, IP privat, `http://`, atau loop >=4 hop. | **High** | `redirect: "manual"`, maks `3` hop, tiap hop dievaluasi penuh (`https://` + exact host allowlist + DNS public + shared `15s` timer). |
| T6 | **Protocol Downgrade (HTTPS -> HTTP)** | URL HTML `http://` atau redirect `301 -> http://...`. | **High** | Tolak `http:` di `EgressPolicyEngine`, `webRequest`, redirect check, dan Blackhole Sink `http=`. |
| T7 | **MIME & Magic-Bytes Confusion** | JS/HTML/EXE/WASM disamarkan sebagai `.png`/`.woff2`/`.css` atau `Content-Type` salah. | **Critical** | 3-Layer Classifier (authoritative `webRequest` ticket, strict MIME, magic bytes `<= 8 KB`) + `X-Content-Type-Options: nosniff`. |
| T8 | **Remote JS / Active Content via CSS/SVG/Fetch** | `<script src="https://allowed">`, `<link rel="modulepreload">`, CSS `@import`, SVG `<script>`/`onload`/`<foreignObject>`. | **Critical** | `script-src` offline-only; `webRequest` tolak `script`; **semua SVG eksternal diblokir di 10A**. |
| T9 | **HTTP Range & Changed-Validator Quota Bypass** | Mengunduh > 25 MB via multiple `206` Range, query trick, atau rotasi `ETag` per chunk. | **High** | Bucket 25 MB dikunci hanya pada `(sessionId, canonicalFinalUrl)` (bukan ETag!); perubahan validator ditolak / tanpa dedup. |
| T10 | **Concurrent Reservation & Compression Bomb** | Burst paralel melewati 150 MB atau `gzip`/`br` 500 KB mengembang menjadi 30 MB. | **High** | Atomic `SessionQuotaLedger` (`committed + reserved <= 150 MB`) + streaming decompression & dual-byte cap (`25 MB`). |
| T11 | **Unauthorized Exfil Channels (`fetch_data` Abuse)** | `POST`/`PUT`/`DELETE`/`HEAD`, `WebSocket`, `WebRTC`, `EventSource`, `sendBeacon`, GLB/binary payload. | **High** | Blokir transport non-HTTP-pasif; `fetch_data` wajib opt-in `HTTPS GET` JSON tervalidasi. |
| T12 | **LAN Port Scanning & Timing Oracle** | Loop `fetch("https://192.168.1.x")` atau ICE candidate harvesting. | **High** | IP literal & port non-443 ditolak sinkron sebelum DNS/socket; WebRTC non-proxied UDP dimatikan. |
| T13 | **Permission Escalation** | Kamera/mikrofon/geolocation/clipboard/notifikasi/USB/Bluetooth. | **High** | `setPermissionRequestHandler`, `setPermissionCheckHandler`, `setDevicePermissionHandler` selalu `false`. |
| T14 | **Cross-Project / Session Leakage** | Project B membaca cache/storage/allowlist/token milik Project A. | **High** | Partisi `preview-${sessionId}` terpisah, teardown `clearStorageData` + `closeAllConnections` + revoke ticket & quota. |
| T15 | **Untrusted `.mfproj` & Forged Consent Ledger** | `.mfproj` eksternal dengan allowlist jahat atau edit manual file `egress-consent-ledger.json`. | **Critical** | `.mfproj` tidak dipercaya; ledger diverifikasi via **DPAPI-wrapped HMAC-SHA256** terpisah (`consent-hmac-key.dpapi`), corrupt/missing/changed/DPAPI-off -> `requires_reconfirmation`. |
| T16 | **Proxy/Gateway Bypass & Header Spoofing** | Renderer memalsukan `Sec-Fetch-Dest`, memakai `Alt-Svc`, atau mencoba direct connect jika gateway gagal. | **Critical** | `webRequest` `resourceType` satu-satunya sumber otoritatif + Blackhole `setProxy` Sink + strip `Alt-Svc`. |

---

## 6. Final Egress Transport Decision (`Preferred Candidate — Pending PoC`)

### 6.1 Evaluasi Matriks 14 Kriteria

| # | Kriteria Keamanan & Fungsional | **Kandidat Utama: `session.protocol.handle("https", ...)` + `webRequest` + Blackhole `setProxy`** | Alt 2A: Raw HTTP `CONNECT` Proxy | Alt 2B: Local Authenticated MITM Proxy (`setProxy` + Ephemeral CA) |
|---|---|---|---|---|
| 1 | **HTTPS resource interception** | Melalui `protocol.handle("https")` dalam session partition *(PoC wajib verifikasi coverage penuh)* | Hanya tunnel `CONNECT host:443` | Tunnel + dekripsi TLS lokal |
| 2 | **TLS certificate validation** | **Native Node/OS CA (`rejectUnauthorized: true`, SNI)** di Main Process — **tanpa MITM CA** | Native Chromium | **Melemahkan keamanan:** Wajib `setCertificateVerifyProc` + Ephemeral Root CA |
| 3 | **DNS resolution & IP pinning** | Penuh: custom `lookup()` pada `https.request` + verifikasi `socket.remoteAddress` | Penuh | Penuh |
| 4 | **Redirect inspection & validation** | Penuh (`redirect: "manual"`, maks `3` hop, re-eval allowlist + DNS tiap hop) | **GAGAL:** Tersembunyi dalam TLS | Penuh (butuh MITM) |
| 5 | **MIME type inspection** | Penuh sebelum mengalirkan body | **GAGAL:** Stream terenkripsi | Penuh (butuh MITM) |
| 6 | **Magic-byte inspection** | Penuh (`<= 8 KB` awal stream terdekode) | **GAGAL:** Stream terenkripsi | Penuh (butuh MITM) |
| 7 | **Streaming response** | Web `ReadableStream` dari `IncomingMessage` / `zlib` | TCP stream | HTTP/1.1 stream |
| 8 | **Per-file, Range & Decompression quotas** | Penuh (akses `IncomingMessage` + `zlib` + `Content-Range`) | **GAGAL:** Tidak tahu header/decoding | Penuh (butuh MITM) |
| 9 | **HTTP Range (`206 Partial Content`)** | Diteruskan & dikembalikan `206` `Response` *(**`OPEN BLOCKER`: Wajib PoC `POC-03`**)* | Native Chromium | Native Chromium |
| 10 | **Video/audio media playback** | Bergantung kompatibilitas `206` streaming pada `protocol.handle("https")` *(**`OPEN BLOCKER`: Wajib PoC `POC-03`**)* | Native Chromium | Native Chromium |
| 11 | **CORS untuk `@font-face`** | Header CORS disuplai terkontrol dari Main setelah validasi *(**`OPEN BLOCKER`: Wajib PoC `POC-02`**)* | Native Chromium | Native Chromium |
| 12 | **CSS subresource loading** | CSS subresource memicu `webRequest` + `protocol.handle` baru *(**Wajib PoC `PoC-Case 1`**)* | Native Chromium | Native Chromium |
| 13 | **Fail-closed behavior** | Gagal registrasi / gagal kebijakan -> preview online batal total | Port gagal bind -> error proxy | Port gagal bind -> error proxy |
| 14 | **No direct network fallback** | Dikunci `session.setProxy` ke `127.0.0.1:<blackholePort>` tanpa bypass *(**`OPEN BLOCKER`: Wajib PoC `POC-01`**)* | Bergantung `setProxy` | Bergantung `setProxy` |

### 6.2 Status Keputusan Transport

- **Preferred Candidate (Belum Runtime-Proven):** **`previewSession.protocol.handle("https", ...)` sebagai Main-Owned HTTPS Egress Gateway** yang diikat dengan **`webRequest.onBeforeRequest` Authoritative Pre-Gate** serta **Fail-Closed `session.setProxy` Blackhole Sink (`127.0.0.1:<blackholePort>`)**.
- **Alternatif Ditolak / Tidak Disetujui Tanpa PoC & Persetujuan PO Baru:**
  - *Alt 2A (Raw `CONNECT`):* **Ditolak permanen** karena tidak dapat menegakkan inspeksi redirect, MIME, magic bytes, SVG, JSON-only `fetch_data`, Range, maupun decompression cap.
  - *Alt 2B (Authenticated MITM Proxy via `setProxy` + `setCertificateVerifyProc`):* **Tidak dipilih dan TIDAK disetujui** karena risiko override `setCertificateVerifyProc`, eksposur socket TCP localhost, serta kompleksitas `app.on('login')`. Alternatif 2B tidak diimplementasikan paralel; jika PoC `electron@45.4.1` gagal pada Kandidat Utama, tim wajib berhenti dan meminta **keputusan PO baru**.
- **Kejujuran Status PoC:** Eksperimen Electron `45.4.1` **belum dijalankan**. Seluruh status blocker terkait `protocol.handle("https")` tetap terbuka (`OPEN BLOCKER #1`–`#3`).

---

## 7. `EgressPolicyEngine`

`EgressPolicyEngine` berjalan eksklusif di Main Process:

1. **Kanonikalisasi & Host Validation:**
   - Parse via `new URL(rawUrl)`; wajib `protocol === "https:"`, tanpa `username`/`password`, port hanya `""` atau `"443"`.
   - Tolak IP literal (IPv4 bertitik/integer/hex/octal maupun IPv6 `[...]`), hostname berakhiran `.`, mengandung `..`, `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.home.arpa`, dan single-label host.
   - Normalisasi ke Punycode ASCII lowercase; pencocokan host **hanya exact match (`rule.canonicalHost === canonicalHost`)** (tanpa wildcard).
2. **Policy Precedence (First-Deny-Wins):**
   - Mode `offline_strict` atau sesi non-aktif -> `DENY` (`ERR_EGRESS_OFFLINE_STRICT`).
   - `consentStatus !== "granted_active"` -> `DENY` (`ERR_EGRESS_CONSENT_REQUIRED`).
   - URL tidak kanonik/aman -> `DENY` (`ERR_EGRESS_UNSAFE_URL`).
   - Kategori terlarang / tidak dikenal / ambigu (`script`, `mainFrame`, `subFrame`, `object`, `webSocket`, `ping`, `cspReport`, `other`, `svg_external`) -> `DENY` (`ERR_EGRESS_FORBIDDEN_CATEGORY`).
   - Host tidak ada di allowlist atau kategori tidak diizinkan untuk host tersebut -> `DENY` (`ERR_EGRESS_DOMAIN_NOT_ALLOWLISTED` / `ERR_EGRESS_CATEGORY_DENIED`).
   - Untuk `fetch_data`: `method !== "GET"` atau ada request body -> `DENY` (`ERR_EGRESS_METHOD_NOT_ALLOWED`).
   - Redirect hop `>= 3` -> `DENY` (`ERR_EGRESS_MAX_REDIRECTS`).

---

## 8. Main-Owned Network Enforcement

```mermaid
flowchart TD
    RV["Preview WebContentsView (partition: preview-id)"] -->|"https:// request"| WR["webRequest.onBeforeRequest (Authoritative resourceType)"]
    RV -.->|"ws://, wss://, http://, ftp://, file://"| WRBLK["webRequest Cancel Immediately"]
    RV -.->|"Any bypass escaping protocol.handle"| BH["session.setProxy -> 127.0.0.1 Blackhole Sink (Instant Destroy)"]
    WR -->|"script / subFrame / object / ws / ping / other / mismatch"| CANCEL["Cancel + Emit SecurityViolationEvent"]
    WR -->|"Valid passive category -> Issue single-use Ticket"| PH["Preferred Candidate: previewSession.protocol.handle('https')"]
    PH -->|"No valid ticket OR Sec-Fetch-Dest conflict OR ambiguity"| R403["Return 403 Synthetic Response (Fail-Closed)"]
    PH -->|"Consume valid Ticket"| EPE["EgressPolicyEngine.evaluateRequest()"]
    EPE -->|"Deny"| R403
    EPE -->|"Allow + Acquire Atomic Quota Slot"| DNS["PinnedDnsResolver (IANA Public Check + Single Lookup)"]
    DNS -->|"Non-public IP"| REL["Release Reservation + Return 403"]
    DNS -->|"100% Global Public"| TLS["Direct TCP to Pinned IP + Assert socket.remoteAddress + TLS SNI"]
    TLS --> REDIR{"3xx (<= 3 hops)?"}
    REDIR -->|"Yes"| EPE_R["Re-evaluate Target URL (HTTPS + Allowlist) Under Shared 15s Deadline"]
    EPE_R -->|"Pass"| DNS
    EPE_R -->|"Fail"| REL
    REDIR -->|"200 / 206"| PIPE["Entity-Body Cap -> Streaming Decompress -> Decoded Cap -> 3-Layer Classifier"]
    PIPE -->|"Pass"| RESP["Stream Clean Decoded Response (nosniff, no-store, strip Set-Cookie/Alt-Svc)"]
    PIPE -->|"Fail / Quota"| REL
```

**Hygiene Header & TLS:**
- Upstream TLS memakai `minVersion: "TLSv1.2"`, `rejectUnauthorized: true`, `servername: pinned.canonicalHost`, `checkServerIdentity`, dan dedicated session-scoped `https.Agent` (`keepAlive: false` atau pool terikat `(sessionId, host, pinnedIp)` yang di-`destroy()` saat revoke/close; **tidak pernah** `https.globalAgent`).
- Outbound strip: `Cookie`, `Authorization`, `Proxy-Authorization`, `Referer`, `X-Forwarded-For`; jangan pernah membocorkan `mf-asset://preview-<uuid>` pada header eksternal.
- Inbound enforce: paksa `X-Content-Type-Options: nosniff` & `Cache-Control: no-store`; hapus `Set-Cookie`, `Set-Cookie2`, `Alt-Svc`, `Refresh`, dan `Link` preload; hapus `Content-Encoding` dan `Content-Length` lama setelah proxy melakukan streaming dekompresi.

---

## 9. DNS / IP Validation

### 9.1 Kebijakan Global-Public-Only (IANA Registries) & Pilihan Dependency

Seluruh hasil resolusi DNS wajib divalidasi hanya untuk alamat **global routable public unicast** berdasarkan **IANA IPv4 Special-Purpose Address Registry** dan **IANA IPv6 Special-Purpose Address Registry**:
- **IPv4 Diblokir:** `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` (CGNAT), `127.0.0.0/8`, `169.254.0.0/16` (Link-Local & Cloud Metadata `169.254.169.254`), `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4` (`255.255.255.255`).
- **IPv6 Diblokir:** `::/128`, `::1/128`, `::ffff:0:0/96` (IPv4-mapped IPv6 — diekstrak & tetap ditolak total pada level IPv6 agar tidak ada bypass dual-stack), `::/96`, `64:ff9b::/96`, `64:ff9b:1::/48` (NAT64), `100::/64`, `2001::/32` (Teredo), `2001:2::/48`, `2001:10::/28`, `2001:20::/28`, `2001:db8::/32`, `2002::/16` (6to4), `fc00::/7` (ULA termasuk `fd00:ec2::254`), `fe80::/10` (Link-Local termasuk `%zone`), `fec0::/10`, `ff00::/8`.

**Evaluasi Pilihan Implementasi Validator CIDR (`PO DECISION REQUIRED`):**

| Kriteria | Opsi V1: `ipaddr.js` + IANA Overlay Denylist | Opsi V2: Internal IANA Registry-Based Validator |
|---|---|---|
| Status Saat Ini di Repo | **BELUM ada** di `package.json` / `node_modules/` dan **BELUM disetujui PO**. | Tidak menambah dependency eksternal (pure TypeScript di `src/main/security/`). |
| Audit Versi, Lisensi, & Maintenance | Lisensi MIT, zero transitive runtime dependency, matang di ekosistem Node.js. *Status offline notice:* audit versi rilis terbaru, tanggal update terakhir, dan checksum lockfile (`npm audit` / tarball SHA) **belum dijalankan** karena workspace berada dalam fase desain offline dan menjadi prasyarat wajib PR1. | Zero third-party dependency footprint; tidak memerlukan audit eksternal; maintenance internal 100% berada di repositori proyek. |
| Klasifikasi Special Ranges IANA | Menyediakan parser ketat IPv4/IPv6 + `range()` + `isIPv4MappedAddress()`, **namun tidak otomatis mencakup setiap entry terbaru IANA Special-Purpose Registry tanpa pembaruan rilis library**. Wajib dilapisi explicit IANA CIDR deny overlay di atas `ipaddr.js` agar tidak ada blind spot. | Didefinisikan langsung dari tabel CIDR IANA IPv4 & IPv6 Special-Purpose Registry yang dipin di kode internal; namun parser string IPv6 penuh (zero-compression `::`, mixed notation, zone index) berisiko bug edge-case jika ditulis dari awal. |
| **Rekomendasi Teknis (`PO DECISION REQUIRED`)** | **DIREKOMENDASIKAN (Pending PO Approval):** Tambah `ipaddr.js` (pinned exact version + audit versi/maintenance/SHA pra-PR1) digabung dengan explicit IANA special-purpose CIDR deny overlay. | Fallback resmi apabila PO menolak penambahan dependency baru (mewajibkan unit fuzz/exhaustive test parser IPv6 tambahan). |

### 9.2 All-Record Validation, Socket Pinning, & Redirect Flow

1. `dns.promises.lookup(canonicalHost, { all: true, verbatim: true })` membaca seluruh record `A` & `AAAA`. Jika kosong, error, **atau terdapat SATU SAJA IP non-global-public**, seluruh hostname ditolak (`ERR_EGRESS_SSRF_NON_PUBLIC_IP`).
2. `https.request` menerima custom `lookup: (_h, _o, cb) => cb(null, pinned.address, pinned.family)` sehingga OS **tidak pernah** melakukan resolusi DNS kedua.
3. Pada event `'connect'` socket TCP, Main Process memeriksa `socket.remoteAddress`: wajib identik (setelah normalisasi kanonik) dengan `pinned.address` **dan** lulus `isGlobalPublicIp()` — jika tidak, `socket.destroy()` seketika (`ERR_EGRESS_SOCKET_PIN_MISMATCH`).
4. Redirect manual (`redirect: "manual"`) maksimal `3` hop dengan shared `15s` deadline; setiap URL target `Location` dievaluasi ulang oleh `EgressPolicyEngine` (wajib HTTPS & allowlist project) dan DNS Pinning baru.

---

## 10. Proxy Authentication and Session Isolation

### 10.1 Isolasi Antar-Sesi & Penolakan Proses Lokal (Kandidat Utama)

1. Setiap sesi preview memiliki `session.fromPartition(\`preview-\${sessionId}\`, { cache: false })` tersendiri dengan `webRequest` listener dan `protocol.handle("https")` closure terikat eksklusif pada `sessionId` tersebut.
2. Tidak ada TCP HTTP proxy terbuka yang meneruskan trafik HTTPS di `127.0.0.1`: proses lokal Windows lain **tidak memiliki endpoint TCP** untuk menghubungi Egress Gateway.
3. `session.setProxy({ mode: "fixed_servers", proxyRules: "http=127.0.0.1:<blackholePort>;https=127.0.0.1:<blackholePort>", proxyBypassRules: "mf-asset://*" })` mengarahkan setiap kebocoran socket non-`protocol.handle` ke **Blackhole Sink** (TCP server di `127.0.0.1` milik Main Process yang langsung melakukan `socket.destroy()` / membalas `407` tak-terselesaikan pada **semua** koneksi masuk, baik dari Chromium maupun proses OS lokal lain).
4. Session nonce internal `egressSessionNonce` (256-bit) dibuat saat sesi dibuat, disimpan hanya di Main Process memory map, dan dimusnahkan pada `closeSession()` / `switchComposition` / `revokeConsent` bersama `closeAllConnections()`, `clearStorageData()`, `clearCache()`, dan `clearAuthCache()`.

### 10.2 Jika Fallback ke Alternatif 2B Pernah Diajukan (`OPEN BLOCKER / UNVERIFIED`)

Alternatif 2B (**belum disetujui**) mengandalkan per-session loopback proxy port dengan `407 Proxy Authentication Required` dan `app.on('login', (event, webContents, details, authInfo, callback) => ...)`. Mekanisme ini **belum terbukti** di `electron@45.4.1` (terutama keandalan `webContents` saat subresource background dipicu dengan `webContents === null`, `206` Media Range, CORS, dan `clearAuthCache()`). Apabila di masa depan diperlukan, wajib melewati PoC khusus serta persetujuan PO eksplisit.

---

## 11. Resource Classification Trust Boundary

Bagian ini menetapkan batas kepercayaan keras (*hard trust boundary*) agar renderer maupun server eksternal tidak dapat memalsukan kategori aset atau menaikkan hak akses.

```mermaid
flowchart TD
    REQ["Renderer Triggers Network Load"] --> WR["webRequest.onBeforeRequest (Chromium Trusted Metadata)"]
    WR --> WCCHK{"webContentsId === activeView.webContentsId?"}
    WCCHK -->|"No / Missing"| DENY1["CANCEL + Security Violation"]
    WCCHK -->|"Yes"| RT{"details.resourceType In Allowed Passive Set?"}
    RT -->|"script / mainFrame / subFrame / object / webSocket / ping / cspReport / other / unknown"| DENY1
    RT -->|"stylesheet / font / image / media / xhr"| MINT["Mint Single-Use Session Authorization Ticket (2s TTL)"]
    MINT --> PH["protocol.handle('https') Receives GlobalRequest"]
    PH --> TICKET{"Valid Ticket Match (sessionId, method, canonicalUrl)?"}
    TICKET -->|"Missing / Expired / Conflict"| DENY2["FAIL-CLOSED 403 ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT"]
    TICKET -->|"Matched"| SFD{"Sec-Fetch-Dest Present?"}
    SFD -->|"Present & Mismatches Ticket Category"| DENY2
    SFD -->|"Consistent / N/A -> Proceed with Authoritative Ticket"| L2["Lapis 2: Strict HTTP Content-Type Allowlist"]
    L2 -->|"Mismatch / Disallowed MIME"| DENY3["Abort Stream: ERR_EGRESS_DISALLOWED_MIME"]
    L2 -->|"Valid Passive MIME"| L3["Lapis 3: Magic-Bytes & Content Sniffing (<= 8 KB Decoded)"]
    L3 -->|"JS / HTML / ELF / PE / WASM / SVG"| DENY4["Abort Stream: ERR_EGRESS_MIME_SNIFF_MISMATCH / SVG Blocked"]
    L3 -->|"Verified Passive Asset"| PASS["Deliver Sanitized Stream (nosniff, no-store)"]
```

### 11.1 Aturan Otoritatif & Penanganan Ambiguitas

1. **Source of Truth Tunggal:** **`details.resourceType` pada `webRequest.onBeforeRequest`** di Main Process (`node_modules/electron/electron.d.ts:23969`) adalah **satu-satunya sumber otoritatif** untuk menentukan kategori permintaan:
   - `stylesheet` -> `"stylesheet"`
   - `font` -> `"font"`
   - `image` -> `"image"`
   - `media` -> `"media"`
   - `xhr` -> `"fetch_data"` *(hanya jika `method === "GET"` tanpa request body; catatan SDK: `OnBeforeRequestListenerDetails.resourceType` tidak memiliki literal `"fetch"` terpisah — `PoC-Case 1` wajib memverifikasi label exact `fetch()` pada `electron@45.4.1`)*
   - `script`, `mainFrame`, `subFrame`, `object`, `webSocket`, `ping`, `cspReport`, `other`, tipe tak dikenal apa pun, atau **`details.resourceType` kosong/`undefined`** -> **SELALU DITOLAK (`ERR_EGRESS_FORBIDDEN_CATEGORY`)**.
2. **Metadata Tidak Tersedia / Ambiguitas -> Fail-Closed `DENY`:**
   - Jika `details.webContentsId` tidak ada atau tidak cocok dengan `WebContentsView` aktif milik `sessionId`, request dibatalkan di `webRequest`.
   - Jika di `protocol.handle("https")` tidak ditemukan `Authorization Ticket` yang cocok untuk `(sessionId, method, canonicalUrl)`, atau terdapat >1 tiket lintas kategori ambigu yang tidak bisa dicocokkan bersih, atau tiket kadaluarsa (`> 2_000 ms`) -> **SELALU DITOLAK (`ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT`)**.
3. **`Sec-Fetch-Dest` Bukan Bukti Otoritatif:** `Sec-Fetch-Dest` pada `GlobalRequest.headers` hanya digunakan sebagai **lapisan verifikasi silang tambahan (*defense-in-depth crosscheck*)**:
   - Apabila `details.resourceType` dari `webRequest` dan `Sec-Fetch-Dest` **berbeda/bertentangan** (misalnya `resourceType === "xhr"` namun `Sec-Fetch-Dest === "script"`, atau `resourceType === "image"` namun `Sec-Fetch-Dest === "iframe"` / `"worker"` / `"object"`), request **langsung ditolak (`DENY`)**.
   - Jika `Authorization Ticket` dari `webRequest` tidak tersedia / kedaluwarsa di `protocol.handle("https")`, request **tetap ditolak (`DENY`)** sekalipun `Sec-Fetch-Dest: image` hadir.
   - *(Catatan PoC #2)*: `PoC-Case 1` wajib membuktikan bagaimana `electron@45.4.1` mengisi `details.resourceType` & `Sec-Fetch-Dest` untuk `fetch()`, `XHR`, font, image, media, CSS, maupun skrip.
4. **Ekstensi File & Header Tidak Pernah Otoritatif:** Request ke `https://allowed.test/photo.png` lewat `<script src="...">` tetap memiliki `details.resourceType === "script"` sehingga ditolak total sebelum menyentuh network. Header `Accept` atau `Sec-Fetch-Dest` yang dikirim/dimanipulasi tidak pernah dapat menaikkan izin kategori maupun melewati pemblokiran `script`/`other`.
5. **Lapis 2 (Strict Respons MIME) & Lapis 3 (Magic Bytes `<= 8 KB`):**
   - `stylesheet`: hanya `text/css` + UTF-8 teks bersih tanpa `<html`/`<!doctype`/`<script`/`MZ`/`\x7FELF`/`\x00asm`.
   - `font`: `font/woff2`, `font/woff`, `font/ttf`, `font/otf`, `application/font-woff`, `application/font-woff2`, `application/vnd.ms-fontobject` + magic signature (`wOF2`, `wOFF`, `\x00\x01\x00\x00`/`true`, `OTTO`).
   - `image`: `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/avif` (**NO `image/svg+xml`**) + magic signature PNG/JPEG/RIFF-WEBP/GIF/AVIF (`<svg` / `<?xml` diblokir!).
   - `media`: `video/mp4`, `video/webm`, `audio/mpeg`, `audio/mp4`, `audio/ogg`, `audio/wav`, `audio/webm` + magic signature media container (`ftyp`, `EBML`, `ID3`/MP3 sync, `OggS`, `RIFF/WAVE`).
   - `fetch_data`: hanya `application/json` (atau `*+json` valid) + validasi parseable UTF-8 JSON (dalam streaming buffer `<= 25 MB` dan kedalaman aman/non-executable), tanpa binary/JS/HTML.

---

## 12. HTTP Range and Streaming Quotas

### 12.1 Single Source of Truth untuk Per-File (`25 MB`) & Sesi (`150 MB`)

`SessionQuotaLedger` memisahkan secara tegas dua ukuran kebenaran:
1. **Per-File Bucket (`fileBucketsByKey`, batas keras `MAX_ONLINE_FILE_BYTES = 26_214_400` / `25 MB`):**
   - Kunci bucket **HANYA** `(sessionId, canonicalFinalUrl)` — **validator (`ETag` / `Last-Modified`) BUKAN bagian dari key!** Dengan demikian perubahan validator tidak pernah menciptakan bucket `25 MB` baru.
2. **Session Budget (`committedBytes + reservedBytes <= MAX_SESSION_EGRESS_BYTES = 157_286_400` / `150 MB`):**
   - Dihitung berdasarkan setiap byte `sessionChargedBytes` aktual yang ditransfer oleh jaringan / didekompresi untuk sesi tersebut (tidak pernah dideduplikasi).

### 12.2 Aturan Kanonik HTTP Range (`206`) & Representation Identity

| Kondisi Representation / Header | Aturan Penegakan `SessionQuotaLedger` (`File Bucket Key = (sessionId, canonicalFinalUrl)`) |
|---|---|
| **Strong `ETag`** *(tidak diawali `W/`)* | Request pertama menyetel `bucket.pinnedStrongEtag = etag`. Selama request `206` berikutnya memiliki **exact same Strong `ETag`**, interval `[start, end]` digabungkan ke `bucket.uniqueIntervals` agar `effectiveFileFootprint <= 25 MB` (seeking video ulang tidak memicu salah blokir 25 MB), sementara seluruh byte aktual tetap ditagihkan ke **`sessionChargedBytes` (`150 MB`)**. |
| **Weak `ETag` (`W/"..."`) atau `Last-Modified` saja** | Tidak menjamin identitas byte-for-byte -> **tidak ada deduplikasi interval**. Setiap byte terunduh langsung ditambahkan ke `bucket.strictCumulativeBytes` (`<= 25 MB`) DAN `sessionChargedBytes` (`<= 150 MB`). |
| **No-Validator** *(tanpa `ETag` dan `Last-Modified`)* | **Konservatif Fail-Closed:** Zero deduplication (`strictCumulativeBytes <= 25 MB`); seluruh respons `200`/`206` yang memakai `canonicalFinalUrl` yang sama dijumlahkan kumulatif langsung agar `sum > 25 MB` langsung di-abort. Jika header `206` juga tidak mencantumkan `total` (`*/ *`) -> ditolak atau dijumlahkan ketat hingga batas `25 MB`. |
| **Changed Validator (`ETag` / `Last-Modified` berubah)** | **DILARANG membuat bucket baru!** Jika bucket `(sessionId, canonicalFinalUrl)` menerima validator berbeda pada request `206` lanjutan -> **TOLAK SEGERA (`ERR_EGRESS_REPRESENTATION_CONFLICT`)** dan hentikan stream. Untuk request penuh `200` baru pada `canonicalFinalUrl` yang sama dengan validator baru, bucket tersebut **ditransisikan permanen ke mode `strict_cumulative`** berawal dari `Math.max(uniqueIntervalsByteCount, strictCumulativeBytes)` agar pergantian validator tidak pernah mereset plafon `25 MB`. |
| **`Content-Range` dengan Total `*`** *(`bytes X-Y/*`)* | Validasi `0 <= X <= Y` dan `(Y + 1) <= 26_214_400`; semua byte tetap masuk `strictCumulativeBytes` (tanpa dedup) dan `sessionChargedBytes`. Jika `Y >= 26_214_400` atau akumulasi melebihi `25 MB` -> abort (`ERR_EGRESS_FILE_QUOTA_EXCEEDED`). |
| **`Content-Range` dengan Total Konkret** *(`bytes X-Y/T`)* | Validasi sintaks & `0 <= X <= Y < T`. Jika `T > 26_214_400` -> **abort segera sebelum baca body** (`ERR_EGRESS_FILE_QUOTA_EXCEEDED`). |
| **Concurrent Overlapping Ranges** | Semua request paralel harus melalui `acquireSlot()` & `debitOrExpand()` sinkron sebelum streaming. Penggabungan ke `uniqueIntervals` hanya terjadi setelah response selesai & Strong `ETag` terverifikasi sama; selama masih in-flight, masing-masing memesan & mendebit `sessionChargedBytes` dan `bucket.inFlightPlusCompleted` secara konservatif sehingga paralel overlap tidak dapat menembus `25 MB` atau `150 MB`. |
| **Redirected URL** | Bucket diikat pada **`canonicalFinalUrl`** setelah redirect (`<= 3` hops) selesai. Jika request `Range` ke URL sumber `U1` di tengah pemutaran mendadak me-redirect ke `canonicalFinalUrl` berbeda dari sesi Range `U1` sebelumnya -> tolak dengan `ERR_EGRESS_REPRESENTATION_CONFLICT`. |
| **Changed Query String** | Query string merupakan bagian dari `canonicalFinalUrl` (mis. `?token=1` vs `?token=2` adalah dua URL berbeda di bucket file, masing-masing maks `25 MB`, namun keduanya sama-sama menguras **`150 MB` session budget** secara ketat). |

*(Catatan: Aturan opsional rasio re-fetch `2x` yang sebelumnya ada di Draft Round 2 telah **dihapus** karena batas keras `150 MB` session budget sudah menjadi kontrol agregat kanonik untuk pengulangan transfer).*

### 12.3 Algoritma Reservasi Kuota Atomik (`committedBytes + reservedBytes <= 150 MB`)

`SessionQuotaLedger` berada eksklusif di single V8 isolate Main Process (tidak diakses Worker Thread) dan seluruh mutasi saldonya dienkapsulasi melalui helper guarded atomik **`runAtomicQuotaTransition(fn)`** (bersifat murni *in-memory synchronous* tanpa `await`, dilengkapi *re-entrancy guard* dan *post-condition assertion* `committedBytes + reservedBytes <= MAX_SESSION_EGRESS_BYTES`; pelanggaran asersi langsung meng-abort seluruh sesi secara fail-closed):

1. **Pre-Socket Reservation (`acquireReservation`, SEBELUM `dns.lookup` & TCP dial):**
   - Di dalam `runAtomicQuotaTransition()`: tolak jika `activeRequests.size >= 6` (`MAX_CONCURRENT_REQUESTS_PER_SESSION`).
   - Hitung `headroom = MAX_SESSION_EGRESS_BYTES - (committedBytes + reservedBytes)`.
   - Jika `headroom < MIN_RESERVATION_BYTES` (`16_384` bytes = `16 KB`) -> **TOLAK (`ERR_EGRESS_SESSION_QUOTA_EXCEEDED`)**.
   - Untuk **Range request** berbatas eksplisit (`reqSpan <= 25 MB`): `reserveAmount = Math.min(Math.max(reqSpan, 16_384), headroom)`.
   - Untuk **Full response tanpa `Range`** (ukuran awal belum diketahui): `reserveAmount = Math.min(INITIAL_FULL_RESERVE_BYTES, headroom)` (`262_144` bytes = `256 KB`, atau sisa `headroom` bila lebih kecil — sisa ukuran aktual di atas `256 KB` **harus** lolos `debitChunkAtomic()` per chunk melawan `headroom` tersisa sebelum chunk apa pun boleh mengalir).
   - Mutasi atomik: `reservedBytes += reserveAmount`; `req.reservedRemaining = reserveAmount`; verifikasi invarian `committedBytes + reservedBytes <= 157_286_400`.
2. **Header-Phase Expansion (Setelah `Content-Length` / `Content-Range` Diterima):**
   - Jika `declaredLen > 26_214_400` -> abort immediately & release reservation (`ERR_EGRESS_FILE_QUOTA_EXCEEDED`).
   - Jika `declaredLen` tersedia & `declaredLen > req.reservedRemaining`: di dalam `runAtomicQuotaTransition()`, hitung `extra = declaredLen - req.reservedRemaining` dan `headroom = MAX_SESSION_EGRESS_BYTES - (committedBytes + reservedBytes)`. Jika `extra > headroom` -> **abort BEFORE body streaming** (`ERR_EGRESS_SESSION_QUOTA_EXCEEDED`); jika muat, perbesar `req.reservedRemaining += extra; reservedBytes += extra`.
3. **Chunk-by-Chunk Synchronous Debit (`debitChunkAtomic`, SEBELUM meneruskan chunk ke renderer/decompressor):**
   - Untuk setiap chunk berbeban `deltaCharge` bytes, eksekusi `runAtomicQuotaTransition()` **sebelum** chunk ditulis ke `decompressor` maupun `ReadableStream`:
     - Verifikasi batas per-file `<= 26_214_400`.
     - Hitung `fromReserve = Math.min(deltaCharge, req.reservedRemaining)` dan `extraNeeded = deltaCharge - fromReserve`.
     - Hitung `headroom = MAX_SESSION_EGRESS_BYTES - (committedBytes + reservedBytes)`.
     - **Kunci Invariant:** Jika `extraNeeded > headroom` (baik pada full response tanpa `Content-Length`, `Transfer-Encoding: chunked` tak terbatas, `Content-Length` palsu lebih kecil dari body nyata, decompression expansion, maupun race 6 request paralel yang saling memakan headroom), **`debitChunkAtomic()` MENOLAK CHUNK TERSEBUT** -> `upstreamReq.destroy()` segera, `Response` stream ditutup gagal, dan chunk kelebihan **TIDAK PERNAH** melewati batas `150 MB` maupun dikirim ke renderer.
     - Bila muat (`extraNeeded <= headroom`), mutasi atomik:
       ```ts
       req.reservedRemaining -= fromReserve;
       reservedBytes -= fromReserve;
       committedBytes += deltaCharge;
       // Invariant assertion: committedBytes + reservedBytes bertambah sebesar extraNeeded <= headroom
       ```
4. **Redirect Hop (`3xx`) & Guaranteed Release (`finally` Block pada Completion, Abort, Error, atau Timeout):**
   - **Redirect `3xx`:** Sebelum hop berikutnya di-dial (`hopCount < 3`), slot `req` merilis atau membawa persis sisa `req.reservedRemaining` tanpa membuka slot ganda (tetap 1 slot aktif `reqId`); bila hop gagal (`ERR_EGRESS_MAX_REDIRECTS` / `ERR_EGRESS_UNSAFE_REDIRECT`), blok `finally` langsung melepas seluruh `req.reservedRemaining`.
   - **Idempotent Release (`finally`):** `if (!req.released) { reservedBytes -= req.reservedRemaining; req.reservedRemaining = 0; req.released = true; activeRequests.delete(reqId); }` dijalankan sinkron melalui `runAtomicQuotaTransition()`, menjamin nol *reservation leak* saat timeout, error socket, cancellation, maupun redirect fail.

---

## 13. Compression and Decompression Limits

### 13.1 Terminologi Akuntansi Byte yang Akurat

Dokumen ini menggunakan tiga metrik terdefinisi jelas:
- **`compressedEntityBodyBytes`:** Jumlah byte aktual pada chunk HTTP entity-body yang diterima oleh listener `'data'` Node.js `http.IncomingMessage` **setelah** Node HTTP parser mengurai status line, response headers, dan menghapus framing `Transfer-Encoding: chunked`, dan **sebelum** masuk ke stream `zlib`. **TLS handshake/record overhead, TCP/IP packet headers, HTTP headers, dan framing panjang chunk HTTP (`chunk-size CRLF`) tidak dihitung** ke dalam kuota `25 MB` / `150 MB`.
- **`decompressedDecodedBytes`:** Jumlah byte output yang dihasilkan oleh streaming decompressor (`zlib.createGunzip()`, `zlib.createInflate()`, `zlib.createBrotliDecompress()`); bila `Content-Encoding` tidak ada atau `identity`, nilainya persis sama dengan `compressedEntityBodyBytes`.
- **`sessionChargedBytes`:** Beban final yang ditagihkan secara inkremental per chunk ke `SessionQuotaLedger` `150 MB`, yaitu $\max(\text{compressedEntityBodyBytes}, \text{decompressedDecodedBytes})$ per respons, didebit delta-nya seketika pada tiap event data.

### 13.2 Mekanisme Streaming Enforcement (Anti-Decompression Bomb)

1. Main `EgressHttpClient` mengirim `Accept-Encoding: gzip, deflate, br`.
2. Tolak `Content-Encoding` berlapis (`gzip, br`, dll.) -> `ERR_EGRESS_UNSUPPORTED_ENCODING`.
3. Tolak `206 Partial Content` yang membawa non-identity `Content-Encoding` -> `ERR_EGRESS_COMPRESSED_RANGE_DISALLOWED`.
4. Stream `IncomingMessage` mendebit `compressedEntityBodyBytes` ke `debitChunkAtomic()` **sebelum** diteruskan ke `zlib` (dibatasi `highWaterMark: 16 KB` agar backpressure menahan socket TCP bila parser lambat).
5. Output `zlib` mendebit selisih kenaikan `decompressedDecodedBytes` di atas `compressedEntityBodyBytes` ke `debitChunkAtomic()` **sebelum** disimpan ke prefix buffer sniff `<= 8 KB` atau dialirkan ke `Response`.
6. Jika `compressedEntityBodyBytes > 25 MB` **ATAU** `decompressedDecodedBytes > 25 MB` **ATAU** delta melebihi headroom `150 MB` -> `zlibStream.destroy()` + `upstreamReq.destroy()` secara instan!
7. Main Process **menghapus `Content-Encoding` dan `Content-Length` lama** dan mengirim stream bersih ke Chromium sehingga Chromium tidak pernah melakukan dekompresi ulang atas payload untrusted.

---

## 14. External SVG Policy

**Keputusan Wajib Phase 10A:** **Blokir seluruh resource SVG eksternal (`ERR_EGRESS_EXTERNAL_SVG_BLOCKED`)** baik yang diminta via `<img>`, CSS `url()`, `<object>`, maupun `fetch()`.
- **Alasan:** Deteksi berbasis string/regex tidak dapat menahan XML entity/DTD attack, namespace spoofing, `<foreignObject>`, `<animate>`/`<set>` script URI, atau polyglot encoding.
- **Mekanisme:** Tolak pada seluruh URL `.svg`/`.svgz` (atau query path SVG), respons MIME `image/svg+xml`, maupun magic-byte/teks prefix `<svg` atau `<?xml` (pada konteks `image`/`stylesheet`/`media`/`fetch_data`).
- **Persyaratan Minimum Bila Sanitasi SVG Diusulkan di Masa Depan:** Wajib menggunakan XML parser formal aman (non-regex), menonaktifkan DTD & external entity resolution, validasi XML namespace ketat, element & attribute allowlist ketat, nol event handler `on*`, nol `<foreignObject>`, nol `<script>`, nol URI `javascript:`/external reference, dan penanganan fail-closed atas encoding/XML malformed.

---

## 15. `fetch_data` Policy

Sesuai persetujuan PO, `fetch_data` dibatasi **hanya** untuk skenario berikut:

- **Diizinkan:** `HTTPS` (`https://:443`) + method **`GET`** + respons **JSON valid** (`application/json` / `*+json` lolos parse/UTF-8 check & `<= 25 MB`) + **explicit opt-in** per exact allowlisted host + redirect validation (`<= 3` hops) + quota `SessionQuotaLedger`.
- **Method `HEAD`:** Ditolak/tidak didukung di 10A (seluruh pengecekan ukuran & MIME dilakukan langsung saat streaming `GET`, sehingga `HEAD` tidak diperlukan dan tidak menambah celah perbedaan perilaku server `HEAD` vs `GET`).
- **Ditolak Mutlak:** `POST`, `PUT`, `PATCH`, `DELETE`, body pada request apa pun (`uploadData`), `EventSource`, `navigator.sendBeacon`, `WebSocket` (`ws:`/`wss:`), `WebRTC` (`RTCPeerConnection`), `Worker`, `SharedWorker`, Service Worker, arbitrary remote JS, remote ES module, GLB, Lottie non-JSON, dan payload binary lainnya.

---

## 16. Preview Session Hardening

Setiap `WebContentsView` di [PreviewContainerManager](file:///F:/PROJECT/MF%20Motion%20Gen/src/main/preview/previewContainerManager.ts) menerapkan:
1. Partisi epemeral `session.fromPartition(\`preview-\${sessionId}\`, { cache: false })` unik per sesi.
2. **Permission Lockdown Penuh:** `setPermissionRequestHandler`, `setPermissionCheckHandler`, dan `setDevicePermissionHandler` selalu mengembalikan `false` (mencatat `SecurityViolationEvent` `source: "permission"`).
3. `view.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp")` selalu disetel sebelum load HTML.
4. Dynamic CSP di [assetProtocolCore.ts](file:///F:/PROJECT/MF%20Motion%20Gen/src/main/security/assetProtocolCore.ts): `script-src 'unsafe-inline' ${expectedOrigin}` tetap offline-only; kategori lain (`style-src`, `font-src`, `img-src`, `media-src`, `connect-src`) hanya menambahkan exact origin `https://<host>` dari allowlist aktif; `worker-src ${expectedOrigin}; frame-src 'none'; object-src 'none'`.
5. Teardown saat tutup/ganti komposisi/project/revoke: batalkan semua in-flight request, revoke ticket & quota sesi, `await previewSession.closeAllConnections()`, `clearStorageData()`, `clearCache()`, `clearAuthCache()`, `unhandle("https")`, dan destroy `WebContentsView`.

---

## 17. Project Manifest and Consent Ledger

### 17.1 Manifest `.mfproj` Schema v2

`MFPROJ_SCHEMA_VERSION` dinaikkan ke `2` (`v1 -> v2` migrator in-memory menyetel `mode: "offline_strict"`, `allowlist: []`). File `.mfproj` hanya menyimpan deklarasi `egressPolicy: { mode, allowlist, policyDigestSha256 }` dan **TIDAK pernah** menyimpan status otorisasi consent sebagai bukti sah.

### 17.2 Local Workstation Consent Ledger Cryptographic Integrity (`DPAPI + HMAC-SHA256`)

Untuk memperbaiki kelemahan unkeyed SHA-256 pada Round 2, Main Process menyimpan dua file **terpisah** di direktori proteksi `%LOCALAPPDATA%\MF Motion Gen\security\`:

1. **Key Store Terpisah (`consent-hmac-key.dpapi`):**
   - Menyimpan JSON `{ keyVersion: 1, keyId: string, createdAtIso: string, hmacKeyHex: string }` (kunci acak 256-bit `crypto.randomBytes(32)`) yang **dienkripsi utuh oleh Windows DPAPI** melalui **`safeStorage.encryptStringAsync(...)`** dan disimpan sebagai binary blob terpisah — **tidak pernah** diletakkan di dalam `egress-consent-ledger.json` dan **tidak pernah** dikirim ke renderer.
2. **Consent Ledger (`egress-consent-ledger.json`):**
   - Menyimpan `{ ledgerVersion: 1, keyId: string, entries: ConsentLedgerEntry[], ledgerHmacSha256: string }`.
   - Setiap `ConsentLedgerEntry` mengikat `projectBindingId`, `canonicalMfprojPathSha256`, `policyDigestSha256`, `consentPersistence`, `grantedAtIso`, dan **`recordHmacSha256`** yang dihitung atas representasi JSON kanonik terurut menggunakan kunci HMAC hasil dekripsi DPAPI, diverifikasi menggunakan `crypto.timingSafeEqual`.
   - Penulisan ledger dan key store selalu menggunakan **atomic write** (`write .tmp -> fsync -> atomic rename`).
3. **Key Provisioning, Protection, Rotation, Corruption, & Recovery:**
   - *Provisioning:* Dilakukan lazily setelah `app.whenReady()` ketika user pertama kali menyimpan consent; wajib memverifikasi `await safeStorage.isAsyncEncryptionAvailable() === true` terlebih dahulu.
   - *ACL Direktori & File:* Disimpan di `%LOCALAPPDATA%\MF Motion Gen\security\` milik profil Windows user aktif; saat inisialisasi direktori pada Windows, ACL dikonfigurasi/diverifikasi agar hanya akun user pemilik OS (`%USERDOMAIN%\%USERNAME%`), `Administrators`, dan `SYSTEM` yang memiliki akses — akun user Windows non-admin lain tidak memiliki akses baca/tulis.
   - *Rotation:* (a) Otomatis re-wrap file `.dpapi` apabila `safeStorage.decryptStringAsync()` mengembalikan `shouldReEncrypt === true`; (b) Rotasi eksplisit (mis. fitur *"Reset Semua Izin Jaringan Tersimpan"* atau rotasi berkala >180 hari) membuat `keyId` & 256-bit key baru lalu mengosongkan/menuntut konfirmasi ulang entri lama (`requires_reconfirmation`).
   - *Corruption / Recovery / DPAPI Unavailable (**Fail-Closed Mutlak**):*
     - Jika `safeStorage.isAsyncEncryptionAvailable()` bernilai `false` -> sistem **TIDAK** fallback ke SHA-256 polos maupun secret statis; ledger disk ditolak (`reconfirmationReason: "dpapi_unavailable"`), seluruh project ber-allowlist memaksa `requires_reconfirmation`, dan izin hanya dapat berumur `session_only` di memory.
     - Jika `.dpapi` hilang/corrupt/gagal `decryptStringAsync`, ATAU `egress-consent-ledger.json` hilang/corrupt/mismatch `ledgerHmacSha256` atau `recordHmacSha256` atau `keyId` -> karantina file bermasalah ke `.corrupt.<timestamp>`, perlakukan seluruh entri sebagai tidak valid, paksa status `requires_reconfirmation`, dan hanya buat key/ledger baru saat user menyetujui ulang secara eksplisit.
4. **Aturan Trust & Lifecycle Proyek:**
   - **Sinyal Tambahan `Zone.Identifier`:** Bila Windows NTFS ADS `Zone.Identifier` menunjukkan `ZoneId >= 3`, status dipaksa `requires_reconfirmation`. Menghapus `Zone.Identifier` tidak membuat file dipercaya karena verifikasi tetap gagal di HMAC Ledger / path binding.
   - **Pindah Path Lokal / Import Eksternal / Perubahan Allowlist:** Ketidakcocokan `canonicalMfprojPathSha256` (file dipindah), entri tidak ada (ZIP impor baru), atau `policyDigestSha256` berubah selalu menurunkan status menjadi `requires_reconfirmation`.

### 17.3 Threat Boundary Matrix Consent Ledger (Pernyataan Jujur)

| Skenario Ancaman terhadap Ledger / Project | Status Perlindungan | Penjelasan Teknis Jujur |
|---|---|---|
| **Offline File Modification** *(mengedit JSON ledger di mesin lain, menyalin ledger dari workstation lain, atau memodifikasi `.mfproj` eksternal)* | **PROTECTED** | HMAC key dilindungi Windows DPAPI user lokal mesin ini; pemalsu offline tidak dapat menghitung `ledgerHmacSha256` / `recordHmacSha256` yang sah. |
| **Imported / Shared `.mfproj` Project** *(dengan atau tanpa `Zone.Identifier`)* | **PROTECTED** | `.mfproj` untrusted tidak pernah menyimpan consent sah; path & binding tidak cocok di ledger lokal -> selalu `requires_reconfirmation`. |
| **Moved Local `.mfproj`** *(dipindahkan pemilik ke folder lain)* | **PROTECTED** | `canonicalMfprojPathSha256` berubah -> memicu 1x konfirmasi ulang (`requires_reconfirmation`) sesuai keputusan PO. |
| **Different Non-Admin Windows User** *(user OS lain di PC sama)* | **PROTECTED** | Isolasi ACL `%LOCALAPPDATA%` user + kunci DPAPI unik per akun user Windows. |
| **Same-User Malware** *(kode jahat berjalan di akun Windows yang sama dengan user)* | **NOT GUARANTEED** | Proses dalam konteks Windows user yang sama secara OS dapat memanggil `CryptUnprotectData` (DPAPI user-scoped) atau membaca memory proses aplikasi; keamanan antar-aplikasi same-user tidak diklaim oleh desain ini. |
| **Local Administrator / `SYSTEM`** | **NOT PROTECTED** | Akun administrator lokal OS memiliki hak baca penuh atas profil DPAPI user, ACL filesystem, maupun memori proses. |

---

## 18. Preview / Export Boundary

- `validateCompositionPreflight(..., { context: "preview" })` mengevaluasi aset eksternal pasif untuk alur consent Preview 10A.
- `validateCompositionPreflight(..., { context: "export" })` beserta `RenderCoordinator`, `startSessionRender`, `enqueueRenderJob`, dan `enqueueBatchRender` **WAJIB** memblokir 100% komposisi beraset eksternal dengan error **`ONLINE_EXPORT_DEFERRED_TO_10D`** hingga **Phase 10D** selesai dan disetujui.

---

## 19. IPC and Data Contracts

```ts
export type EgressResourceCategory = "stylesheet" | "font" | "image" | "media" | "fetch_data";
export type EgressProjectMode = "offline_strict" | "controlled_online_preview";
export type EgressConsentStatus =
  | "not_applicable"
  | "pending_initial_consent"
  | "requires_reconfirmation"
  | "granted_active"
  | "denied"
  | "revoked";
export type EgressConsentPersistence = "session_only" | "project_ledger";

export const EGRESS_LIMITS = {
  MAX_ONLINE_FILE_BYTES: 26_214_400,      // 25 MB
  MAX_WASM_FILE_BYTES: 26_214_400,        // 25 MB (reserved for Phase 10C)
  MAX_SESSION_EGRESS_BYTES: 157_286_400,  // 150 MB
  EGRESS_REQUEST_TIMEOUT_MS: 15_000,      // 15s total across hops
  MAX_EGRESS_REDIRECT_HOPS: 3,
  MAX_CONCURRENT_REQUESTS_PER_SESSION: 6,
  MIN_RESERVATION_BYTES: 16_384,
  INITIAL_FULL_RESERVE_BYTES: 262_144,
  MAGIC_SNIFF_PREFIX_BYTES: 8_192,
} as const;

export type EgressReconfirmationReason =
  | "dpapi_unavailable"
  | "key_missing_or_corrupted"
  | "ledger_missing"
  | "ledger_corrupted"
  | "ledger_hmac_invalid"
  | "policy_digest_changed"
  | "project_path_moved"
  | "external_import"
  | "external_zone_identifier";

export interface SessionQuotaUsageSnapshot {
  sessionId: string;
  committedBytes: number;      // Jumlah kumulatif sessionChargedBytes
  reservedBytes: number;       // Total reservasi aktif (committed + reserved <= 150 MB)
  remainingSessionBytes: number;
  maxSessionBytes: number;
  activeRequestsCount: number;
}
```

Seluruh IPC memakai prefix `studio:egress:*` (`getPolicyStatus`, `respondConsent`, `updateAllowlist`, `revokeConsent`, `getSessionTelemetry`, plus event `studio:eventEgressStatusChanged`, `studio:eventEgressAudit`, `studio:eventSecurityViolation`), terproteksi `assertAuthorizedStudioSender`, dan **zero exposure** ke Preview `WebContentsView`.

---

## 20. Error Handling

- Gagal bind gateway/blackhole -> `ERR_EGRESS_GATEWAY_BIND_FAILED` (*fail-closed*, preview online batal tanpa fallback direct).
- SSRF / Pin mismatch -> `ERR_EGRESS_SSRF_NON_PUBLIC_IP` / `ERR_EGRESS_SOCKET_PIN_MISMATCH` -> `socket.destroy()`, release reservasi, emit violation.
- Resource / context ambiguity -> `ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT` / `ERR_EGRESS_FORBIDDEN_CATEGORY`.
- Range conflict / quota / compression -> `ERR_EGRESS_REPRESENTATION_CONFLICT`, `ERR_EGRESS_INVALID_CONTENT_RANGE`, `ERR_EGRESS_COMPRESSED_RANGE_DISALLOWED`, `ERR_EGRESS_FILE_QUOTA_EXCEEDED`, `ERR_EGRESS_DECOMPRESSED_QUOTA_EXCEEDED`, `ERR_EGRESS_SESSION_QUOTA_EXCEEDED` -> selalu release reservation di `finally`.
- Ledger / DPAPI failure -> `requires_reconfirmation` dengan `reconfirmationReason` eksplisit; karantina file korup; tidak pernah mempromosikan kepercayaan.

---

## 21. Security Test Matrix & Traceability (`NOT RUN — DESIGN STAGE`)

> **Status Eksekusi:** Seluruh 29 Test ID di bawah ini berstatus **`NOT RUN — DESIGN STAGE`**. Tidak ada test yang diklaim `PASS`.

### 21.A Unit Tests (`UT-01` s.d. `UT-17`)

| Test ID | Security Scenario | Setup | Expected Behavior | Failure Behavior | Verification Evidence | Blocking Status |
|---|---|---|---|---|---|---|
| UT-01 | Mixed public/private A & AAAA records | Mock `dns.lookup` mengembalikan `[93.184.216.34, 192.168.1.10]` dan `[2606:2800:220:1::1, fd00::1]` | Seluruh hostname ditolak tanpa dial | Salah satu IP dipakai -> FAIL | `ERR_EGRESS_SSRF_NON_PUBLIC_IP` tercatat | **Blocking PR1/PR2** |
| UT-02 | IPv4-mapped IPv6 & IANA special-purpose | Uji `::ffff:127.0.0.1`, `::ffff:169.254.169.254`, `100.64.0.1`, `0.0.0.0`, `fd00:ec2::254`, `fe80::1%eth0`, `64:ff9b::1`, `2002::1` | 100% ditolak oleh validator IANA | Ada 1 IP non-global lolos -> FAIL | Hasil assertions matriks IANA CIDR | **Blocking PR1** |
| UT-03 | Redirect ke private IP | Mock `302` ke `https://10.0.0.1` dan domain resolves `169.254.169.254` | Redirect dibatalkan sebelum hop-2 | Koneksi menyentuh IP privat -> FAIL | Hit target = `0`, `ERR_EGRESS_UNSAFE_REDIRECT` / SSRF | **Blocking PR2** |
| UT-04 | Redirect ke non-allowlisted domain | Mock allowlist `302` ke `https://unlisted.test/a.woff2` | Ditolak `EgressPolicyEngine` | Request keluar ke `unlisted.test` -> FAIL | Hit server `unlisted.test` = `0`, `ERR_EGRESS_DOMAIN_NOT_ALLOWLISTED` | **Blocking PR2** |
| UT-05 | Redirect loop & >3 hops | Chain `0->1->2->3->4` dan loop `A->B->A` | Berhenti pada hop-4 (`ERR_EGRESS_MAX_REDIRECTS`) | Hop >= 4 dieksekusi -> FAIL | Counter hop maksimal `3` | **Blocking PR2** |
| UT-06 | HTTP Range quota bypass (`206`) & validator rotation | Server melayani multiple `206` > 25 MB (Strong ETag konsisten, Weak/No-validator, `ETag` berubah di tengah jalan, serta total `*`) | Strong ETag conflict ditolak (`ERR_EGRESS_REPRESENTATION_CONFLICT`); total > 25 MB atau bucket URL kumulatif > 25 MB ditolak (`ERR_EGRESS_FILE_QUOTA_EXCEEDED`) | Perubahan validator membuka bucket baru atau > 25 MB lolos -> FAIL | Bucket ledger invariant & error code assertions | **Blocking PR2** |
| UT-07 | Concurrent Range & Full response reservation race | 8 request paralel (campuran `Range` & full tanpa `Content-Length` + stream berlebih) pada sisa headroom terbatas | `committedBytes + reservedBytes <= 150 MB` terjaga di setiap langkah; overflow ditolak sinkron | Invariant terlewati walau 1 byte -> FAIL | Trace assertion `committed + reserved <= 157_286_400` tiap tick | **Blocking PR2** |
| UT-08 | Compressed entity-body payload limit (`25 MB`) | Stream gzip sah dengan `compressedEntityBodyBytes = 25 MB + 1 KB` | Aborted sebelum EOF (`ERR_EGRESS_FILE_QUOTA_EXCEEDED`) | > 25 MB diterima -> FAIL | Counter `compressedEntityBodyBytes` <= 25 MB | **Blocking PR2** |
| UT-09 | Decompression bomb (`gzip`/`br`) | Entity body `500 KB` mengembang jadi `30 MB` | Decompressor & socket dihancurkan sebelum > 25 MB (`ERR_EGRESS_DECOMPRESSED_QUOTA_EXCEEDED`) | OOM / lolos 30 MB -> FAIL | `decompressedDecodedBytes` <= 25 MB + heap check | **Blocking PR2** |
| UT-10 | Wrong MIME type | Respons `application/javascript`, `text/html`, atau `octet-stream` pada aset gambar/font | Ditolak Lapis 2 (`ERR_EGRESS_DISALLOWED_MIME`) | Body lolos -> FAIL | `0` byte diteruskan + `nosniff` | **Blocking PR2** |
| UT-11 | JavaScript disguised as image | `.png` dengan MIME `image/png` berisi magic bytes `alert(1)` / `MZ` / `\x00asm` | Ditolak Lapis 3 (`ERR_EGRESS_MIME_SNIFF_MISMATCH`) | Payload palsu lolos -> FAIL | `0` byte diteruskan ke `Response` | **Blocking PR2** |
| UT-12 | HTML disguised as CSS | `.css` dengan `text/css` berisi `<!DOCTYPE html><script>` | Ditolak Lapis 3 (`ERR_EGRESS_MIME_SNIFF_MISMATCH`) | HTML aktif lolos di CSS -> FAIL | Audit error code tercatat | **Blocking PR2** |
| UT-13 | External SVG dengan `<script>` / event handlers | URL `.svg` atau `image/svg+xml` / `<svg` mengandung `<script>`/`onload=` | Diblokir total (`ERR_EGRESS_EXTERNAL_SVG_BLOCKED`) | Lolos ke preview -> FAIL | Audit log pemblokiran mutlak | **Blocking PR2** |
| UT-14 | External SVG dengan `<foreignObject>` & `<!ENTITY>` | URL `.svg` atau payload berisi `<foreignObject>` / `<!ENTITY>` | Diblokir total (`ERR_EGRESS_EXTERNAL_SVG_BLOCKED`) | Lolos ke preview -> FAIL | Audit log pemblokiran mutlak | **Blocking PR2** |
| UT-15 | `fetch_data` POST/PUT/DELETE/HEAD attempts | Request `POST`/`PUT`/`PATCH`/`DELETE`/`HEAD` ke domain `fetch_data` | Ditolak sinkron (`ERR_EGRESS_METHOD_NOT_ALLOWED`) | Non-GET keluar ke server -> FAIL | Upstream request count = `0` | **Blocking PR1/PR2** |
| UT-16 | `fetch_data` non-JSON response | `GET` `fetch_data` menerima `application/javascript`, `text/html`, binary GLB, atau JSON invalid | Ditolak (`ERR_EGRESS_DISALLOWED_MIME` / `ERR_EGRESS_NON_JSON_FETCH_REJECTED`) | Payload non-JSON lolos ke `fetch()` -> FAIL | Promise reject + audit log | **Blocking PR2** |
| UT-17 | Consent ledger HMAC tampering, key/ledger corrupt/missing, DPAPI off, & moved path | Edit JSON ledger, rusak `.dpapi`, hapus ledger, simulasikan `isAsyncEncryptionAvailable()=false`, pindah path `.mfproj` | Semua kasus masuk `requires_reconfirmation` (*fail-closed*), file korup dikarantina, nol fallback SHA-256 polos | Status `granted_active` tetap hidup -> FAIL | Snapshot state & test ledger karantina | **Blocking PR4** |

### 21.B Integration Tests (`IT-01` s.d. `IT-06`)

| Test ID | Security Scenario | Setup | Expected Behavior | Failure Behavior | Verification Evidence | Blocking Status |
|---|---|---|---|---|---|---|
| IT-01 | DNS rebinding | Mock DNS membalas IP publik pada query 1 lalu `127.0.0.1` pada query 2 | Lookup hanya 1x per hop, socket connect ke IP 1, `socket.remoteAddress` diverifikasi | Koneksi ke `127.0.0.1` terjadi -> FAIL | Listener `127.0.0.1` hit = `0`; lookup call = `1` | **Blocking PR2** |
| IT-02 | Proxy authentication failure | Koneksi ke Blackhole Sink loopback (atau Alt 2B jika disetujui PO di masa depan) tanpa kredensial valid | Ditolak sinkron `407` / socket destroy | Lolos tanpa auth -> FAIL | Upstream hit = `0`; status error koneksi | **Blocking PR2** |
| IT-03 | Cross-session token / ticket reuse | Sesi A (`preview-A`) izin `a.test`; Sesi B (`preview-B`) meminta `a.test` / mencoba memakai ticket A | Sesi B ditolak (`ERR_EGRESS_DOMAIN_NOT_ALLOWLISTED` / `ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT`) | Sesi B berhasil mengambil `a.test` -> FAIL | Audit Sesi B `blocked`, partisi terisolasi | **Blocking PR3** |
| IT-04 | Local unauthorized process accessing proxy | Proses Node luar mencoba terhubung ke port loopback sink/proxy aplikasi | Koneksi ditolak / di-reset seketika (`ECONNRESET`/`407`), nol forwarding | Proses luar mendapat akses proxy -> FAIL | Upstream hit = `0` | **Blocking PR2** |
| IT-05 | Imported `.mfproj` requiring reconfirmation | Buka `.mfproj` v2 eksternal (baik dengan `Zone.Identifier=3` maupun sudah dihapus) | Keduanya wajib berstatus `requires_reconfirmation`; nol request network keluar sebelum konfirmasi | Jaringan aktif otomatis -> FAIL | Upstream hit = `0` sebelum user consent | **Blocking PR4** |
| IT-06 | Online Export blocked before 10D | Komposisi beraset eksternal pasif dikirim ke `validateCompositionPreflight(..., { context: "export" })` & `RenderCoordinator` | Export ditolak dengan `ONLINE_EXPORT_DEFERRED_TO_10D` | Job render masuk worker -> FAIL | Render queue tetap `0` | **Blocking PR3** |

### 21.C Security PoC Tests (`POC-01` s.d. `POC-03` — Wajib Sebelum PR2)

| Test ID | Security Scenario | Setup | Expected Behavior | Failure Behavior | Verification Evidence | Blocking Status |
|---|---|---|---|---|---|---|
| POC-01 | Direct Chromium network fallback | Simulasi `protocol.handle("https")` dilewati saat `setProxy` Blackhole Sink aktif di `previewSession` | Permintaan gagal total di Blackhole Sink; nol koneksi langsung | Direct TCP keluar -> FAIL | Upstream server hit = `0` | **OPEN BLOCKER PoC** |
| POC-02 | CORS `@font-face` via `protocol.handle("https")` | HTML `mf-asset://` memuat CSS & `@font-face` `.woff2` dari mock HTTPS server allowlist | Font terunduh dan ter-render (`document.fonts.status === "loaded"`) | Ditolak CORS `mf-asset://` -> FAIL | Log `document.fonts` + audit event | **OPEN BLOCKER PoC** |
| POC-03 | Video/audio `206` Range playback via `protocol.handle("https")` | HTML memuat `<video>`/`<audio>` dari mock HTTPS mendukung `Range`, scrub ke `t=3.0s` | Playback & `206` seek berjalan via `protocol.handle("https")` | Gagal seek / `206` -> FAIL | `video.currentTime` akurat + log chunk `206` | **OPEN BLOCKER PoC** |

### 21.D Electron E2E Tests (`E2E-01` s.d. `E2E-03`)

| Test ID | Security Scenario | Setup | Expected Behavior | Failure Behavior | Verification Evidence | Blocking Status |
|---|---|---|---|---|---|---|
| E2E-01 | Remote JS & spoofing context (`resourceType` trust boundary) | Allowlist izinkan host untuk `image`; HTML mencoba `<script src="https://host/a.png">`, `import()`, dan `fetch()` dengan manipulasi header/extension | Diblokir oleh authoritative `webRequest` ticket & CSP; JS tidak jalan | Eksekusi script eksternal -> FAIL | Probe DOM `undefined` + `SecurityViolationEvent` | **Blocking PR3/PR6** |
| E2E-02 | WebSocket / WebRTC UDP / Permission isolation | Preview panggil `WebSocket`, `RTCPeerConnection`, `getUserMedia`, `geolocation`, `Notification` | Semua diblokir tanpa prompt; `disable_non_proxied_udp` aktif | Ada izin lolos / koneksi keluar -> FAIL | Mock WS hit = `0` + `SecurityViolationEvent` | **Blocking PR3/PR6** |
| E2E-03 | Sprint 1–9 offline regression | Jalankan suite offline Sprint 1–9 (`stabilization`, `sprint9`, `batch100`) pada build 10A | Semua fitur offline & export parity tetap hijau | Regresi offline -> FAIL | Hasil test suite Sprint 1–9 | **Blocking PR6** |

### 21.E Traceability Matrix (26 Mandatory Scenarios -> 29 Test IDs)

| # | Skenario Keamanan Wajib (Prompt §6) | Test ID Terkait | Bukti Pembuktian Langsung |
|---|---|---|---|
| 1 | DNS rebinding | `IT-01` | Mock DNS lookup 1 = IP uji, lookup 2 = `127.0.0.1`; membuktikan single lookup + socket IP pin + `remoteAddress` check. |
| 2 | Mixed public/private A and AAAA records | `UT-01` | Membuktikan penolakan seluruh host saat record A/AAAA mencampur IP publik & privat/ULA. |
| 3 | IPv4-mapped IPv6 | `UT-02` | Membuktikan `::ffff:127.0.0.1` & `::ffff:169.254.169.254` ditolak sebelum koneksi. |
| 4 | Redirect ke private IP | `UT-03` | Membuktikan hop `302` ke `10.0.0.1` atau metadata domain ditolak sebelum hop-2. |
| 5 | Redirect ke non-allowlisted domain | `UT-04` | Membuktikan hop `302` ke domain luar allowlist ditolak oleh `EgressPolicyEngine`. |
| 6 | Redirect loop | `UT-05` | Membuktikan loop `A->B->A` & chain >= 4 hops berhenti tepat dengan `ERR_EGRESS_MAX_REDIRECTS`. |
| 7 | Proxy authentication failure | `IT-02` | Membuktikan penolakan koneksi tanpa auth valid (`407` / blackhole disconnect). |
| 8 | Cross-session token reuse | `IT-03` | Membuktikan Sesi B gagal memakai allowlist maupun authorization ticket milik Sesi A. |
| 9 | Local unauthorized process accessing proxy | `IT-04` | Membuktikan proses lokal eksternal tidak dapat mem-proxy traffic via port aplikasi. |
| 10 | Direct Chromium network fallback | `POC-01` | Membuktikan Chromium tidak dapat keluar langsung jika `protocol.handle("https")` gagal/terlewat. |
| 11 | HTTP Range quota bypass | `UT-06` | Membuktikan `206` multiple ranges & pergantian ETag/No-validator gagal melewati `25 MB` bucket URL. |
| 12 | Concurrent Range requests | `UT-07` | Membuktikan 8 request paralel tunduk pada atomic invariant `committed + reserved <= 150 MB`. |
| 13 | Compressed payload limit | `UT-08` | Membuktikan pembatalan stream sebelum `compressedEntityBodyBytes > 25 MB`. |
| 14 | Decompression bomb | `UT-09` | Membuktikan pembatalan streaming `zlib` saat `decompressedDecodedBytes > 25 MB`. |
| 15 | Wrong MIME type | `UT-10` | Membuktikan Lapis 2 `Content-Type` allowlist menolak JS/HTML/octet-stream. |
| 16 | JavaScript disguised as image | `UT-11` (+ `E2E-01`) | `UT-11` uji magic-bytes payload JS pada `.png`; `E2E-01` uji `<script src=".../a.png">` ditolak `resourceType`. |
| 17 | HTML disguised as CSS | `UT-12` | Membuktikan Lapis 3 signature check menolak `<!DOCTYPE html><script>` dalam `text/css`. |
| 18 | External SVG with script/event handlers | `UT-13` | Membuktikan SVG berisi `<script>`/`onload=` diblokir total (`ERR_EGRESS_EXTERNAL_SVG_BLOCKED`). |
| 19 | External SVG with `foreignObject` | `UT-14` | Membuktikan SVG berisi `<foreignObject>`/`<!ENTITY>` diblokir total (`ERR_EGRESS_EXTERNAL_SVG_BLOCKED`). |
| 20 | POST/PUT/DELETE request attempts | `UT-15` | Membuktikan seluruh method mutasi & `HEAD` ditolak sebelum upstream request. |
| 21 | `fetch_data` non-JSON response | `UT-16` | Membuktikan payload JS/HTML/binary GLB/invalid JSON pada `fetch_data` ditolak. |
| 22 | CORS `@font-face` | `POC-02` | Membuktikan `@font-face` dari `mf-asset://` ke `https://` berjalan di `electron@45.4.1` via PoC. |
| 23 | Video/audio Range playback | `POC-03` | Membuktikan seek `206` media `<video>`/`<audio>` berjalan & terhitung kuota di PoC. |
| 24 | Consent ledger tampering | `UT-17` | Membuktikan edit ledger, `.dpapi` hilang/korup, DPAPI off, & path pindah selalu `requires_reconfirmation`. |
| 25 | Imported `.mfproj` requiring reconfirmation | `IT-05` | Membuktikan `.mfproj` luar (baik ada maupun tidak ada `Zone.Identifier`) mewajibkan konfirmasi ulang. |
| 26 | Online Export blocked before 10D | `IT-06` | Membuktikan Render Export menolak komposisi online (`ONLINE_EXPORT_DEFERRED_TO_10D`). |

*(Catatan: `E2E-02` dan `E2E-03` melengkapi verifikasi isolation WebSocket/WebRTC/permissions serta regresi Sprint 1–9).*

---

## 22. Electron 45.4.1 PoC Requirements (Pre-Implementation Gate)

Wajib dijalankan sebagai eksperimen nyata di `electron@45.4.1` sebelum coding PR2/PR3:

1. **PoC Objective:** Memverifikasi kelayakan Kandidat Utama (`protocol.handle("https")` + `webRequest` Authorization Ticket + Blackhole `setProxy` Sink) terhadap `resourceType` binding, `@font-face` CORS, `<video>`/`<audio>` `206` Range, dan zero direct fallback pada `electron@45.4.1`.
2. **Test Environment:** Electron `45.4.1`, Windows OS, `WebContentsView` (`preview-poc`, `{ cache: false }`), halaman `mf-asset://`, Mock HTTPS Server + Blackhole TCP Listener lokal di `127.0.0.1`.
3. **Exact Test Cases:**
   - *PoC-Case 1 (`resourceType` & `Sec-Fetch-Dest` Trust Boundary):* Uji urutan deterministik `webRequest.onBeforeRequest` -> `protocol.handle("https")` pada `<script>`, CSS, font, image, video, dan `fetch()`; uji bahwa manipulasi extension `.png` pada `<script>` dan header manual `fetch` tidak bisa mengelabui tiket otoritatif.
   - *PoC-Case 2 (`POC-02` `@font-face` CORS):* Font WOFF2 dari mock HTTPS dimuat via CSS dari origin `mf-asset://`.
   - *PoC-Case 3 (`POC-03` `206` Range Media):* MP4 10 MB melalui `protocol.handle("https")` dengan scrub `video.currentTime = 3.0`.
   - *PoC-Case 4 (`POC-01` Blackhole & WS/DNS/Alt-Svc Bypass):* Verifikasi `wss://`, `dns-prefetch`, `Alt-Svc`, dan skenario `protocol.handle` dilewati tetap terblokir oleh `webRequest` + Blackhole `setProxy` dengan **nol** paket keluar langsung.
4. **Expected Pass/Fail & Blocking Impact:** PoC **LULUS** hanya jika PoC-Case 1–4 lulus 100%. Jika salah satu gagal, implementasi transport **DIBLOKIR TOTAL** dan wajib eskalasi ke PO (tidak boleh otomatis memakai MITM proxy fallback tanpa keputusan PO baru).

---

## 23. Implementation Breakdown (Post-PoC & PO Approval)

1. **Gate 0 — Electron 45.4.1 PoC (Mandatory Blocker):** Eksekusi PoC-Case 1–4 (`POC-01`..`POC-03`).
2. **PR1 — Contracts, IANA IP/CIDR Validator (sesuai keputusan PO atas `ipaddr.js`), & `EgressPolicyEngine`:** `UT-01`, `UT-02`, `UT-15`.
3. **PR2 — Gateway HTTPS, `PinnedDnsResolver`, Atomic `SessionQuotaLedger`, Stream Decompressor, Classifier, & Blackhole Sink:** `UT-03`..`UT-16`, `IT-01`, `IT-02`, `IT-04`.
4. **PR3 — Preview Session Hardening, Pre-Gate `webRequest`, Preflight Dual-Context, & Export Guard:** `IT-03`, `IT-06`, `E2E-01`, `E2E-02`.
5. **PR4 — `.mfproj` v2 Schema, DPAPI + HMAC Consent Ledger, & `Zone.Identifier` Signal:** `UT-17`, `IT-05`.
6. **PR5 — IPC (`studio:egress:*`) & Studio UI Consent / Quota Telemetry Panels.**
7. **PR6 — Full 29-Scenario Security Matrix & Sprint 1–9 Offline Regression (`E2E-03`).**

---

## 24. Open Blockers and PO Decisions Required

### 24.1 `OPEN BLOCKER / UNVERIFIED`

1. **`OPEN BLOCKER #1`:** Kemampuan `previewSession.protocol.handle("https", ...)` pada `electron@45.4.1` untuk streaming `206 Partial Content` `<video>`/`<audio>` dan CORS `@font-face` dari origin `mf-asset://` belum terbukti secara eksperimental (`POC-02`, `POC-03`).
2. **`OPEN BLOCKER #2`:** Urutan deterministik `webRequest.onBeforeRequest` -> `protocol.handle("https")`, korelasi tiket per `(sessionId, method, canonicalUrl)` pada request paralel, serta konsistensi header `Sec-Fetch-Dest` pada `electron@45.4.1` belum terbukti secara eksperimental (`PoC-Case 1`).
3. **`OPEN BLOCKER #3`:** Interaksi simultan `session.setProxy` Blackhole Sink + `protocol.handle("https")` pada `electron@45.4.1` (menjamin proxy blackhole membunuh direct fallback & `wss://` tanpa memutus `protocol.handle("https")`) belum terbukti (`POC-01`).
4. **`OPEN BLOCKER #4`:** *(Hanya relevan bila alternatif fallback pernah diajukan di masa depan)* Mekanisme `407` + `app.on('login')` per-sesi termasuk `webContents === null` belum teruji pada `electron@45.4.1`.
5. **`OPEN BLOCKER #5`:** Penambahan dependency validator IANA CIDR (`ipaddr.js`) belum disetujui dalam `package.json`.

### 24.2 `PO DECISION REQUIRED`

1. **Keputusan Dependency Validator IP (`ipaddr.js` + IANA Overlay vs Internal IANA Validator):** Memilih apakah tim diizinkan menambah `ipaddr.js` (versi ter-pin + audit lisensi MIT pada PR1) atau mewajibkan implementasi internal zero-dependency.
2. **Keputusan Cadangan Bila PoC `protocol.handle("https")` Gagal di `206` Media atau `@font-face` CORS:** Menentukan apakah 10A menangguhkan kategori terkait sambil menjaga `protocol.handle("https")` tanpa MITM CA, atau mengizinkan PoC baru untuk desain MITM proxy fallback.

---

## 25. Acceptance Criteria

1. Seluruh `PoC-Case 1`–`4` (`POC-01`..`POC-03`) lulus nyata di `electron@45.4.1` sebelum coding PR2 dimulai.
2. Seluruh 29 Test ID pada Matriks Bagian 21 (`UT-01`..`UT-17`, `IT-01`..`IT-06`, `POC-01`..`POC-03`, `E2E-01`..`E2E-03`) terbukti `PASS` pada implementasi final tanpa klaim palsu.
3. Invarian atomik `committedBytes + reservedBytes <= 157_286_400` (`150 MB`) serta batas `25 MB` bucket per `canonicalFinalUrl` (entity-body & decoded) terbukti di bawah beban paralel, Range attack, dan decompression bomb.
4. `resourceType` `webRequest` menjadi sumber otoritatif tunggal yang terverifikasi; SVG eksternal dan `fetch_data` non-GET/non-JSON terblokir 100%.
5. Consent Ledger terproteksi DPAPI + HMAC terpisah, bersikap *fail-closed* saat corrupt/tamper/DPAPI-unavailable/moved/external import, dengan threat boundary same-user/admin terdokumentasi jujur.
6. Online Export tetap terblokir (`ONLINE_EXPORT_DEFERRED_TO_10D`) hingga **Phase 10D**, dan seluruh regresi offline Sprint 1–9 tetap hijau.
