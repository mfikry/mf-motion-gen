# MF Motion Gen 2.0 — Sprint 10A Technical Design & Security Architecture
## Network Security & Passive Online Preview (Revision Round 6.4.1)

**Status:** **PO Decision Finalized — Kandidat D (`Offline-first`) + Option A (`Accept Residual DNS Risk`, 2026-12-03) + Worker Isolation Implemented & Verified (`2026-12-04`)** | Online Transport (`A/B/C`) Not Authorized | `PR1`–`PR6` Remain `BLOCKED`
**Target File:** `docs/sprint10/SPRINT10_PHASE10A_TECHNICAL_DESIGN.md`
**Phase Scope:** Sprint 10, Phase **10A** (**`Kandidat D — Offline-first`** per Keputusan PO 2026-12-02, **`Option A — Accept Residual DNS Risk`** per Keputusan PO 2026-12-03, serta **Otorisasi Implementasi & Verifikasi Worker Isolation + Penggantian Kriteria Blackhole Proxy** per Keputusan PO 2026-12-04; baseline *offline-first* Sprint 1–9 dipertahankan)
**Roadmap:** `10A (Deferred Online Preview / Offline Hardening + Option A Residual DNS) -> 10B -> 10C -> 10D` *(Online Export tetap `ONLINE_EXPORT_DEFERRED_TO_10D`)*  
**Target Runtime:** Windows Desktop (`electron@45.4.1`, `Chromium 156.0.8078.100`, `Node.js 24.22.3`, Chromium `WebContentsView`, React/TypeScript Studio UI)

> [!CAUTION]
> **Prinsip Kejujuran Teknis, Gate 0 Facts, & Keputusan Final PO (2026-12-02 & 2026-12-03):** Dokumen ini mempertahankan utuh seluruh **Fakta Teramati (dari audit kode, `electron.d.ts`, `undici-types/fetch.d.ts`, RFC 9110, dokumentasi resmi)** dan bukti eksekusi **Gate 0 PoC** terisolasi di `poc/sprint10-gate0/` (**`OPEN BLOCKER #1` = `FAIL`**, **`OPEN BLOCKER #2` = `PARTIALLY VERIFIED`**, **`OPEN BLOCKER #3` = `PARTIALLY VERIFIED`** dengan `"<-loopback>"`, serta **27 Test ID `UT`/`IT`/`E2E` berstatus `NOT RUN — DESIGN STAGE`**). Atas dasar temuan Gate 0 dan evaluasi di `docs/sprint10/SPRINT10_PHASE10A_PO_ARCHITECTURE_DECISION.md`, **PO telah memutuskan secara final: `Kandidat D — Defer Online Preview` (2026-12-02)**, lalu berdasarkan investigasi `task-9541` dan `task-9600`–`task-9641` menetapkan **`Option A — Accept Residual DNS Risk` (2026-12-03)**. Akibatnya: Passive Online Preview ditunda, workflow *offline-first* Sprint 1–9 dipertahankan, aset eksternal wajib dilokalisasi sebelum preview, kandidat transport online (**A, B/`Alt 2B`, dan C**) tidak disetujui, **`PR1`–`PR6` tetap `BLOCKED`**, `Online Export` tetap `ONLINE_EXPORT_DEFERRED_TO_10D`, **jaminan resmi Candidate D adalah `Zero HTTP/WS payload egress — bukan zero-DNS guarantee`**, dan **zero-DNS guarantee bukan acceptance requirement Sprint 10A**.

---

## 1. Executive Summary

Fase **Sprint 10A** awalnya mengevaluasi arsitektur keamanan jaringan untuk **Passive Online Preview** dalam `WebContentsView`. **Melalui keputusan resmi PO tanggal 2026-12-02 (`Kandidat D — Defer Online Preview`), arah Sprint 10A kini ditetapkan pada penundaan Passive Online Preview dan pemeliharaan workflow *offline-first* Sprint 1–9** (setiap aset eksternal wajib dilokalisasi melalui folder, ZIP, atau project package sebelum preview).

**Keputusan Final PO & Status Pasca-Gate 0 (`docs/sprint10/SPRINT10_PHASE10A_PO_ARCHITECTURE_DECISION.md`):**
- **Keputusan Dipilih:** **Kandidat D — Defer Online Preview** (`FINAL`). Kandidat A (Local Asset Broker), Kandidat B (`Alt 2B` Local HTTPS MITM Proxy), dan Kandidat C (Hybrid Transport) **tidak mendapat persetujuan implementasi maupun PoC**; `PR1`–`PR6` **tetap `BLOCKED`** (bukan `PASS` atau selesai) karena transport online tidak diotorisasi; `Online Export` tetap `ONLINE_EXPORT_DEFERRED_TO_10D`.
- **Rekonsiliasi Tindak Lanjut & Keputusan Option A (`2026-12-03`):** Verifikasi hardening & isolasi Candidate D (`task-9519`, `task-9523`, `task-9528`, `task-9541`, `task-9600`–`task-9641`) telah selesai dan membuktikan **Zero HTTP/WS payload egress** (`0` hits di seluruh sentinel HTTP/HTTPS/WS/WSS/loopback/LAN/`preconnect`) serta memverifikasi lockdown permission/device/WebRTC pada `PreviewContainerManager`. Sebaliknya, dynamic JS `<link rel="dns-prefetch">` tetap memicu *speculative DNS query* pada Electron `45.4.1`, seluruh 6 mitigasi per-sesi (`M1`–`M6`) gagal (`NOT VIABLE`), dan switch `--dns-prefetch-disable` tidak ada pada biner `electron.exe`. Melalui **Keputusan PO 2026-12-03 (`Option A — Accept Residual DNS Risk`)**, PO menerima risiko residu *speculative DNS prefetch* tersebut secara eksplisit (**zero-DNS guarantee bukan acceptance requirement Sprint 10A**; tidak ada otorisasi OS-level DNS containment, `A3`, `C2`, `--no-proxy-server`, atau fitur baru).

**Rekonsiliasi Gate 0 Runtime (`electron@45.4.1`, `Chromium 156.0.8078.100`, `Node.js 24.22.3`, Windows x64):** PoC eksperimental Gate 0 **telah dijalankan** menggunakan skrip & fixture terisolasi di `poc/sprint10-gate0/` (kode aplikasi produksi di `src/`, `package.json`, dan lockfile tidak diubah). Hasil aktual membuktikan: **(1) `PoC-Case 1` (`OPEN BLOCKER #1`) = `FAIL`** karena `webRequest.onBeforeSendHeaders` tidak pernah terpanggil (**`0` kali**) untuk request yang ditangani `protocol.handle("https")`, sehingga mekanisme injeksi/stripping/korelasi tiket tidak layak sebagaimana dirancang; **(2) `PoC-Case 2` (`POC-02`) = `PARTIALLY VERIFIED`** (WOFF + CSS eksternal ter-render, tetapi font tanpa `Access-Control-Allow-Origin` juga ikut dimuat sehingga penegakan CORS ketat belum terbukti); **(3) `PoC-Case 3` (`POC-03`) = `BASIC RANGE SEEK VERIFIED`** dengan keterbatasan ukuran fixture aktual **`407,954` bytes** (bukan `10 MB` sesuai §22); dan **(4) `PoC-Case 4` (`POC-01`) = `PARTIALLY VERIFIED`** (`proxyBypassRules: ""` membocorkan literal `127.0.0.1` HTTPS/WSS langsung ke sentinel TCP, sedangkan `proxyBypassRules: "<-loopback>"` memblokir jalur HTTPS/WSS/`sendBeacon` yang diuji, sementara `Alt-Svc` dan DNS prefetch level OS tetap parsial/belum terverifikasi). Sesuai keputusan PO, seluruh rencana transport online pasca-Gate 0 tersebut diarsipkan tanpa otorisasi PR1–PR6.

Revisi **Round 6.4.1** (putaran koreksi terarah desain sebelum hasil Gate 0 direkonsiliasikan) menyempurnakan pemisahan response body overrun (`ERR_EGRESS_CONTENT_LENGTH_MISMATCH` / `HTTP 502`) dari quota overflow (`HTTP 413`) serta memastikan finalisasi EOF pendek mentransisikan request ke `failed_incomplete_or_aborted` dengan penghentian pipeline dan pelepasan slot idempoten (`§12.2`, `§12.3.B.3`, `§20`, `UT-06`, `UT-08`).

Sebelumnya, revisi **Round 6.4** menutup dua celah desain terakhir pada stream lifecycle dan inisialisasi Range pertama:

1. **Siklus Hidup Lengkap EOF & Event Listener `http.IncomingMessage` (§12.3.B.3–4, `UT-08`):** Menetapkan per-request state flags (`terminalOutcome`, `cleanEofReceived`, `finalized`, `released`, `abortedByLatch`, `quotaAborted`, `streamError`) serta urutan pemasangan listener (`readable`, `end`, `error`, `close`) dalam paused pull-mode sebelum pembacaan pertama. Menegaskan bahwa `res.readableEnded` hanyalah kondisi observasi sekunder — event **`end`** adalah sinyal otoritatif clean EOF yang menjalankan **`finalizeStreamCleanly()`** idempoten (max `1x`) serta membedakan clean EOF pada batas tepat `25 MB`/`150 MB` dari premature `close`, `error`, maupun buffer overflow sisa.
2. **Inisialisasi Deterministik Respons Pertama HTTP `206` (§12.1, §12.2.A, §12.2.E Tabel E1–E2, §19, §20, `UT-06`):** Menetapkan alur atomik 10 langkah ketika `bucket.mode === "uninitialized" && bucket.validator === null` menerima HTTP `206` pertama dengan Strong `ETag` valid & `Content-Range` valid (`0 <= X <= Y < T <= 26_214_400`), perilaku konkurensi ketika dua `206` pertama berlomba menginisialisasi bucket yang sama di `runAtomicQuotaTransition()`, serta penolakan fail-closed pra-body (`HTTP 502`, tetap `uninitialized`, `0` byte diterima, `0` completed interval) untuk `206` pertama non-Strong (`none`, `Weak ETag`, `Last-Modified`).

*(Seluruh keputusan desain Round 6, 6.1, 6.2, dan 6.3 tetap dipertahankan utuh: bounded pull-drain loop `drainReadable()`, pre-mutation `fromUnreserved` proof, `effectiveAccept` & `actualOvershoot`, `ValidatorState` independen + `206` fail-closed tanpa Strong `ETag`, Node.js 22 `destroy()` idempoten, metrik jujur Option A vs `observedGatewayBufferedEntityBodyBytes`, CSP `worker-src 'none'` + `E2E-04`, Cancel-and-Account, zero-length `HTTP 200` tanpa `[0, -1]`, exact `.next.${txId}` DPAPI re-wrap vs two-step rotation, Single Global `EgressRequestTicketRegistry` + `IT-03A/03B/03C`, same-epoch vs post-rotation ledger rollback §17.3, dan pemisahan §24.1–§24.3).*

---

## 2. Scope and Non-Goals

### 2.1 In-Scope (Sprint 10A — **`Kandidat D: Defer Online Preview`**; Arsitektur Egress Online Diarsipkan/Tidak Diotorisasi)

> **Penegasan Status PO (2026-12-02):** Berdasarkan keputusan final PO **Kandidat D — Defer Online Preview**, seluruh komponen egress online (`EgressPolicyEngine`, `PinnedDnsResolver`, `SessionQuotaLedger`, `HTTPS Gateway`, & `Consent Ledger`) **ditunda dan TIDAK diotorisasi untuk implementasi PR1–PR6**. Ruang lingkup aktif Sprint 10A saat ini hanyalah:
> - Mempertahankan 100% workflow *offline-first* Sprint 1–9 (`mf-asset://`, Bundled Catalog, `./.mf-deps`, Local User Package, Render Queue, Export offline parity), di mana aset eksternal wajib dilokalisasi terlebih dahulu sebelum preview.
> - Hardening offline non-kontraktual Candidate D pada `PreviewContainerManager` (permission/device/WebRTC lockdown) dan verifikasi isolasi **Zero HTTP/WS payload egress — bukan zero-DNS guarantee** (`task-9519`–`task-9641`), dengan risiko residu *speculative DNS prefetch* dinamis diterima resmi oleh PO melalui **`Option A` (`2026-12-03`)** tanpa menambahkan `A3`, `C2`, `--no-proxy-server`, ataupun `--dns-prefetch-disable`.

*(Daftar desain egress online historis yang tidak diotorisasi di bawah ini dipertahankan sebagai referensi arsip Round 6.4.1)*:
- `EgressPolicyEngine` di Main Process dengan kebijakan *default-deny* per project dan per sesi preview *(ditunda — Kandidat D)*.
- **Evaluated Initial Candidate (`Runtime-Blocked at Gate 0` — Tidak Siap/Tidak Disetujui untuk PR1–PR3):** `previewSession.protocol.handle("https", ...)` + `webRequest` authoritative classification + Fail-Closed Blackhole `session.setProxy` Sink + `PinnedDnsResolver`.
- Validasi IP global routable unicast berbasis IANA IPv4 & IPv6 Special-Purpose Registries, single-lookup socket IP pinning, redirect kontrol `<= 3` hop, dan `15s` request timeout *(ditunda — Kandidat D)*.
- Penegakan kuota per file (`25 MB`) berbasis `(sessionId, scheme, canonicalHost, effectivePort, normalizedPathname)`, batas `compressedEntityBodyBytes` vs `decompressedDecodedBytes`, serta invarian atomik `committedBytes + reservedBytes <= 150 MB` *(ditunda — Kandidat D)*.
- Blokir total SVG eksternal di 10A, pembatasan `fetch_data` ke `HTTPS GET` JSON opt-in eksplisit, serta 3-layer classification (`webRequest` authoritative + strict MIME + magic bytes) *(ditunda — Kandidat D)*.
- Hardening `PreviewContainerManager` (permission lockdown, WebRTC non-proxied UDP disabled, cross-project teardown) *(relevan untuk hardening offline D setelah validasi PoC)*.
- Manifest `.mfproj` v2 (`v1 -> v2` migration) dan DPAPI-wrapped HMAC `Local Workstation Consent Ledger` *(ditunda — Kandidat D)*.
- Pemisahan keras Preview vs Export sehingga Online Export tetap terblokir hingga Phase 10D (`ONLINE_EXPORT_DEFERRED_TO_10D`).

### 2.2 Explicit Non-Goals (Dilarang di Sprint 10A)

- **Tidak ada Passive Online Preview maupun Egress HTTPS Online di Sprint 10A (`Keputusan PO: Kandidat D`):** Kandidat A, B (`Alt 2B`), dan C **tidak disetujui** untuk implementasi maupun PoC; seluruh aset eksternal wajib dilokalisasi via folder, ZIP, atau project package sebelum preview.
- **Bukan Dedicated Local Web Worker** -> **Phase 10B** (`worker-src 'none'` wajib di 10A).
- **Bukan Local Single-threaded WASM** (`25 MB` WASM limit dicadangkan sebagai konstanta PO) -> **Phase 10C**.
- **Bukan Online Asset Snapshot persisten maupun Online Video Export / Preview-Export Parity** -> **Phase 10D**.
- **Tidak mengizinkan** remote `<script>`, remote ES module `import("https://...")`, **`Worker` (`new Worker()`)**, `SharedWorker`, `ServiceWorker` (`navigator.serviceWorker.register()`), WASM Threads/`SharedArrayBuffer`, `WebSocket` (`ws:`/`wss:`), `WebRTC` data/media channel, `EventSource`, `navigator.sendBeacon`, `POST`/`PUT`/`PATCH`/`DELETE`/`HEAD` (`fetch_data`), maupun `GLB`/binary/Lottie non-JSON.
- **Tidak menyetujui** Alternatif 2B (MITM Local Authenticated Proxy / Kandidat B).
- **Tidak mengubah** perilaku maupun kontrak fitur offline Sprint 1–9 (`mf-asset://`, Bundled Catalog, On-Demand JS Resolver `./.mf-deps`, Local User Package, Dynamic Queue Capacity, Render Pipeline).

---

## 3. PO Decisions (Constraints Preserved & Open Boundary Decision)

| # | Keputusan PO | Penegakan & Status dalam Desain 10A |
|---|---|---|
| 1 | Remote arbitrary JavaScript tetap dilarang. | `script-src` offline-only (`mf-asset://` sesi aktif); request `script`, JS MIME, & JS magic pattern ditolak. |
| 2 | JS libraries hanya lewat Sprint 9 Bundled Catalog, On-Demand Resolver, atau Local User Package. | Egress 10A **tidak pernah** memuat JS eksternal; tetap via lokalisasi Sprint 9. |
| 3 | Exact host allowlist disimpan per project dalam `.mfproj`. | Manifest `.mfproj` v2 menyimpan `egressPolicy.allowlist` per project dengan exact host match (tanpa wildcard). |
| 4 | External SVG diblokir sepenuhnya. | URL `.svg`/`.svgz`, MIME `image/svg+xml`, dan magic prefix `<svg`/`<?xml` diblokir total (`ERR_EGRESS_EXTERNAL_SVG_BLOCKED`). |
| 5 | `fetch_data` hanya HTTPS GET JSON dengan explicit opt-in. | Hanya `HTTPS` + `GET` + JSON tervalidasi + opt-in eksplisit per host; non-GET, `HEAD`, body, WS, EventSource, sendBeacon, WebRTC, GLB, & binary ditolak. |
| 6 | Project eksternal wajib reconfirm consent, dan pemindahan path `.mfproj` lokal memicu satu kali reconfirmation. | Local Consent Ledger mengikat `(projectBindingId, canonicalMfprojPathSha256, policyDigestSha256)` via DPAPI-sealed HMAC. |
| 7 | Online Export harus menggunakan validated asset snapshot. | Ditegakkan pada **Phase 10D**. |
| 8 | `SharedWorker`, `Service Worker`, WASM Threads, dan `SharedArrayBuffer` tidak didukung. | Di **Phase 10A**, **seluruh** eksekusi worker (`Worker`, `SharedWorker`, dan `ServiceWorker`) diblokir via CSP **`worker-src 'none'`**, permission denial, & static analyzer (Dedicated Local Web Worker baru dibuka di **Phase 10B**), serta tanpa header COOP/COEP. |
| 9–13 | Batas resource:<br>- `25 MB` per online file (`26_214_400` bytes)<br>- `25 MB` per WASM file (`26_214_400` bytes)<br>- `150 MB` per session transferred entity-body (`157_286_400` bytes — *semantik exact menunggu `PO DECISION` §24.3 #6*)<br>- Timeout maksimum `15 detik` (`15_000 ms`)<br>- Maksimum `3` redirect hops | **`PO DECISION REQUIRED` (§24.3 #6 — Tidak memilih sepihak):** Pada batas `25 MB`/file & `150 MB`/sesi, **`0` bytes di atas plafon pernah dikirim ke `zlib`/Chromium**; PO memilih apakah plafon `150 MB` didefinisikan sebagai **Option A** (hard cap *accepted gateway-processed compressed entity-body bytes*, dengan overshoot buffer Node terpisah di `gatewayWireOvershootBytes`) atau **Option B** (*observable gateway-buffered entity-body bytes* `sessionTransferredBytes + gatewayWireOvershootBytes` yang terlihat di Node `IncomingMessage` buffer — bukan klaim mengukur byte tersembunyi di kernel TCP/transit). |
| 14 | Roadmap: **10A -> 10B -> 10C -> 10D** (`Network Security + Passive Online Preview` -> `Dedicated Local Web Worker` -> `Local Single-threaded WASM` -> `Online Asset Snapshot + Preview/Export Parity Gate`). | Pemisahan fase konsisten di seluruh dokumen. |
| 15 | Online Export tidak boleh dirilis sebelum 10D. | **`ONLINE_EXPORT_DEFERRED_TO_10D`** adalah roadmap/status marker Phase 10D (bukan kewajiban error code atau konstanta literal di `src/`); `{ context: "export" }` bukan kontrak API wajib (**PO Option B — Behavior-Based Acceptance `2026-12-04`**). Secara perilaku aktual, `RenderCoordinator.render()` menjalankan `validateCompositionPreflight()` sebelum membuat `RenderWorkerHost`, menolak referensi URL/font eksternal dengan `EXTERNAL_NETWORK_DISALLOWED` / `EXTERNAL_FONT_DISALLOWED` (`RenderPreflightError`), serta `EXPORT_RUNTIME_CSP_META` membatasi koneksi via `connect-src 'self'` & `worker-src 'none'`. |
| 16–20 | **Keputusan Final PO (2026-12-02): `Kandidat D — Defer Online Preview`.** Preferred Candidate awal (`protocol.handle("https")` + `webRequest` + Blackhole `session.setProxy`) dieksekusi di Gate 0 (`electron@45.4.1`) dengan hasil `OPEN BLOCKER #1 FAIL`, `#2` & `#3` `PARTIALLY VERIFIED`, `27` Test ID `UT`/`IT`/`E2E` tetap `NOT RUN — DESIGN STAGE`. **Kandidat A, B (`Alt 2B`), & C tidak disetujui implementasi maupun PoC**; **`PR1`–`PR6` tetap `BLOCKED`** (transport online tidak diotorisasi); `PoC-Next-5` khusus Kandidat D wajib sebelum hardening offline diklaim/diterapkan. | Dinyatakan eksplisit pada §1, §2, §6, §23, §24, §25, serta `SPRINT10_PHASE10A_PO_ARCHITECTURE_DECISION.md`. |
| 21–22 | **Keputusan Lanjutan & Otorisasi PO (`2026-12-04` — Kriteria Candidate D):**<br>1. **Worker Isolation (`RETAIN AS MANDATORY — IMPLEMENTED & VERIFIED PASS`):** `worker-src 'none'` diimplementasikan dan ditegakkan pada CSP Preview (`buildPreviewEntryCsp()`) maupun Export (`EXPORT_RUNTIME_CSP_META`) serta terverifikasi runtime melalui Preview **`E2E-04`** dan Export `chrome-headless-shell` (`tests/e2e/workerIsolationVerification.mjs`); AST dependency scanner bukan pengganti enforcement runtime.<br>2. **Blackhole Proxy (`REPLACE ACCEPTANCE CRITERION`):** Kewajiban `session.setProxy("<-loopback>")` (dari desain transport online sebelumnya) dihapus dari acceptance criteria Candidate D dan diganti dengan perilaku isolasi terverifikasi via **CSP, `webRequest` request blocking, serta pengujian loopback/LAN** (tanpa menyatakan `webRequest`+CSP setara secara teknis dengan blackhole proxy). *(Keputusan `Option A` 2026-12-03 tetap utuh).* | Tercatat pada `§5 (T16)`, `§21.D/E (E2E-04)`, `§23 #3`, `§24.1 #3`, `§25`, serta `SPRINT10A_CANDIDATE_D_FINAL_GATE_ASSESSMENT.md`. |

---

## 4. Existing Architecture Findings *(Historical Baseline Snapshot — Pre-Hardening)*

> [!NOTE]
> **Penanda Temporal (Historical Baseline vs Kondisi Terkini):** Audit di bawah ini merupakan **snapshot baseline historis pra-Gate 0 & pra-hardening Candidate D** (kondisi awal repositori sebelum implementasi hardening offline Candidate D), **bukan** kondisi akhir repositori. Status implementasi dan verifikasi terkini mengikuti bukti aktual pada **§23 #3 (`Status Verifikasi Hardening & Isolasi Candidate D`)**, **§25 #3** (serta rincian **§25 #3.a — `Permission, Device & WebRTC Lockdown`** di [SPRINT10A_CANDIDATE_D_FINAL_GATE_ASSESSMENT.md](file:///f:/PROJECT/MF%20Motion%20Gen/docs/sprint10/SPRINT10A_CANDIDATE_D_FINAL_GATE_ASSESSMENT.md)).

Berdasarkan audit awal file repositori pra-hardening & `node_modules/electron/electron.d.ts` (`electron@45.4.1`) + `node_modules/undici-types/fetch.d.ts`:

1. **Preview Isolation & Protocols (`previewContainerManager.ts`, `assetProtocolHandler.ts`, `assetProtocolCore.ts`):**
   - `session.fromPartition(\`preview-\${sessionId}\`, { cache: false })` + `WebContentsView` (`nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, `webSecurity: true`, `allowRunningInsecureContent: false`).
   - **Celah teramati — Historical Baseline Finding (Pre-Hardening):** belum memasang `setPermissionRequestHandler`, `setPermissionCheckHandler`, `setDevicePermissionHandler`, ataupun `setWebRTCIPHandlingPolicy`. *(Catatan temporal: temuan ini merepresentasikan kondisi awal sebelum implementasi hardening Candidate D, bukan kondisi akhir repositori; implementasi serta verifikasi permission, device, dan WebRTC lockdown terkini mengacu pada **§23 #3 — Status Verifikasi Hardening & Isolasi Candidate D**, **§25 #3 / §25 #3.a (`Permission, Device & WebRTC Lockdown`)**, dan `SPRINT10A_CANDIDATE_D_FINAL_GATE_ASSESSMENT.md`, bukan snapshot historis §4 ini).*
2. **Network Blocker (`networkPolicyManager.ts`, `shared/previewContracts.ts`):**
   - `onBeforeRequest` mencegat `["<all_urls>", "ws://*/*", "wss://*/*", "file://*/*", "ftp://*/*"]` dan menolak semua `http:`/`https:` (`SecurityViolationEvent`).
3. **Electron `45.4.1` Exact SDK Contracts (`electron.d.ts` & `undici-types/fetch.d.ts`):**
   - `OnBeforeRequestListenerDetails` (`electron.d.ts:23948-23973`): `id`, `url`, `method`, `webContentsId?`, `webContents?`, `frame?`, `initiatorOrigin?`, `resourceType` (`'mainFrame' | 'subFrame' | 'stylesheet' | 'script' | 'image' | 'font' | 'object' | 'xhr' | 'ping' | 'cspReport' | 'media' | 'webSocket' | 'other'`), `referrer`, `timestamp`, `uploadData`. **Tidak ada field `details.initiator`.**
   - `OnBeforeSendHeadersListenerDetails` (`electron.d.ts:23975-24001`): mewarisi `id`, `url`, `method`, `webContentsId?`, `frame?`, `initiatorOrigin?`, `resourceType`, plus `requestHeaders: Record<string, string>` dengan callback mutasi header.
   - `protocol.handle(scheme, handler)` (`electron.d.ts:10, 12299`): menerima `GlobalRequest = Request` (`undici-types/fetch.d.ts:159-172`) yang **hanya** memiliki `destination`, `headers`, `integrity`, `method`, `mode`, `redirect`, `referrer`, `referrerPolicy`, `url`, `keepalive`, `signal` — **TIDAK** memiliki `id`, `webContentsId`, `frame`, `initiatorOrigin`, maupun `resourceType`.
   - `safeStorage` (`electron.d.ts:12790-12879, 22563-22575`): menyediakan `isAsyncEncryptionAvailable(): Promise<boolean>`, `encryptStringAsync(plainText: string): Promise<Buffer>`, dan `decryptStringAsync(encrypted: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }>`. `setUsePlainTextEncryption` bersifat **no-op pada Windows dan macOS**.
4. **Dependency Workspace (`package.json`, `package-lock.json`):**
   - `ipaddr.js` **tidak** terpasang di `package.json`, `package-lock.json`, maupun `node_modules/`.

---

## 5. Threat Model

| # | Threat Vector | Skenario Eksploitasi | Severity | Kontrol Pertahanan Utama |
|---|---|---|---|---|
| T1–T3 | **SSRF Loopback / RFC1918 / ULA / CGNAT / Cloud Metadata** | URL/redirect/DNS mengarah ke `127.0.0.1`, `::1`, `0.0.0.0`, `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`, `fe80::/10`, `169.254.169.254`, `fd00:ec2::254`, atau `::ffff:0:0/96`. | **Critical** | Tolak IP literal & host lokal; validasi **seluruh** A & AAAA terhadap IANA global-unicast filter; port `443` saja. |
| T4 | **DNS Rebinding (TOCTOU)** | DNS mengembalikan IP publik TTL 0 lalu `127.0.0.1` pada lookup kedua. | **Critical** | Single `dns.lookup(all:true)` -> custom `lookup()` pada `https.request` ke pinned IP -> assert `socket.remoteAddress === pinned.address`. |
| T5–T6 | **Open Redirect / HTTP Downgrade** | `302` ke unlisted domain, IP privat, `http://`, atau loop >=4 hops. | **High** | `redirect: "manual"`, maks `3` hops, re-eval penuh tiap hop (`https://` + exact allowlist + DNS pin + shared `15s` timer). |
| T7–T8 | **MIME / Magic-Bytes Confusion & Context Spoofing** | `<script src="https://host/img.png">`, manipulasi header `Sec-Fetch-Dest` / `X-MF-Egress-Ticket`, payload JS/HTML/EXE/WASM berkedok `.png`/`.css`, SVG eksternal. | **Critical** | Authoritative `webRequest.resourceType` + 256-bit opaque `X-MF-Egress-Ticket` binding *(**FAILED** di Gate 0 `PoC-Case 1` / `OPEN BLOCKER #1` — butuh keputusan PO)* + strict MIME + magic bytes `<= 8 KB` + **blokir total SVG eksternal**. |
| T9–T10 | **HTTP Range Bypass, Query Splitting, Validator Rotation, Concurrent Race, & Bomb** | Multiple `206`, `?token=1..N`, ETag berubah, `Content-Range: */*`, `multipart/byteranges`, 8 request paralel, atau `gzip`/`br` bomb. | **High** | File bucket dikunci per `(sessionId, scheme, canonicalHost, effectivePort, normalizedPathname)`; atomic per-file reservation (`<= 25 MB` tanpa undercount parsial & cancel-and-account aman saat latch); **`HTTP 206` hanya diterima dengan Strong `ETag` identik** (tanpa validator/Weak/LM pada `206` ditolak fail-closed `HTTP 502`); one-way permanent `strict_cumulative_locked`; bounded pull-drain `sessionTransferredBytes <= 150 MB` (termasuk body `3xx`; userspace buffer overshoot dicatat di `gatewayWireOvershootBytes`); streaming decompression `<= 25 MB`/file. |
| T11–T14 | **Exfil (`POST`, WS, WebRTC), LAN Scan, Permission Escalation, Worker Bypass, Cross-Project Leak** | Non-GET `fetch_data`, `WebSocket`, `RTCPeerConnection`, `getUserMedia`, `new Worker()` / `SharedWorker` / `ServiceWorker`, atau leak antar project. | **High** | Blokir `ws:`/`wss:`, non-GET/non-JSON `fetch_data`, WebRTC UDP, `worker-src 'none'`, all permissions `false`, partisi unik + teardown penuh. |
| T15 | **Untrusted `.mfproj`, Ledger Tampering, Same-Epoch & Pair Rollback** | Edit `.mfproj` ZIP/JSON, mengembalikan ledger lama dalam epoch key sama pasca-revoke individual, atau mengembalikan pasangan lama `(dpapi, ledger)`. | **Critical** | Modifikasi & impor luar ditolak DPAPI + HMAC; rotasi key memblokir ledger lama (`PROTECTED`); **catatan jujur:** *same-epoch ledger-only rollback* (tanpa key rotation) dan *valid key+ledger pair rollback* **`NOT PROTECTED`** (`PO DECISION REQUIRED` §17.3 & §24.3). |
| T16 | **Proxy/Gateway Bypass *(Historical Online Transport Design)*** | `Alt-Svc`, `dns-prefetch`, atau kegagalan `protocol.handle("https")` pada desain transport online historis. | **Critical** *(untuk desain online historis)* | Strip `Alt-Svc` + Blackhole `session.setProxy` Sink dengan **`proxyBypassRules: "<-loopback>"`** wajib pada desain transport online historis *(Gate 0 `POC-01` = **PARTIALLY VERIFIED**; `Alt-Svc`/OS DNS tetap unresolved)*. **Penegasan Scope Candidate D (PO 2026-12-04):** T16 adalah threat/control untuk desain transport online historis; **Blackhole Proxy (`session.setProxy("<-loopback>")`) bukan acceptance requirement Candidate D**, dan kontrol offline Candidate D (`webRequest` + CSP) **tidak diklaim setara secara teknis** dengan blackhole proxy. |

---

## 6. Final Egress Transport Decision (**`PO Final Decision: Kandidat D — Defer Online Preview`**)

### 6.1 Keputusan Final & Arsip Evaluasi Kandidat Transport

- **Keputusan Resmi PO (2026-12-02):** **Kandidat D — Defer Online Preview**. Passive Online Preview ditunda, workflow *offline-first* Sprint 1–9 (`mf-asset://`) dipertahankan penuh, aset eksternal wajib dilokalisasi via folder/ZIP/project package sebelum preview, **`PR1`–`PR6` tetap `BLOCKED`** (transport online tidak diotorisasi), dan **Kandidat A, B (`Alt 2B`), & C tidak mendapat persetujuan implementasi maupun PoC**.
- **Evaluated Initial Candidate (Arsip Gate 0 — `BLOCKED`):** **`previewSession.protocol.handle("https", ...)`** + **`webRequest`** + **Fail-Closed Blackhole `session.setProxy` Sink**. Gagal pada Gate 0 `OPEN BLOCKER #1` (§6.2).
- **Alt 2A (Raw `CONNECT` Proxy):** **Ditolak permanen**.
- **Alt 2B / Kandidat B (Local HTTPS MITM Proxy via `setProxy` + Ephemeral CA + `setCertificateVerifyProc` + `app.on('login')`):** **Tetap TIDAK dipilih dan TIDAK disetujui PO**.

### 6.2 Status Runtime Gate 0 (`electron@45.4.1`, `Chromium 156.0.8078.100`, `Node.js 24.22.3`, Windows x64)

Gate 0 PoC telah dieksekusi melalui harness terisolasi di `poc/sprint10-gate0/` dengan status aktual tiap blocker sebagai berikut:

1. **`OPEN BLOCKER #1` — Request-Context Binding (`PoC-Case 1`): `FAIL`**  
   `webRequest.onBeforeSendHeaders` terpanggil **`0` kali** untuk seluruh request yang ditangani `session.protocol.handle("https")`. Akibatnya injeksi/stripping header tiket `X-MF-Egress-Ticket`, pemisahan concurrent identical-URL requests lintas `resourceType`, serta pembacaan `GlobalRequest.destination` / `Sec-Fetch-Dest` gagal membuktikan korelasi otoritatif pada runtime `electron@45.4.1` (§11, §22).
2. **`OPEN BLOCKER #2` — Streaming `206` Media & `@font-face` CORS (`POC-02`, `POC-03`): `PARTIALLY VERIFIED`**  
   Playback dan forward/backward seek HTTP `206 Partial Content` (`POC-03`) terverifikasi dasar pada fixture MP4 **`407,954` bytes** (bukan `10 MB` sebagaimana dipersyaratkan §22 #3). CSS eksternal dan WOFF (`POC-02`) berhasil dimuat dan dirender dari `mf-asset://`, **namun** font tanpa header `Access-Control-Allow-Origin` juga ikut termuat (`status: "loaded"`), sehingga penolakan CORS ketat belum terbukti.
3. **`OPEN BLOCKER #3` — Blackhole Fallback & Bypass Channels (`POC-01`, `PoC-Case 4`): `PARTIALLY VERIFIED` (Conditional on `proxyBypassRules: "<-loopback>"`)**  
   Dengan `proxyBypassRules: ""`, koneksi fallback `https://127.0.0.1` dan `wss://127.0.0.1` melewati Blackhole Sink secara langsung (`2` HTTPS hits + `2` WSS hits ke listener sentinel). Dengan **`proxyBypassRules: "<-loopback>"`**, seluruh jalur HTTPS unintercepted, `wss://` (domain & loopback), dan `navigator.sendBeacon` yang diuji diarahkan ke Blackhole Sink dan diputus (`0` sentinel hits); namun `Alt-Svc` dan DNS prefetch level OS tetap **partially/not verified**.

> [!IMPORTANT]
> **Dampak Keputusan PO (`Kandidat D` + `Option A`) atas Gatekeeping (§6.2 & §22):** Karena PO telah memilih **`Kandidat D — Defer Online Preview` (`2026-12-02`)**, **`PR1`–`PR6` tetap `BLOCKED`** tanpa persetujuan implementasi maupun PoC bagi Kandidat A, B (`Alt 2B`), atau C. Selain itu, investigasi lanjutan (`task-9541` & `task-9600`–`task-9641`) membuktikan bahwa Preview terisolasi mencapai **Zero HTTP/WS payload egress — bukan zero-DNS guarantee** karena dynamic JS `<link rel="dns-prefetch">` tetap memicu *speculative DNS query* dan tidak ada kontrol per-sesi/WebContents yang tersedia di Electron `45.4.1`. Pada **2026-12-03**, PO menetapkan **`Option A — Accept Residual DNS Risk`**: risiko residu tersebut diterima dan didokumentasikan secara eksplisit tanpa mensyaratkan *zero-DNS* pada Sprint 10A. *(Temuan Node.js `24.22.3`: `autoSelectFamily` memanggil custom `lookup` `https.request` dengan `{ all: true }`, dicatat sebagai referensi historis §9.2).*

---

## 7. `EgressPolicyEngine`

`EgressPolicyEngine` di Main Process menegakkan evaluasi *first-deny-wins*:
1. Normalisasi URL via WHATWG `new URL(rawUrl)`: wajib `https:`, tanpa userinfo, port hanya `""` / `"443"`, tolak IP literal, trailing dot, `..`, `localhost`, `*.local`, `*.internal`, `*.home.arpa`, single-label host.
2. Pencocokan **exact host match** terhadap allowlist aktif project (tanpa wildcard).
3. Cek `mode === "controlled_online_preview"` dan `consentStatus === "granted_active"`; jika tidak -> `DENY`.
4. Cek kategori otoritatif dari `webRequest` cocok dengan kategori yang diizinkan untuk host tersebut, dan untuk `fetch_data` wajib `method === "GET"` tanpa body.
5. Cek batas redirect `hopCount < 3` dan sisa budget pada `SessionQuotaLedger`.

---

## 8. Main-Owned Network Enforcement (`Historical Pre-Gate 0 Design — Runtime-Blocked`)

> [!WARNING]
> **Penanda Status Historis vs Runtime Gate 0:** Diagram dan alur berikut adalah **rancangan awal yang dievaluasi sebelum Gate 0** dan dipertahankan sebagai konteks arsitektur historis:
> 1. Alur korelasi tiket (`webRequest.onBeforeRequest -> webRequest.onBeforeSendHeaders -> protocol.handle("https")`) terbukti **gagal (`FAIL`)** pada runtime `electron@45.4.1` (`onBeforeSendHeaders` terpanggil **`0` kali** untuk request yang ditangani `protocol.handle("https")`, §11 & §22).
> 2. Rancangan pada diagram ini **tidak boleh dianggap sebagai implementasi yang telah disetujui atau siap digunakan** (`PR1`–`PR3` **BLOCKED**).
> 3. Perubahan atau penggantian arsitektur transport memerlukan **keputusan PO baru** (§24.3 #5).

```mermaid
flowchart TD
    RV["Preview WebContentsView (partition: preview-id)"] -->|"https:// request"| WREQ["1. webRequest.onBeforeRequest (Authoritative resourceType & context)"]
    RV -.->|"ws://, wss://, http://, ftp://, file://"| WBLK["webRequest Cancel Immediately"]
    RV -.->|"Any bypass escaping protocol.handle"| BH["session.setProxy -> 127.0.0.1 Blackhole Sink (Destroy TCP)"]
    WREQ -->|"Forbidden / other / missing / mismatch"| CANCEL["Cancel + SecurityViolationEvent"]
    WREQ -->|"Valid -> Store in Single Global EgressRequestTicketRegistry"| WSH["2. webRequest.onBeforeSendHeaders (Strip spoofed + Inject 256-bit X-MF-Egress-Ticket)"]
    WSH --> PH["3. Preferred Candidate: protocol.handle('https')"]
    PH -->|"Missing / Expired / Replay / sessionId Mismatch / Sec-Fetch-Dest Conflict"| R403["FAIL-CLOSED HTTP 403 ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT"]
    PH -->|"Atomic consume & strip X-MF-Egress-Ticket"| EPE["EgressPolicyEngine + Atomic Session & File Reservation"]
    EPE -->|"Deny"| R403
    EPE -->|"Allow"| DNS["PinnedDnsResolver (IANA Public Check + Single Lookup)"]
    DNS -->|"Valid Global IP"| TLS["Direct TCP to Pinned IP + Verify socket.remoteAddress + TLS SNI"]
    TLS --> REDIR{"3xx (<= 3 hops)?"}
    REDIR -->|"Yes"| DRN["Bounded Discard Drain of 3xx Body via debitTransferChunkAtomic() + Re-eval Target URL"]
    DRN -->|"Pass"| DNS
    DRN -->|"Fail / Quota"| REL["Release Unused Reservation + HTTP 403/413/502"]
    REDIR -->|"No (max hops / unsafe)"| REL
    REDIR -->|"200 / 206"| PIPE["Strict Numeric Parse + Optional 206 CL Check -> Bounded Pull-Read & Prefix Split (150MB Session / 25MB File) -> Stream zlib (25MB) -> 3-Layer Classifier"]
    PIPE -->|"Pass"| RESP["Stream Clean Decoded Response (nosniff, no-store, strip Set-Cookie/Alt-Svc)"]
    PIPE -->|"Fail / Quota / Conflict"| REL
```

*(TLS upstream menggunakan `minVersion: "TLSv1.2"`, `rejectUnauthorized: true`, SNI `canonicalHost`, dedicated non-global agent yang dihancurkan saat revoke/close. Header `Cookie`, `Authorization`, `Referer`, `X-MF-Egress-Ticket`, dan origin internal `mf-asset://` selalu dibersihkan sebelum dial eksternal).*

---

## 9. DNS / IP Validation & Dependency Audit

### 9.1 Audit Dependency IP Validator (`PO DECISION REQUIRED`)

Kebijakan mutlak: **Hanya alamat global routable public unicast** berdasarkan **IANA IPv4 Special-Purpose Address Registry** & **IANA IPv6 Special-Purpose Address Registry** yang diizinkan (memblokir `0.0.0.0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `224/4`, `240/4`, serta IPv6 `::/128`, `::1/128`, `::ffff:0:0/96`, `::/96`, `64:ff9b::/96`, `64:ff9b:1::/48`, `100::/64`, `2001::/32`, `2001:2::/48`, `2001:10::/28`, `2001:20::/28`, `2001:db8::/32`, `2002::/16`, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`).

**Hasil Audit Opsi Dependency (`ipaddr.js` vs Internal IANA Validator):**

| Aspek Audit | **Option A: `ipaddr.js` + Explicit IANA Overlay Denylist** | **Option B: Internal IANA Registry-Based Validator** |
|---|---|---|
| **Status Saat Ini di Repo** | **BELUM terpasang** di `package.json`, `package-lock.json`, atau `node_modules/`. **BELUM disetujui PO.** | Tidak menambah package pihak ketiga. |
| **Versi, Tanggal Rilis, Repo, Lisensi** | Versi stabil terbaru saat audit (`2026-12-02` via sumber web publik): **`2.5.0`** (published `2026-08-04`), repo resmi `github.com/whitequark/ipaddr.js`, lisensi **`MIT`**, **0 runtime dependencies**. *Catatan: Verifikasi registry npm tarball/SHA-256 lokal gagal offline (`403`) -> tetap **`UNVERIFIED`** sampai pra-PR1.* | Kode internal TypeScript di `src/main/security/`. |
| **Maintenance & Changelog Evidence** | Aktif terawat: `2.1.0` (`2023-05-23`), `2.2.0` (`2024-04-20`, RFC 7534/7535/7450/6666/5180, `isValidCIDR`), `2.4.0` (`2026-05-03`, RFC 9637/9602/8215/3879), `2.5.0` (`2026-08-04`, RFC 5952 compression & strict IPv6 `::` / >4 hex digits). | 100% dikelola tim internal; perlu pembaruan manual bila IANA menambah blok special-purpose baru. |
| **Security Advisories** | Core `ipaddr.js` berfungsi sebagai parser standar; namun riwayat CVE integrasi downstream (seperti kelas `CVE-2026-69257`) menunjukkan kerentanan **IPv4-mapped IPv6 bypass** apabila pemanggil lupa menormalisasi `isIPv4MappedAddress()`/`toIPv4Address()`. | Tidak punya CVE eksternal, tetapi seluruh risiko bug parsing IPv6 berada di kode internal. |
| **Parsing Capabilities (IPv4, IPv6, Mapped, Zone, Mixed, Special Ranges)** | Mendukung `ipaddr.parse()`, `.range()`, `.zoneId`, `.isIPv4MappedAddress()`, `.toIPv4Address()`, mixed IPv4-embedded IPv6, dan strict RFC 5952 validation di `2.5.0`. Namun `.range()` bawaan **tetap wajib dibungkus** oleh explicit IANA CIDR deny overlay + penolakan penuh `::ffff:0:0/96` & strip/tolak `zoneId` agar tidak bergantung semata-mata pada klasifikasi bawaan. | Rentan bug edge-case jika menulis parser kompresi `::`, mixed `::ffff:192.0.2.128`, octal/hex IPv4, dan zone index `%eth0` dari nol. |
| **Rekomendasi Teknis** | **DIREKOMENDASIKAN (`PO DECISION REQUIRED`):** Audit tarball `ipaddr.js@2.5.0` + bungkus dengan `IANA Special-Purpose CIDR Overlay` & normalisasi paksa `::ffff:0:0/96`. | Alternatif bila PO menolak penambahan dependency baru (mewajibkan test vector parser IPv6 menyeluruh). |

### 9.2 Single-Lookup DNS Pinning & Socket Verification

1. `dns.promises.lookup(canonicalHost, { all: true, verbatim: true })` wajib memastikan **100% seluruh** record `A` & `AAAA` lolos validator IANA global public (1 saja non-publik -> tolak seluruh hostname: `ERR_EGRESS_SSRF_NON_PUBLIC_IP`; tanpa pelonggaran validasi IPv4/IPv6).
2. `https.request` memakai custom `lookup` sesuai kontrak typings Node.js proyek (`net.LookupFunction`, `dns.LookupOptions`, `dns.LookupAddress` pada `@types/node/net.d.ts` & `dns.d.ts`) yang **tidak pernah melakukan second OS DNS lookup**, karena pada Node.js `24.22.3` (`electron@45.4.1`) `autoSelectFamily` memanggil `lookup` dengan `{ all: true }`:
   ```ts
   // Signature @types/node:
   // (hostname: string, options: dns.LookupOptions,
   //  callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void) => void
   lookup: (_host, options, cb) => {
     if (options?.all === true) {
       cb(null, [{ address: pinned.address, family: pinned.family }]);
       return;
     }
     cb(null, pinned.address, pinned.family);
   }
   ```
   - Saat `options.all === true`, callback mengembalikan array `dns.LookupAddress[]` (`[{ address: pinned.address, family: pinned.family }]`) berisi hasil DNS yang sudah lolos validasi IP global-public.
   - Saat `options.all !== true`, callback mengembalikan alamat scalar `(null, pinned.address, pinned.family)`.
3. Pada event `'connect'` socket TCP, verifikasi `socket.remoteAddress === pinned.address` (kanonik) dan lolos `isGlobalPublicIp()` — jika gagal, `socket.destroy()` (`ERR_EGRESS_SOCKET_PIN_MISMATCH`).
4. Redirect manual maksimal `3` hops dengan shared `15s` timer; tiap target `Location` melewati validasi kebijakan dan DNS pinning baru.

---

## 10. Proxy Authentication and Session Isolation (`Historical Pre-Gate 0 Proposal — Runtime-Blocked`)

1. **Rancangan Awal Evaluasi Pra-Gate 0 (Evaluated Initial Candidate — Blackhole Sink, Tanpa Proxy Auth):**
   - `PreviewContainerManager` mengisolasi tiap sesi pada partisi `session.fromPartition(\`preview-\${sessionId}\`, { cache: false })` tanpa membuka port HTTP forwarding proxy pada `127.0.0.1`.
   - `session.setProxy` menunjuk ke **Blackhole Sink (`127.0.0.1:<blackholePort>`)** yang tidak mengimplementasikan HTTP proxy authentication (`407`) dan tidak pernah melakukan forwarding ke upstream; ia langsung menghancurkan (`socket.destroy()`) setiap koneksi tak terduga (kebocoran Chromium maupun proses lokal OS lain). *(Catatan hasil Gate 0 `POC-01`: pada `electron@45.4.1`, `proxyBypassRules: ""` membocorkan literal `127.0.0.1`, sehingga `"<-loopback>"` wajib bila Blackhole digunakan; namun `Alt-Svc` dan OS DNS prefetch masih unresolved, dan secara keseluruhan kandidat awal ini tetap **BLOCKED** akibat kegagalan request-context ticket binding pada `PoC-Case 1` — tidak boleh dianggap sebagai implementasi siap pakai atau disetujui tanpa keputusan PO baru per §24.3 #5).*
   - Penonaktifan/teardown sesi membatalkan seluruh request in-flight, menghancurkan tiket & ledger sesi, dan memanggil `closeAllConnections()`, `clearStorageData()`, `clearCache()`, serta `clearAuthCache()`.
2. **Pemisahan Jelas dengan Alternative 2B (`CONDITIONAL / UNVERIFIED`):**
   - Mekanisme `407 Proxy Authentication Required` + `app.on('login')` per-port/per-sesi **hanya** bagian dari **Alternative 2B**, **TIDAK** dipakai oleh rancangan awal di atas, **belum teruji** pada `electron@45.4.1`, dan **TIDAK disetujui PO**.

---

## 11. Resource Classification Request-Context Binding (`Historical Proposal — FAILED Runtime Gate 0 PoC-Case 1`)

> [!CAUTION]
> **Runtime Disproof Notice (Gate 0 `PoC-Case 1` on `electron@45.4.1`):** Rancangan `onBeforeRequest -> onBeforeSendHeaders -> protocol.handle("https")` pada §11.2 dipertahankan di bawah ini sebagai **konteks desain historis**. Pengujian runtime Gate 0 membuktikan asumsi kritisnya **tidak terpenuhi**: `webRequest.onBeforeSendHeaders` terpanggil **`0` kali** untuk request yang ditangani `session.protocol.handle("https")`, sehingga korelasi tiket berbasis injeksi/stripping `onBeforeSendHeaders` **GAGAL (`OPEN BLOCKER #1`)**. Dokumen ini tidak merancang ulang skema korelasi alternatif; keputusan arsitektur pengganti menunggu keputusan PO (§24.3 #5).

### 11.1 Audit Field Aktual Electron `45.4.1` Antar Lifecycle

| Lifecycle Hook (SDK Target) | Field Aktual yang Tersedia | Field yang **TIDAK** Tersedia |
|---|---|---|
| **1. `webRequest.onBeforeRequest`** (`OnBeforeRequestListenerDetails`, `electron.d.ts:23948-23973`) | `id` (`number`), `url`, `method`, `webContentsId?`, `webContents?`, `frame?` (`WebFrameMain \| null`), `initiatorOrigin?`, `resourceType` (`stylesheet \| font \| image \| media \| xhr \| script \| mainFrame \| subFrame \| object \| ping \| cspReport \| webSocket \| other`), `referrer`, `timestamp`, `uploadData` | **`initiator`** *(tidak ada; hanya `initiatorOrigin`)* |
| **2. `webRequest.onBeforeSendHeaders`** (`OnBeforeSendHeadersListenerDetails`, `electron.d.ts:23975-24001`) | Sama seperti `onBeforeRequest` (`id`, `webContentsId?`, `frame?`, `initiatorOrigin?`, `resourceType`, `method`, `url`) + `requestHeaders: Record<string, string>` yang dapat dimutasi lewat callback | — |
| **3. `protocol.handle("https", handler)`** (`GlobalRequest = Request`, `electron.d.ts:10, 12299`, `undici-types/fetch.d.ts:159-172`) | `url`, `method`, `headers` (`Headers`), `referrer`, `destination`, `referrerPolicy`, `mode`, `redirect`, `integrity`, `keepalive`, `signal` | **`id` (`webRequest` request ID), `webContentsId`, `webContents`, `frame`, `resourceType`, `initiatorOrigin`** |

> [!WARNING]
> **Keterbatasan Arsitektur Electron `45.4.1` yang Teridentifikasi:** Karena `GlobalRequest` pada `protocol.handle("https")` **tidak membawa `details.id`, `webContentsId`, `frame`, maupun `resourceType`**, pencocokan semata berdasarkan `(sessionId, method, canonicalUrl)` + TTL atau urutan FIFO **TIDAK DAPAT** membedakan dua concurrent request ber-URL sama (misalnya `<img src="https://x.test/r">` paralel dengan `fetch("https://x.test/r")` atau frame berbeda) dan dinyatakan **TIDAK AMAN**.

### 11.2 Final Request Authorization Ticket Registry & `OPEN BLOCKER #1`

```mermaid
flowchart TD
    R1["webRequest.onBeforeRequest(details)"] --> CHK1{"1. webContentsId === activeView.id & top frame & initiatorOrigin & resourceType & method valid?"}
    CHK1 -->|"No / Missing metadata"| KILL1["CANCEL Request (cancel: true) + SecurityViolationEvent (NO ticket minted!)"]
    CHK1 -->|"Yes (All checks pass FIRST)"| MINT["2. Mint 256-bit Opaque Nonce & Store in Single Main EgressRequestTicketRegistry (byNonce + (sessionId, webRequestId))"]
    MINT --> R2["webRequest.onBeforeSendHeaders(details)"]
    R2 --> STRIP["Unconditionally Delete any Renderer-Supplied X-MF-Egress-Ticket Header (preserves Ticket A untouched!)"]
    STRIP --> HAS{"Lookup (sessionId, details.id) in Registry: unconsumed?"}
    HAS -->|"No"| CANCEL2["CANCEL Request"]
    HAS -->|"Yes"| INJ["Inject X-MF-Egress-Ticket = opaqueNonce (base64url)"]
    INJ --> PH["protocol.handle('https', GlobalRequest) bound to owningSessionId"]
    PH --> CONSUME{"Global byNonce lookup + Verify ticket.sessionId === owningSessionId + method + canonicalUrl + unconsumed + TTL?"}
    CONSUME -->|"Not found / sessionId mismatch / Replay / Expired"| DENY["FAIL-CLOSED HTTP 403 ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT (do NOT consume other session's ticket!)"]
    CONSUME -->|"All checks pass"| MARK["Atomic Single-Use Consume & Strip Header"]
    MARK --> SFD{"Sec-Fetch-Dest present AND contradicts registry resourceType?"}
    SFD -->|"Yes"| DENY
    SFD -->|"No"| L2L3["Run EgressPolicyEngine + DNS Pin + MIME + Magic Bytes <= 8 KB"]
```

**Arsitektur Registry Tunggal (`Single Main Process EgressRequestTicketRegistry`):**

Berbeda dengan definisi lama, Main Process memelihara **satu** `EgressRequestTicketRegistry` terpusat (tidak terfragmentasi antar sesi) dengan dua indeks:
- **Global Index `byNonce: Map<string, EgressRequestTicket>`:** Menyimpan seluruh tiket aktif, sehingga ketika handler Sesi B menerima token milik Sesi A (`IT-03B`), lookup `byNonce` menemukan record tiket tersebut dan memverifikasi **`ticket.sessionId === owningSessionId`** -> mendeteksi dan menolak secara eksplisit sebagai **`session_owner_mismatch`** (`HTTP 403 ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT`) **tanpa** menandai `ticketA.consumed = true`!
- **Session-Scoped Request Index `bySessionAndRequestId: Map<string, EgressRequestTicket>`** (composite key `` `${sessionId}:${webRequestId}` ``): Digunakan oleh `onBeforeSendHeaders`, `onCompleted`, dan `onErrorOccurred`.

```ts
export interface EgressRequestTicket {
  ticketNonce: string;      // 256-bit crypto.randomBytes(32) base64url opaque token
  sessionId: string;        // Exact owning preview session
  webRequestId: number;     // details.id from webRequest
  webContentsId: number;    // active preview WebContentsView id
  frameContext: {
    routingId: number;      // WebFrameMain.routingId
    processId: number;      // WebFrameMain.processId
    isMainFrame: boolean;
    frameOrigin: string;
  };
  method: string;
  canonicalUrl: string;
  resourceType: "stylesheet" | "font" | "image" | "media" | "xhr";
  initiatorOrigin: string;
  expiresAt: number;        // mintedAt + 5_000 ms
  consumed: boolean;
}
```

**Urutan Provisioning & Siklus Hidup Terpadu (Validation-Before-Mint — Tidak Ada Tiket Sebelum Konteks Lolos):**
1. Terima event `webRequest.onBeforeRequest(details)`.
2. Validasi `details.webContentsId === activeView.webContentsId` (wajib ada & cocok).
3. Validasi `details.frame` (wajib top frame preview `mf-asset://` aktif; `null`/subframe ditolak).
4. Validasi `details.initiatorOrigin` (`expectedPreviewOrigin` atau allowlist stylesheet origin).
5. Validasi authoritative `details.resourceType` (`stylesheet | font | image | media | xhr`; `script`, `other`, & missing ditolak).
6. Validasi `details.method` (hanya `GET` untuk `xhr` tanpa `uploadData`). *Seluruh langkah 2–6 wajib lulus SEBELUM langkah 7 — request gagal validasi tidak pernah menerima tiket.*
7. Mint cryptographically random opaque nonce `crypto.randomBytes(32).toString("base64url")`.
8. Simpan `EgressRequestTicket` (`consumed: false`) pada `EgressRequestTicketRegistry` (`byNonce` & `bySessionAndRequestId`).
9. Pada `onBeforeSendHeaders`: hapus paksa semua header `x-mf-egress-ticket` milik renderer (`strip-and-replace`), lalu lookup `(sessionId, details.id)` dan injeksikan `X-MF-Egress-Ticket: <ticket.ticketNonce>` yang sah milik request tersebut (`IT-03A`). *(Catatan pembersihan: `onErrorOccurred` & `onCompleted` menghapus tiket dari kedua indeks bila gagal/batal; TTL sweep menghapus tiket lewat `expiresAt`).*
10. Pada `protocol.handle("https")`: ekstrak & **strip** `X-MF-Egress-Ticket` seketika -> cari di global `byNonce` -> **verifikasi dulu** `ticket.sessionId === owningSessionId`, `ticket.method === request.method`, `ticket.canonicalUrl === canonicalRequestUrl`, `!ticket.consumed`, `Date.now() <= ticket.expiresAt` -> jika seluruhnya cocok, lakukan atomic `ticket.consumed = true` & hapus dari map -> jalankan crosscheck `Sec-Fetch-Dest`. Replay/mismatch/missing mengembalikan **`HTTP 403 ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT`** tanpa mengonsumsi tiket sah sesi lain (`IT-03B`). Redirect eksternal (`3xx <= 3` hops) berjalan internal pada `EgressHttpClient` dan **header `X-MF-Egress-Ticket` tidak pernah dikirim ke upstream**.

**Status `OPEN BLOCKER #1 — Request-Context Binding` (`PoC-Case 1`): `FAIL` (Runtime-Disproved di Gate 0 `electron@45.4.1` / `Chromium 156.0.8078.100`)**
- Hasil pengujian terisolasi (`poc/sprint10-gate0/main.mjs`) pada `sesA`:
  1. `webRequest.onBeforeRequest` **terpanggil** untuk seluruh request HTTPS yang diuji (`asset.css`, `img.png`, `/shared-resource`, `/spoof-check`; event `id: 2..6`, menyediakan `resourceType`, `initiatorOrigin`, `webContentsId`, dan `frame`).
  2. `webRequest.onBeforeSendHeaders` terpanggil **`0` kali** untuk seluruh request yang ditangani `session.protocol.handle("https")` — handler `protocol.handle("https")` dieksekusi langsung sesudah `onBeforeRequest`.
  3. Header tiket hasil injeksi Main (`X-MF-Egress-Ticket`) **tidak pernah ada** pada request sah (`receivedTicketHeader: null`), sedangkan `fetch(..., { headers: { "X-MF-Egress-Ticket": foreignSecret } })` dari renderer mengirim header spoof **tanpa ter-strip** langsung ke `GlobalRequest.headers` (`receivedTicketHeader: "rLVyt8oFy_rzMS1iAWHQZw"`, mengonsumsi tiket `webRequestId: 999999`, `foreignTicketStillUnconsumed: false`).
  4. `GlobalRequest.destination` bernilai string kosong `""` dan `Sec-Fetch-Dest` bernilai `null` (`globalHeaderNames` hanya berisi `["accept", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "user-agent"]`), sehingga keduanya tidak menyediakan klasifikasi otoritatif pada `protocol.handle("https")`.
  5. Isolasi antar-sesi pada `sesB.protocol.handle("https")` tetap menolak pemakaian tiket Sesi A (`ownerMismatch: true` -> `403 ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT`), namun korelasi tiket intra-sesi, strip-and-replace, dan disambiguasi concurrent identical-URL requests tidak terbukti. Sesuai stop rule §22 #1, korelasi yang diusulkan dinyatakan tidak layak sebagaimana dirancang dan implementasi **dihentikan** menunggu keputusan PO.

---

## 12. HTTP Range, Representation Identity, and Atomic Session Quotas

### 12.1 Single Source of Truth: File Bucket (`25 MB`), `ValidatorState`, & Session Quota (`150 MB`)

`SessionQuotaLedger` memisahkan secara tegas tiga aspek independen tanpa mencampurkan byte terkompresi dan hasil dekompresi:

1. **Canonical File Bucket (`25 MB` = `26_214_400` bytes), `FileBucketKey`, `ValidatorState`, & `FileBucketState`:**
   - **Definisi Kanonik `FileBucketKey`:** `(sessionId, scheme, canonicalHost, effectivePort, normalizedPathname)`. Karena `SessionQuotaLedger` juga diinstansiasi terisolasi **per preview session** (`partition: preview-${sessionId}`), `sessionId` terjamin secara struktural sekaligus eksplisit di dalam tuple kunci. **`?query` dan `#fragment` selalu dibuang** sehingga `?v=1` vs `?v=2` atau `?part=1` vs `?part=2` pada pathname yang sama berbagi satu bucket `25 MB`.
   - **Pemisahan Tegas `ValidatorState` vs `FileBucketAccountingMode`:**
     - `ValidatorState` menyimpan **histori identitas representasi** di sepanjang umur bucket — baik pada `strong_etag_deduplicated` **maupun** setelah memasuki `strict_cumulative_locked` — agar seluruh 18 transisi Tabel E2 tidak pernah kehilangan baseline pembanding:
       ```ts
       export type ValidatorKind = "none" | "strong_etag" | "weak_etag" | "last_modified";

       export interface ValidatorState {
         kind: ValidatorKind;
         value: string | null;            // normalized Strong/Weak ETag or Last-Modified header; null iff kind === "none"
         knownTotalLength: number | null; // known complete length T (from Content-Range T or 200 Content-Length/EOF); null before EOF on 200 no-CL
       }
       ```
     - **Lifecycle `ValidatorState`, Inisialisasi Pertama HTTP `206`, & Integritas Byte:**
       - **Bucket Baru (`mode === "uninitialized"`, `validator === null`) Saat Respons Pertama `HTTP 206`:** Respons `HTTP 206` pertama dengan `Strong ETag` valid & `Content-Range` tervalidasi (`0 <= X <= Y < T <= 26_214_400`, serta `Content-Length === Y - X + 1` bila hadir) menginisialisasi baseline secara atomik di `runAtomicQuotaTransition()` menjadi `mode = "strong_etag_deduplicated"` dan `validator = { kind: "strong_etag", value: responseStrongEtag, knownTotalLength: T }` sebelum byte body apa pun dikonsumsi (**§12.2.A.11**). Sebaliknya, respons `206` pertama dengan non-Strong validator (`none`, `Weak ETag`, atau `Last-Modified` only) **ditolak fail-closed pra-body (`ERR_EGRESS_REPRESENTATION_CONFLICT`, `HTTP 502`)** dengan **`0` byte diterima**, `0` completed interval, dan **bucket tetap `mode = "uninitialized"` & `validator = null`** (menghindari pencemaran state baseline oleh metadata yang ditolak; request `206` non-Strong berikutnya tetap ditolak fail-closed, sedangkan `HTTP 200` non-Strong akan langsung mengunci ke `strict_cumulative_locked`).
       - **Lifecycle Pasca-Inisialisasi & di Mode `strict_cumulative_locked`:** Ketika bucket terkunci di `strict_cumulative_locked` (baik sejak respons `200` pertama maupun pasca-latch `HTTP 200`), **`bucket.validator` TIDAK dihapus dan tetap dipertahankan serta diperbarui atomik pada setiap `HTTP 200` yang diterima** (`ACCEPT_STRICT_CUMULATIVE` hingga `<= 25 MB`, kecuali bila panjang `L` berkonflik dengan `knownTotalLength` saat Strong `ETag` sama). Untuk **`HTTP 206` Partial Content**, penyambungan rentang byte memerlukan jaminan identitas representasi **Strong `ETag` (`kind === "strong_etag"`)**:
       - `ValidatorState.kind === "none"` (`no-validator`): **DITOLAK FAIL-CLOSED (`ERR_EGRESS_REPRESENTATION_CONFLICT`, `HTTP 502`)** pada seluruh `HTTP 206` — ketiadaan validator **tidak pernah** dianggap sebagai kecocokan identitas byte meskipun `completeLength = T` bernilai sama.
       - `Weak ETag` (`W/"..."`) & `Last-Modified`: Evaluasi berdasarkan **RFC 9110 §8.8.3 & §13.1.5** — Weak `ETag` hanya menyatakan kesetaraan semantik (bukan byte-per-byte), sedangkan `Last-Modified` memiliki resolusi `1` detik sehingga origin dapat mengubah konten dalam detik yang sama tanpa mengubah header; menggabungkan potongan `206` tanpa Strong `ETag` berisiko menghasilkan *representation splicing corruption* pada media/binary. Oleh sebab itu, desain dasar Round 6.3 memilih **fail-closed `REJECT_REPRESENTATION_CONFLICT` (`HTTP 502`) untuk `HTTP 206` dengan `Weak ETag`, `Last-Modified`, maupun `none`** *(hanya `HTTP 200` penuh yang diterima via `ACCEPT_STRICT_CUMULATIVE` `<= 25 MB` saat validator tersebut dipakai; pengecualian jika PO secara eksplisit menyetujui residual risk pada §24.3 #7).*
       - Hanya `bucket.validator.kind === "strong_etag"` dengan `(kind, value)` identik dan `T === knownTotalLength` (atau mengepin `knownTotalLength = T` selama `maxObservedBytes <= T` jika sebelumnya `null`) yang diizinkan pada `HTTP 206` — jika masih di `strong_etag_deduplicated` menghasilkan `ACCEPT_AND_DEDUPLICATE`, sedangkan bila sudah di `strict_cumulative_locked` menghasilkan **`ACCEPT_STRICT_CUMULATIVE` tanpa pernah mengaktifkan kembali deduplikasi**!
   - **Data Model `FileBucketState`:**
     - `mode: "uninitialized" | "strong_etag_deduplicated" | "strict_cumulative_locked"`
     - `validator: ValidatorState | null` *(histori validator independen dari `mode`, selalu terjaga di kedua mode!)*
     - `zeroLengthCompleted: boolean` *(`true` hanya bila representasi `strong_etag_deduplicated` selesai bersih dengan `validator.knownTotalLength === 0`, tanpa pernah membuat interval `[0, -1]`)*
     - `completedIntervals: Array<[number, number]>` *(interval `[start, end]` inklusif dengan `end >= start >= 0` pada `strong_etag_deduplicated`)*
     - `observedPartialIntervals: Array<[number, number]>` *(byte aktual yang sudah diterima dari `206`/`200` sebelum selesai/abort pada `strong_etag_deduplicated`)*
     - `inFlightFileReservations: Map<string, [number, number]>` *(reservasi interval paralel pada `strong_etag_deduplicated` sebelum EOF)*
     - `strictCumulativeCommittedBytes: number` *(total seluruh entity-body diterima pada `strict_cumulative_locked`, termasuk byte parsial gagal/abort)*
     - `strictInFlightScalarReserve: Map<string, number>` *(reservasi skalar paralel aktif untuk `200` tanpa `Content-Length` pada `strong_etag_deduplicated` dan seluruh request aktif pada `strict_cumulative_locked`)*
   - **Formula `projectedFileFootprint` (Dievaluasi Sinkron di `runAtomicQuotaTransition()`):**
     - **Pada `strong_etag_deduplicated`:**
       `projectedFileFootprint = unionLength(completedIntervals ∪ observedPartialIntervals ∪ inFlightRangeValues) + sum(strictInFlightScalarReserve.values()) <= 26_214_400`.
     - **Pada `strict_cumulative_locked`:**
       `projectedFileFootprint = strictCumulativeCommittedBytes + sum(strictInFlightScalarReserve.values()) <= 26_214_400`.
   - **Invariant Tanpa Undercount & Protokol Cancel-and-Account Latch Under Concurrency (Node.js 22):**
     - Seluruh mutasi state `FileBucketState` hanya terjadi secara sinkron di dalam `runAtomicQuotaTransition()`.
     - Saat stream `206` `[0, 9_999_999]` putus setelah menerima `4_000_000` byte, setiap slice `effectiveAccept` sudah dicatat inkremental sebagai `[0, 3_999_999]` di `observedPartialIntervals` (bila `strong_etag_deduplicated`) atau `+4_000_000` di `strictCumulativeCommittedBytes` (bila `strict_cumulative_locked`), dan **tidak pernah** masuk `completedIntervals`.
     - **Protokol Cancel-and-Account Ketika Permanent Latch Terjadi Di Bawah Konkurensi:** Jika Request B (`HTTP 200` validator berubah/downgrade) memicu latch `strong_etag_deduplicated -> strict_cumulative_locked` ketika Request A (`Strong ETag A`) masih aktif:
       1. Untuk setiap request lain `req` yang aktif pada bucket ini (selain pemicu Request B): tandai `req.abortedByLatch = true` (gerbang sinkron pertama di callback `'readable'`, sehingga `0` byte lanjutan diproses/diteruskan), pertahankan seluruh byte yang sudah diterimanya di `observedPartialIntervals` (`0` bytes hilang), hapus seluruh sisa reservasi yang belum terpakai dari `inFlightFileReservations` / `strictInFlightScalarReserve` serta sisa `req.reservedRemaining` dari `session.reservedBytes` secara idempoten (`releaseSlot(req.id)`), lalu panggil helper Node.js 22 **`destroyRequestTransport(req, new EgressConflictError("ERR_EGRESS_REPRESENTATION_CONFLICT"))`** yang memanggil **`req.upstreamReq.destroy(err)`**, **`req.responseStream?.destroy()`**, dan **`req.upstreamSocket?.destroy()`** *(TIDAK memakai deprecated `req.abort()`).* Event lanjutan `error` dan `close` serta blok `finally` pada `req` memeriksa `if (req.released) return;` di dalam `runAtomicQuotaTransition()` sehingga **mustahil** terjadi double-release reservasi maupun rollback byte diterima!
       2. Bekukan histori deduplikasi sekali dan selamanya: `strictCumulativeCommittedBytes = unionLength(completedIntervals ∪ observedPartialIntervals)` (tanpa `Math.max()`, tanpa pengurangan). Kosongkan artefak dedup (`completedIntervals = []`, `observedPartialIntervals = []`, `inFlightFileReservations.clear()`, `zeroLengthCompleted = false`), kunci permanen `mode = "strict_cumulative_locked"`, dan **perbarui `bucket.validator` ke `ValidatorState` baru milik Request B** (`{ kind, value, knownTotalLength }`).
       3. Masukkan reservasi Request B ke `strictInFlightScalarReserve.set(reqB.id, reqBReserve)` dan uji `projectedFileFootprint <= 26_214_400`. Bila `strictCumulativeCommittedBytes + reqBReserve > 26_214_400`, tolak Request B BEFORE reading its body (`ERR_EGRESS_FILE_QUOTA_EXCEEDED`, `HTTP 413`) dan hapus `reqB.id` dari `strictInFlightScalarReserve`, sambil **tetap menjaga permanen** `mode = "strict_cumulative_locked"`, `strictCumulativeCommittedBytes`, dan `bucket.validator` milik B.
       4. Request C baru tidak dapat memakai sisa reservasi Request A, tidak dapat memulihkan deduplikasi, dan wajib lulus `strictCumulativeCommittedBytes + sum(strictInFlightScalarReserve.values()) + reqCReserve <= 26_214_400`.
2. **Session Quota (`150 MB` = `157_286_400` bytes — `sessionTransferredBytes` & `PO DECISION REQUIRED` §24.3 #6):**
   - **Realitas Teknis & Cakupan `gatewayWireOvershootBytes` (Observable Userspace Boundary):** Di userspace JavaScript (`http.IncomingMessage`), bounded pull-drain (`res.read(...)`) memastikan **0 bytes di atas `25 MB`/file atau `150 MB`/sesi** pernah dikirim ke `zlibStream` atau Chromium. **`gatewayWireOvershootBytes` HANYA mengukur** excess entity-body bytes yang **sudah tersingkap ke buffer userspace Node.js `http.IncomingMessage`** pada saat pemutusan kuota (`chunk.length - effectiveAccept` maupun `res.readableLength` pada cabang zero-budget) sebelum `destroy()` dieksekusi. Byte yang masih berada di OS kernel TCP receive buffer atau masih dalam perjalanan (*in-transit on the wire*) dan belum diserahkan ke Node.js userspace stream **TIDAK dapat dilihat ataupun dijumlahkan** oleh formula userspace.
   - **Dua Opsi Semantik untuk Keputusan PO (`§24.3 #6` — Tanpa Memilih Sepihak):**
     - **Option A (`Accepted Gateway Pipeline Hard Cap + Separate Observable Overshoot Telemetry`):** `sessionTransferredBytes` (`<= 157_286_400`) mengukur **accepted gateway-processed compressed entity-body bytes** yang dikonsumsi lewat `effectiveAccept`, sedangkan excess buffered bytes yang teramati pada Node `IncomingMessage` di titik cut-off dicatat terpisah pada **`gatewayWireOvershootBytes`** (tidak termasuk cap `150 MB`; `0` bytes diteruskan ke `zlib`/Chromium).
     - **Option B (`Observable Gateway-Buffered Entity-Body Bytes`):** Batas PO `150 MB` dievaluasi terhadap **`observedGatewayBufferedEntityBodyBytes = sessionTransferredBytes + gatewayWireOvershootBytes`** (total byte compressed entity-body teramati pada gateway pipeline ditambah sisa buffer `IncomingMessage` saat cut-off); *dengan batasan transparan:* formula ini **tidak mengklaim** menghitung total seluruh byte yang pernah tiba di perangkat/NIC atau OS kernel TCP receive buffer sebelum diserahkan ke Node.js userspace.
   - Di bawah **kedua opsi**, seluruh byte diterima hingga `effectiveAccept` tidak pernah di-rollback pada abort/timeout/overflow (`committedBytes + reservedBytes <= 157_286_400` untuk saldo pipeline aktif) dan deduplikasi tidak berlaku pada kuota sesi.

### 12.2 HTTP `206 Partial Content`, HTTP `200`, Redirect, dan Transisi Validator (18 Kasus Definitif)

#### A. 11 Aturan Kanonik HTTP `206 Partial Content` (RFC 9110 & Inisialisasi Bucket Baru)

1. `Content-Range` single-part wajib tersedia; jika tidak ada atau formatnya tidak valid -> tolak sebelum membaca body (`ERR_EGRESS_INVALID_CONTENT_RANGE`, `HTTP 502`).
2. **Strict Numeric Parsing:** Header `Content-Range` wajib persis memenuhi pola `^bytes (0|[1-9][0-9]*)-(0|[1-9][0-9]*)/(0|[1-9][0-9]*)$`, dan `Content-Length` (bila hadir) wajib memenuhi `^(0|[1-9][0-9]*)$` dengan maks `<= 15` digit (zero leading-zero, zero negatif, zero desimal, zero notasi saintifik `1e5`, zero overflow/precision loss). Validasi `0 <= X <= Y < T <= 26_214_400` wajib lulus **sebelum** menghitung `expectedRangeBodyBytes = Y - X + 1` atau menyentuh ledger kuota.
3. **`Content-Length` Bersifat Opsional pada HTTP `206`:**
   - **Jika tersedia:** wajib persis sama dengan `expectedRangeBodyBytes` (`Content-Length !== expectedRangeBodyBytes` -> tolak sebelum baca body, `ERR_EGRESS_INVALID_CONTENT_RANGE`, `HTTP 502`).
   - **Jika tidak tersedia:** gunakan **`expectedRangeBodyBytes = Y - X + 1`** sebagai expected body length untuk header-phase expansion, per-file reservation, chunk debit bound, dan EOF verification.
4. `bucket.validator.knownTotalLength` berasal **eksklusif** dari `completeLength = T` pada `Content-Range` (pada `206`) atau `Content-Length`/EOF bersih pada `200`, **bukan** dari header `Content-Length` pada `206`.
5. Actual entity-body bytes (`compressedEntityBodyBytes`) hingga event **`end`** (clean EOF) **wajib tepat sama dengan `expectedRangeBodyBytes`**.
6. Stream berakhir sebelum event `end` atau pada `end` dengan `actualBytes < expectedRangeBodyBytes` -> **incomplete response** (stream error / premature close / short EOF; transisikan `terminalOutcome = "failed_incomplete_or_aborted"`, `finalized = true`, hentikan pipeline aktif, pertahankan seluruh `effectiveAccept` di `sessionTransferredBytes` dan `observedPartialIntervals` / `strictCumulativeCommittedBytes`, **jangan** pindahkan ke `completedIntervals`, dan panggil `releaseSlot()` `1x` idempoten agar request tidak pernah tertinggal `active`).
7. Stream mengirim `actualBytes > expectedRangeBodyBytes` (`responseExpectedRemainingBound()` terlampaui pada `206`) -> **invalid response body overrun** (`ERR_EGRESS_CONTENT_LENGTH_MISMATCH`, **`HTTP 502 Bad Gateway` — TIDAK BOLEH diklasifikasikan sebagai `ERR_EGRESS_FILE_QUOTA_EXCEEDED` / `HTTP 413`**): pertahankan `effectiveAccept` yang sudah diterima (`<= expectedRangeBodyBytes`), catat excess buffered bytes di `gatewayWireOvershootBytes`, teruskan **`0` byte berlebih** ke `zlibStream`/Chromium, jalankan `destroyRequestTransport()`, dan lepaskan slot idempoten.
8. **Strong `ETag` identik DAN `completeLength = T` identik** pada `bucket.mode === "strong_etag_deduplicated"` memungkinkan deduplikasi interval `completedIntervals` & `observedPartialIntervals`; bila `bucket.mode === "strict_cumulative_locked"` dan `bucket.validator.kind === "strong_etag"` identik (`T` cocok), `206` diterima dengan `ACCEPT_STRICT_CUMULATIVE` (tanpa deduplikasi).
9. **Fail-Closed `206` Validator Requirement:** Selain inisialisasi sah pada butir #11, setiap `HTTP 206` **wajib** memiliki `ValidatorState.kind === "strong_etag"` yang cocok persis (`value` & `T === knownTotalLength`); perubahan validator/`T`, ketiadaan data pembanding, maupun `ValidatorState.kind` berupa `none`, `weak_etag`, atau `last_modified` pada `206` -> **fail-closed `ERR_EGRESS_REPRESENTATION_CONFLICT` (`HTTP 502`)**.
10. Perbedaan `Content-Length` antar dua permintaan `206` yang sah (mis. `1000` vs `2000`) **bukan** representation conflict selama masing-masing sama dengan `expectedRangeBodyBytes`-nya.
11. **Inisialisasi Atomik Respons Pertama `HTTP 206` (`bucket.mode === "uninitialized"` & `bucket.validator === null` — Kandidat Direkomendasikan untuk Media/Seek):**
    - **Alur 10 Langkah Atomik (`runAtomicQuotaTransition()` saat menerima header `HTTP 206` pertama):**
      1. Validasi `Content-Range` single-part (tolak `multipart/byteranges` / absent -> `HTTP 502`).
      2. Strict numeric parse `X`, `Y`, `T`.
      3. Verifikasi `0 <= X <= Y < T <= 26_214_400` (`expectedRangeBodyBytes = Y - X + 1`).
      4. Bila `Content-Length` tersedia, strict-parse & pastikan `Content-Length === Y - X + 1`.
      5. **Wajibkan `Strong ETag` valid** *(bukan `Weak ETag`, bukan `Last-Modified`-only, bukan `none`)*.
      6. Inisialisasi `FileBucketState` secara sinkron atomik: `bucket.mode = "strong_etag_deduplicated"`, `bucket.validator = { kind: "strong_etag", value: responseStrongEtag, knownTotalLength: T }`, `bucket.zeroLengthCompleted = false`.
      7. Buat/perbarui reservasi range `[X, Y]` pada `bucket.inFlightFileReservations.set(req.id, [X, Y])`, uji `projectedFileFootprint <= 26_214_400` & header-phase expansion kuota sesi `150 MB`.
      8. Pasang ke-4 stream lifecycle listener (`readable`, `end`, `error`, `close`) dalam paused mode — **konsumsi body baru diizinkan setelah langkah 1–7 lulus seluruhnya**.
      9. Debit setiap slice `effectiveAccept` secara bertahap pada `observedPartialIntervals` & `committedBytes`.
      10. Pindahkan `[X, Y]` dari `inFlightFileReservations` ke `completedIntervals` **hanya** setelah event **`end`** (`finalizeStreamCleanly`) berhasil dan `actualBytes === expectedRangeBodyBytes` terbukti penuh; bila abort/error sebelum EOF, byte parsial tetap di `observedPartialIntervals` tanpa masuk `completedIntervals`.
    - **Konkurensi Dua Respons `206` Pertama Secara Bersamaan:** Karena langkah 1–7 berjalan sinkron non-interleaving di dalam satu `runAtomicQuotaTransition()` (plus pre-socket reservation `acquireReservation`), respons valid pertama yang tiba melakukan inisialisasi baseline atomik (`mode = "strong_etag_deduplicated"`, `validator = Strong ETag 1, T1`); respons paralel kedua yang menyusul masuk mendapati `bucket.mode !== "uninitialized"` sehingga wajib membandingkan `Strong ETag === bucket.validator.value` & `T === bucket.validator.knownTotalLength` serta `projectedFileFootprint <= 26_214_400` — setiap ketidakcocokan ditolak fail-closed (`ERR_EGRESS_REPRESENTATION_CONFLICT`, `HTTP 502`) + `destroyRequestTransport()` **sebelum 1 byte body dibaca**.
    - **Respons `206` Pertama Dengan Non-Strong Validator (`none` / `Weak ETag` / hanya `Last-Modified`):** Ditolak fail-closed pra-body (`ERR_EGRESS_REPRESENTATION_CONFLICT`, `HTTP 502`, `destroyRequestTransport()`). Menghasilkan **`0` byte diterima**, `0` completed/partial interval, dan **bucket tetap pada `bucket.mode === "uninitialized"` & `bucket.validator === null`** (tidak mengunci baseline yang ditolak; request `206` non-Strong lanjutan juga ditolak, sementara `HTTP 200` non-Strong mengunci permanen ke `strict_cumulative_locked`).

#### B. Aturan Definitif HTTP `200` Tanpa `Content-Length` & Zero-Length Representation (`actualLen === 0`)

`ValidatorState.knownTotalLength` (`<= 26_214_400`, yang dipakai sebagai target deduplikasi hanya pada `strong_etag_deduplicated`) **tidak pernah mengaktifkan deduplikasi di luar `bucket.mode === "strong_etag_deduplicated"`**. Bucket **tanpa** Strong `ETag` (`Weak ETag`, `Last-Modified`, atau `none`) tetap memelihara `ValidatorState` lengkap untuk audit/deteksi pada `200`/`206`, tetapi **langsung masuk dan terkunci di `strict_cumulative_locked`**:

- **HTTP `200` Pertama Tanpa `Content-Length` dengan Strong `ETag` (`actualLen > 0`):** Bucket berada pada `strong_etag_deduplicated` (`bucket.validator = { kind: "strong_etag", value: etag, knownTotalLength: null }`), melakukan reservasi skalar paralel atomik & debit per slice hingga `<= 25 MB`. Pada `EOF` bersih dengan panjang `0 < actualLen <= 25 MB`, `bucket.validator.knownTotalLength` ditetapkan permanen ke `actualLen` dan interval `[0, actualLen - 1]` dicatat di `completedIntervals`. `HTTP 206` berikutnya dengan Strong `ETag` sama **wajib** memiliki `T === bucket.validator.knownTotalLength` (jika tidak -> `ERR_EGRESS_REPRESENTATION_CONFLICT`). Bila `200` tersebut abort sebelum `EOF` (`knownTotalLength` masih `null`), offset parsial yang sudah masuk tetap tercatat di `observedPartialIntervals` (`<= 25 MB`), dan bila `206` Strong `ETag` berikutnya cocok `(kind, value)` dan membawa `T`, `T` mengepin `knownTotalLength` selama `maxObservedBytes <= T` (jika tidak, atau jika data pembanding tidak konsisten -> fail-closed `ERR_EGRESS_REPRESENTATION_CONFLICT`).
- **HTTP `200` Tanpa `Content-Length` Mencapai `EOF` pada `actualLen === 0` (dan `Content-Length: 0`):** **Dilarang keras membuat interval `[0, -1]`** ke `completedIntervals` atau `observedPartialIntervals`.
  - *Dengan Strong `ETag`:* Bucket berada pada `strong_etag_deduplicated`, menyetel `bucket.validator = { kind: "strong_etag", value: etag, knownTotalLength: 0 }`, `zeroLengthCompleted = true`, footprint bucket tetap `0`, dan `sessionTransferredBytes += 0`. Request `200` berikutnya dengan Strong `ETag` identik & `actualLen === 0` bernilai `ACCEPT_AND_DEDUPLICATE`; bila panjang berubah (`actualLen > 0`) -> `ERR_EGRESS_REPRESENTATION_CONFLICT` (`HTTP 502`); bila validator berubah/downgrade pada `200` -> latch ke `strict_cumulative_locked` (`zeroLengthCompleted = false`, **`bucket.validator` diperbarui ke validator `200` baru**). Setiap `206` terhadap representasi `T = 0` tidak valid (`0 <= X <= Y < 0` selalu salah -> `HTTP 502`).
  - *Tanpa Strong `ETag` (Weak / `Last-Modified` / `none`):* Bucket langsung terkunci di `strict_cumulative_locked` (`bucket.validator = { kind, value, knownTotalLength: 0 }`, `zeroLengthCompleted = false`, `strictCumulativeCommittedBytes += 0`), tanpa interval apa pun.
- **HTTP `200` Pertama Tanpa `Content-Length` Tanpa Strong `ETag` (`actualLen > 0`):** Bucket langsung terkunci di **`strict_cumulative_locked`** dengan `bucket.validator = { kind, value, knownTotalLength: null }` hingga `EOF` (`knownTotalLength = actualLen` saat `EOF`). Request `HTTP 200` berikutnya masuk melalui `ACCEPT_STRICT_CUMULATIVE` (`<= 25 MB` kumulatif); sebaliknya, setiap **`HTTP 206`** ketika `bucket.validator.kind` masih `weak_etag`, `last_modified`, atau `none` **ditolak fail-closed (`REJECT_REPRESENTATION_CONFLICT`, `HTTP 502`)** karena ketiadaan Strong `ETag` tidak menjamin integritas byte rentang `206` (dan bila `HTTP 200` berikutnya memunculkan `Strong ETag`, `bucket.validator` diperbarui namun `mode` tetap `strict_cumulative_locked` tanpa deduplikasi).

#### C. 8 Kasus Full HTTP `200 OK`

1. **First `200` with `Content-Length = L > 0`:** Strict-parse `L`; bila `L > 26_214_400` -> tolak sebelum baca body (`ERR_EGRESS_FILE_QUOTA_EXCEEDED`, `HTTP 413`). Catat `bucket.validator = { kind, value, knownTotalLength: L }`. Bila `kind === "strong_etag"`, `mode = "strong_etag_deduplicated"`; selain itu, `mode = "strict_cumulative_locked"`. Actual body wajib `=== L`.
2. **First `200` with `Content-Length: 0`:** Strict-parse `0`; nol interval dibuat (`zeroLengthCompleted = true` bila Strong `ETag`; `strict_cumulative_locked` bila non-Strong; `bucket.validator = { kind, value, knownTotalLength: 0 }`); actual body > `0` ditolak instan (`ERR_EGRESS_CONTENT_LENGTH_MISMATCH`, `HTTP 502`).
3. **First `200` without `Content-Length`:** Mengikuti aturan **§12.2.B** di atas (`actualLen === 0` tanpa `[0, -1]`, Strong `ETag` -> `strong_etag_deduplicated`, Non-Strong -> `strict_cumulative_locked`, keduanya memelihara `ValidatorState`).
4. **Subsequent `200` with identical Strong `ETag` (hanya bila `bucket.mode === "strong_etag_deduplicated"`):** Bila `actualLen === bucket.validator.knownTotalLength` (termasuk sama-sama `0`), footprint unik bucket `25 MB` tetap tercakup oleh `completedIntervals` / `zeroLengthCompleted`, namun seluruh entity-body aktual yang diterima tetap menambah `sessionTransferredBytes` (`<= 150 MB`). Bila panjang menyimpang -> `ERR_EGRESS_REPRESENTATION_CONFLICT` (`HTTP 502`).
5. **Subsequent `200` with changed validator / downgrade:** **TIDAK pernah mereset bucket `25 MB`!** Menjalankan protokol **Cancel-and-Account (§12.1)** pada seluruh in-flight request lama, memindahkan `unionLength(completedIntervals ∪ observedPartialIntervals)` ke `strictCumulativeCommittedBytes` tanpa `Math.max()`, mengunci permanen **`strict_cumulative_locked`**, **memperbarui `bucket.validator` ke `ValidatorState` baru**, lalu mengakumulasikan seluruh byte baru secara ketat hingga `<= 25 MB`. Request Strong `ETag` berikutnya selamanya mengikuti `ACCEPT_STRICT_CUMULATIVE`.
6. **`200 OK` after a `Range` request:** Tidak pernah mereset kuota lama; bila masih `strong_etag_deduplicated` dengan Strong `ETag` identik dan `actualLen === bucket.validator.knownTotalLength` -> `ACCEPT_AND_DEDUPLICATE` pada bucket & penuh ke `sessionTransferredBytes`; kondisi selainnya memicu latch permanen ke `strict_cumulative_locked` (dengan `bucket.validator` diperbarui) dan `ACCEPT_STRICT_CUMULATIVE`.
7. **Actual body shorter than declared `Content-Length` (`200` pada abort maupun event `end`):** Incomplete/truncated stream -> transisikan `terminalOutcome = "failed_incomplete_or_aborted"`, `finalized = true`, hentikan `zlibStream`/response pipeline, pertahankan byte yang sudah diterima di `sessionTransferredBytes` dan `observedPartialIntervals` (bila `strong_etag_deduplicated`) atau `strictCumulativeCommittedBytes` (bila `strict_cumulative_locked`), tidak pernah masuk `completedIntervals`, dan panggil `releaseSlot()` `1x` idempoten (tidak pernah tertinggal `active`).
8. **Actual body longer than declared `Content-Length` (`200`):** Body overrun (`responseExpectedRemainingBound()` habis) -> **`ERR_EGRESS_CONTENT_LENGTH_MISMATCH` (`HTTP 502 Bad Gateway`, BUKAN `HTTP 413` quota overflow)**: pertahankan `effectiveAccept` (`<= Content-Length`), teruskan `0` byte berlebih ke `zlib`/Chromium, catat sisa terbuffer di `gatewayWireOvershootBytes`, dan hancurkan socket instan.

#### D. Kasus Range Lainnya, Atomic Per-File Reservation, & Redirect Body Rules

- **`206 multipart/byteranges`** dan **`Content-Range: bytes X-Y/*`**: keduanya **DITOLAK EKSPLISIT** sebelum membaca body (`ERR_EGRESS_MULTIPART_RANGE_DISALLOWED` dan `ERR_EGRESS_UNKNOWN_TOTAL_RANGE_DISALLOWED`, `HTTP 502 Bad Gateway`).
- **Atomic Per-File Reservation (`inFlightFileReservations` & `strictInFlightScalarReserve`):**
  - *Range Request (`206`):* Sebelum socket dibuka, jika client mengirim header `Range: bytes=A-B` terikat, pesan slot range `[A, B]` sementara terhadap `projectedFileFootprint <= 25 MB` (atau slice `MIN_RESERVATION` bila open-ended); setelah `Content-Range: bytes X-Y/T` diterima di header, ganti reservasi ke range tepat `[X, Y]` dan uji `projectedFileFootprint <= 26_214_400` secara sinkron di dalam `runAtomicQuotaTransition()`. Overlapping range dengan Strong `ETag` & `T` sama tidak menambah union ganda; disjoint range langsung menambah union secara atomik!
  - *Full Response (`200`) dengan/tanpa `Content-Length`:* Dengan `Content-Length = L > 0` (Strong `ETag`), interval `[0, L - 1]` diuji/dipesan; untuk `Content-Length: 0`, reservasi byte `0` (`0`-byte tidak membuat `[0, -1]`); tanpa `Content-Length` (atau pada `strict_cumulative_locked`), slot memesan `scalarReserve` (`min(262_144, remainingBucketHeadroom)`) yang didebit & diekspansi per chunk di dalam `runAtomicQuotaTransition()` sehingga concurrent full `200` + `206` pada `FileBucketKey` sama tidak pernah melampaui `26_214_400`.
  - *Lifecycle Release & Latch:* Pada `EOF` sukses (Strict `ETag` cocok), range dipindahkan dari `inFlightFileReservations` ke `completedIntervals` (atau `zeroLengthCompleted = true` bila `actualLen === 0`); pada abort parsial dengan Strong `ETag` cocok, byte diterima pindah ke `observedPartialIntervals` dan sisa range dibebaskan; pada trigger latch `strict_cumulative_locked`, seluruh request lama dibatalkan sesuai protokol **Cancel-and-Account §12.1**; pada error/timeout, blok `finally` melepaskan sisa reservasi secara idempoten.
- **Redirected URL (`<= 3` hops):** `FileBucketKey` `(sessionId, scheme, canonicalHost, effectivePort, normalizedPathname)` dihitung dari **URL final pasca-redirect** (`?query` dan `#fragment` selalu dibuang); body `3xx` redirect **tidak pernah** dimasukkan ke bucket file final (hanya membebani `sessionTransferredBytes`, §12.3.4). Perubahan komponen `FileBucketKey` pada rangkaian `206` memicu `ERR_EGRESS_REPRESENTATION_CONFLICT` (`HTTP 502`).

#### E. Permanent Bucket Mode Latch & 18-State Validator Transition Matrix

**Tabel E1 — Bucket Accounting Mode Transition (One-Way Permanent Latch):**

| Mode Saat Ini | Pemicu Transisi | Mode Baru | Dapat Kembali ke Deduplikasi? / Catatan State |
|---|---|---|---|
| `uninitialized` | Respons pertama `HTTP 200` atau `HTTP 206` memiliki Strong `ETag` valid (§12.2.A.11) | `strong_etag_deduplicated` | Ya (selama `ValidatorState` tetap Strong `ETag` & `T` konsisten) |
| `uninitialized` | Respons pertama **`HTTP 206`** dengan `Weak ETag`, `Last-Modified`, atau `none` (**DITOLAK pra-body `HTTP 502`**) | **Tetap `uninitialized`** | `0` byte diterima, `0` interval, `bucket.validator = null`; `206` non-Strong berikutnya tetap ditolak fail-closed |
| `uninitialized` | Respons pertama **`HTTP 200`** memiliki `Weak ETag`, `Last-Modified`, atau `none` | `strict_cumulative_locked` | **TIDAK (Permanen Terkunci)** |
| `strong_etag_deduplicated` | Perubahan/hilangnya/downgrade validator pada `HTTP 200` (atau partial/framing error yang menonaktifkan dedup) | `strict_cumulative_locked` *(transfer `unionLength(completed ∪ observedPartial)` ke `strictCumulativeCommittedBytes` via Cancel-and-Account)* | **TIDAK (Permanen Terkunci)** |
| `strict_cumulative_locked` | Respons apa pun (`200` atau `206`, termasuk Strong `ETag` identik maupun baru!) | Tetap **`strict_cumulative_locked`** | **TIDAK (Permanen Terkunci — nol dedup retroaktif)** |

**Aturan Inisialisasi Awal (`bucket.mode === "uninitialized"`, `bucket.validator === null`):**

| # | State Awal | Validator Respons Pertama | Outcome `HTTP 206` | Outcome `HTTP 200` | Efek Bucket State |
|---|---|---|---|---|---|
| I1 | `uninitialized` (`validator === null`) | `Strong ETag` (+ `T` valid untuk `206`) | **Init `strong_etag_deduplicated`** -> `ACCEPT_AND_DEDUPLICATE` | **Init `strong_etag_deduplicated`** -> `ACCEPT_AND_DEDUPLICATE` | Menetapkan `bucket.validator` & menjalankan **§12.2.A.11** (untuk `206`) atau **§12.2.C** (untuk `200`). |
| I2 | `uninitialized` (`validator === null`) | `Weak ETag`, `Last-Modified`, atau `none` | **DITOLAK pra-body `REJECT_REPRESENTATION_CONFLICT` (`HTTP 502`)** | **Lock `strict_cumulative_locked`** -> `ACCEPT_STRICT_CUMULATIVE` | `206`: **tetap `uninitialized`**, `0` byte diterima, `0` interval; `200`: lock permanen `strict_cumulative_locked` + simpan `bucket.validator`. |

**Tabel E2 — 18 Validator State Transitions (Terikat pada `bucket.validator` & `bucket.mode` Aktif):**

Outcome definitif: `ACCEPT_AND_DEDUPLICATE` *(HANYA mungkin bila `bucket.mode === "strong_etag_deduplicated"`)* | `ACCEPT_STRICT_CUMULATIVE` *(pada `HTTP 200`, memperbarui `bucket.validator` ke representasi baru while menjaga `strict_cumulative_locked` tanpa deduplikasi)* | `REJECT_REPRESENTATION_CONFLICT` (`ERR_EGRESS_REPRESENTATION_CONFLICT`, `HTTP 502`).

**Aturan Integritas Byte `HTTP 206` vs Cumulative Quota (`strict_cumulative_locked`):**
- *Kemampuan kuota kumulatif* (`<= 25 MB`) tetap mengizinkan `HTTP 200` penuh meski validator lemah (`Weak ETag`), beresolusi 1 detik (`Last-Modified`), atau kosong (`none`) karena tidak terjadi penyambungan irisan byte (*range splicing*).
- Sebaliknya, **`HTTP 206` Partial Content WAJIB memiliki `bucket.validator.kind === "strong_etag"` identik (dan `T === knownTotalLength`)**: absence of validator (`none -> none`), `Weak ETag -> Weak ETag`, maupun `Last-Modified -> Last-Modified` tidak membuktikan identitas octet-for-octet menurut RFC 9110 §8.8.3 / §13.1.5 dan **ditolak fail-closed (`REJECT_REPRESENTATION_CONFLICT`, `HTTP 502`) pada `HTTP 206`** *(kecuali bila PO eksplisit menyetujui pengecualian residual risk §24.3 #7).* Bila data perbandingan tidak tersedia, gateway juga selalu menolak fail-closed (`HTTP 502`) tanpa pernah menebak state maupun menghidupkan deduplikasi.

| # | `bucket.validator` Saat Ini (`ValidatorState`) | Validator Respons Baru | Outcome di `strong_etag_deduplicated` (`206` / `200`) | Outcome Bila `bucket.mode === "strict_cumulative_locked"` (`206` / `200`) | Transisi `mode` & Pembaruan `bucket.validator` |
|---|---|---|---|---|---|
| 1 | `Strong ETag A` | `Strong ETag A` (same `T` & `LM`) | `206`: `ACCEPT_AND_DEDUPLICATE` / `200`: `ACCEPT_AND_DEDUPLICATE` | `206`: `ACCEPT_STRICT_CUMULATIVE` / `200`: `ACCEPT_STRICT_CUMULATIVE` | Jika `strong_etag_deduplicated`: union interval; jika `strict_cumulative_locked`: Strong ETag mengizinkan `206` secara ketat `<= 25 MB`, **dedup tetap mati**! |
| 2 | `Strong ETag A` | `Strong ETag A` (`knownTotalLength` / `T` berubah) | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `REJECT_REPRESENTATION_CONFLICT` | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `REJECT_REPRESENTATION_CONFLICT` | Conflict panjang representasi (`HTTP 502`) pada kedua mode & kedua method (`206`/`200`). |
| 3 | `Strong ETag A` | `Strong ETag A` (`T` sama, `LM` berubah) | `206`: `ACCEPT_AND_DEDUPLICATE` / `200`: `ACCEPT_AND_DEDUPLICATE` | `206`: `ACCEPT_STRICT_CUMULATIVE` / `200`: `ACCEPT_STRICT_CUMULATIVE` | `LM` sekunder non-otoritatif bila `Strong ETag` & `T` persis sama (dedup tetap mati di mode strict). |
| 4 | `Strong ETag A` | `Strong ETag B` (`B !== A`) | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` *(-> Latch!)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | `200`: latch permanen **`strict_cumulative_locked`** + update `bucket.validator = Strong B`; `Strong B -> Strong B` berikutnya **tetap `ACCEPT_STRICT_CUMULATIVE`**. |
| 5 | `Strong ETag` | `Weak ETag` | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` *(-> Latch!)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | `200`: latch permanen `strict_cumulative_locked` + update `bucket.validator = Weak`. |
| 6 | `Strong ETag` | `Last-Modified` only (`ETag` hilang) | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` *(-> Latch!)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | `200`: latch permanen `strict_cumulative_locked` + update `bucket.validator = LM`. |
| 7 | `Strong ETag` | `none` (`ETag` & `LM` hilang) | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` *(-> Latch!)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | `200`: latch permanen `strict_cumulative_locked` + update `bucket.validator = none`. |
| 8 | `Weak ETag A` | `Weak ETag A` | *(N/A — bucket sudah `strict_cumulative_locked`)* | **`206`: `REJECT_REPRESENTATION_CONFLICT`** / `200`: `ACCEPT_STRICT_CUMULATIVE` | **Fail-closed `206` (Weak ETag tidak menjamin octet-identity RFC 9110)**; `200` akumulasi ketat `<= 25 MB`. |
| 9 | `Weak ETag A` | `Weak ETag B` (`B !== A`) | *(N/A — bucket sudah `strict_cumulative_locked`)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | `206` fail-closed; `200` update `bucket.validator = Weak B`, akumulasi ketat. |
| 10 | `Weak ETag` | `Strong ETag` | *(N/A — bucket sudah `strict_cumulative_locked`)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | **Tetap `strict_cumulative_locked`!** `200` update `bucket.validator = Strong`, **dilarang** mengaktifkan dedup. |
| 11 | `Weak ETag` | `Last-Modified` only atau `none` | *(N/A — bucket sudah `strict_cumulative_locked`)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | `206` conflict; `200` update `bucket.validator`, akumulasi ketat. |
| 12 | `Last-Modified A` | `Last-Modified A` | *(N/A — bucket sudah `strict_cumulative_locked`)* | **`206`: `REJECT_REPRESENTATION_CONFLICT`** / `200`: `ACCEPT_STRICT_CUMULATIVE` | **Fail-closed `206` (`Last-Modified` 1s granularity non-strong RFC 9110)**; `200` akumulasi ketat `<= 25 MB`. |
| 13 | `Last-Modified A` | `Last-Modified B` (`B !== A`) | *(N/A — bucket sudah `strict_cumulative_locked`)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | `206` fail-closed; `200` update `bucket.validator = LM B`, akumulasi ketat. |
| 14 | `Last-Modified` | `Strong ETag` atau `Weak ETag` | *(N/A — bucket sudah `strict_cumulative_locked`)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | **Tetap `strict_cumulative_locked`!** `200` update `bucket.validator`, nol dedup. |
| 15 | `Last-Modified` | `none` | *(N/A — bucket sudah `strict_cumulative_locked`)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | `206` conflict; `200` update `bucket.validator = none`, akumulasi ketat. |
| 16 | `none` | `none` | *(N/A — bucket sudah `strict_cumulative_locked`)* | **`206`: `REJECT_REPRESENTATION_CONFLICT`** / `200`: `ACCEPT_STRICT_CUMULATIVE` | **Fail-closed `206`: ketiadaan validator BUKAN bukti identitas representasi meski `T` sama!** `200` akumulasi ketat `<= 25 MB`. |
| 17 | `none` | `Strong ETag` (tiba-tiba muncul) | *(N/A — bucket sudah `strict_cumulative_locked`)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | **Tetap `strict_cumulative_locked`!** `200` update `bucket.validator = Strong` namun request berikut **tetap `ACCEPT_STRICT_CUMULATIVE`**. |
| 18 | `none` | `Weak ETag` atau `Last-Modified` (tiba-tiba muncul) | *(N/A — bucket sudah `strict_cumulative_locked`)* | `206`: `REJECT_REPRESENTATION_CONFLICT` / `200`: `ACCEPT_STRICT_CUMULATIVE` | Tetap `strict_cumulative_locked`; `200` update `bucket.validator`, `206` fail-closed. |

### 12.3 Definisi Helper Quota, Reservasi Atomik Sesi (`150 MB`), Zero-Budget Pull-Read, & `effectiveAccept`

Seluruh pembaruan saldo sesi (`committedBytes === sessionTransferredBytes`) **dan** bucket file (`<= 25 MB`) dijalankan secara sinkron atomik di dalam satu **`runAtomicQuotaTransition()`** (single V8 isolate Main Process, *re-entrancy guard assertion*, dan *post-condition assertion* `committedBytes + reservedBytes <= 157_286_400` & `projectedFileFootprint <= 26_214_400`):

#### A. Definisi Matematis & Ownership Tiga Helper Kuota (Berbeda Semantik, Non-Interchangeable)

1. **`bucket.fileBucketRemainingHeadroom()`** *(Kapasitas Bebas Unreserved Tingkat Bucket File — milik `FileBucketState`, **TIDAK** mencakup `req.fileScalarReservedRemaining` milik request berjalan)*:
   - `fileBucketRemainingHeadroom() = Math.max(0, 26_214_400 - projectedFileFootprint(bucket))`
   - Di mana `projectedFileFootprint(bucket)` pada `strong_etag_deduplicated` = `unionLength(completedIntervals ∪ observedPartialIntervals ∪ inFlightRangeValues) + sum(strictInFlightScalarReserve.values())`, dan pada `strict_cumulative_locked` = `strictCumulativeCommittedBytes + sum(strictInFlightScalarReserve.values())`.
   - *Ownership & fungsi:* Hanya menyatakan ruang `25 MB` yang **belum dikomit maupun dipesan oleh request aktif mana pun** — dipakai oleh `acquireReservation` dan ekspansi skalar, **bukan** sebagai pengganti jatah per-request.
2. **`req.responseExpectedRemainingBound()`** *(Batas Kontrak Panjang Response HTTP yang Dideklarasikan — terpisah tegas dari kuota file `25 MB` & sesi `150 MB`)*:
   - Jika `req.declaredExpectedBodyBytes !== null` (`HTTP 206` -> `expectedRangeBodyBytes = Y - X + 1`; `HTTP 200` / `3xx` dengan `Content-Length` -> `parsedContentLength`):
     `req.responseExpectedRemainingBound() = Math.max(0, req.declaredExpectedBodyBytes - req.bytesAcceptedSoFar)`
   - Jika `req.declaredExpectedBodyBytes === null` (`HTTP 200` tanpa `Content-Length` / chunked): `Infinity`.
   - *Fungsi:* Menjamin body overrun (`actualBytes > expectedRangeBodyBytes` pada `206` atau `actualBytes > Content-Length` pada `200`) selalu diklasifikasikan sebagai **`ERR_EGRESS_CONTENT_LENGTH_MISMATCH` (`HTTP 502`)**, bukan `ERR_EGRESS_FILE_QUOTA_EXCEEDED` (`HTTP 413`), meski bucket `25 MB` masih memiliki ruang tersisa.
3. **`req.fileRemainingBound()`** *(Batas Maksimum Byte Kuota File `25 MB` yang Boleh Ditarik/Dikomit oleh Request `req` Saat Ini)*:
   - Bila `req.isRedirectBody === true`: `Infinity` *(body `3xx` tidak menyentuh bucket file)*.
   - Bila `req` memegang interval tetap di `inFlightFileReservations` (sudah lolos uji `projectedFileFootprint <= 26_214_400` di §12.2.A.11 / header phase): `req.expectedIntervalQuotaAllowance` (`Infinity` relatif terhadap batas panjang karena penegakan panjang tepat `[X, Y]` ditangani oleh `req.responseExpectedRemainingBound()`, sehingga file-bucket tidak salah melabeli `206` overrun sebagai `413` quota overflow!).
   - Bila `req` memegang reservasi skalar di `strictInFlightScalarReserve`:
     `req.fileRemainingBound() = req.fileScalarReservedRemaining + bucket.fileBucketRemainingHeadroom()`
     *(hanya memakai sisa reservasi skalar milik `req` sendiri ditambah headroom bebas bucket — **tidak pernah** menyentuh `strictInFlightScalarReserve` milik request paralel lain)*.
4. **`req.sessionRemainingBound()`** *(Batas Maksimum Byte Sesi `150 MB` yang Boleh Ditarik/Dikomit oleh Request `req` Saat Ini)*:
   - `sessionUnreservedHeadroom = Math.max(0, 157_286_400 - (committedBytes + reservedBytes))`
   - `req.sessionRemainingBound() = req.reservedRemaining + sessionUnreservedHeadroom`
   - *Bukti Non-Double-Counting:* Karena `reservedBytes === req.reservedRemaining + sum_{other}(other.reservedRemaining)`, maka `committedBytes + req.sessionRemainingBound() + sum_{other}(other.reservedRemaining) === 157_286_400`. `reservedBytes` tidak pernah dihitung ganda bersama `committedBytes`, dan reservasi milik request lain tetap terkunci sampai `releaseSlot()` melepaskannya.

#### B. Siklus Hidup 4 Tahap (`acquireReservation -> headerExpansion -> read & debit -> releaseSlot`)

1. **Pre-Socket Reservation (`acquireReservation`):**
   - Verifikasi `activeRequests.size < 6`, `sessionUnreservedHeadroom >= 16_384`, dan uji file bucket (`bucket.fileBucketRemainingHeadroom() >= initialFileNeed` atau `<= 26_214_400`).
   - Session reserve: Range -> `reserve = min(max(reqSpan, 16_384), sessionUnreservedHeadroom)`; Full -> `reserve = min(262_144, sessionUnreservedHeadroom)`; `reservedBytes += reserve; req.reservedRemaining = reserve`. File bucket memesan interval sementara (jika bounded `Range`) atau `scalarReserve` (`min(262_144, bucket.fileBucketRemainingHeadroom())`).
2. **Header-Phase Expansion (`declaredBodyLen` — 6 Kondisi Definitif):**
   - `HTTP 206` dengan `Content-Length`: verifikasi `CL === expectedRangeBodyBytes`; `declaredBodyLen = expectedRangeBodyBytes`.
   - `HTTP 206` tanpa `Content-Length`: `declaredBodyLen = expectedRangeBodyBytes`.
   - `HTTP 200` dengan `Content-Length`: `declaredBodyLen = parsedContentLength` (`0 <= parsedContentLength <= 26_214_400`).
   - `HTTP 200` tanpa `Content-Length`: `declaredBodyLen = null` (reservasi awal tetap, ekspansi skalar saat pull-read).
   - `HTTP 3xx` redirect dengan `Content-Length`: `declaredBodyLen = parsedContentLength` (tidak melebihi `req.sessionRemainingBound()`).
   - Response chunked tanpa `Content-Length`: `declaredBodyLen = null`.
   - Bila `declaredBodyLen !== null && declaredBodyLen > req.reservedRemaining`: `extra = declaredBodyLen - req.reservedRemaining`; bila `extra > sessionUnreservedHeadroom` -> abort BEFORE body (`ERR_EGRESS_SESSION_QUOTA_EXCEEDED`, `HTTP 413`); bila muat -> `req.reservedRemaining += extra; reservedBytes += extra;`.
3. **Siklus Hidup Lengkap `http.IncomingMessage` (`readable`, `end`, `error`, `close`), `drainReadable()`, & `finalizeStreamCleanly()`:**
   - **Per-Request Stream Lifecycle State Flags** (diperiksa & dimutasi hanya sinkron di dalam `runAtomicQuotaTransition()`):
     - `terminalOutcome: "active" | "completed_clean" | "failed_incomplete_or_aborted"` *(mulai `"active"`)*
     - `cleanEofReceived: boolean` *(bernilai `true` **HANYA** saat event otoritatif `'end'` terpicu)*
     - `finalized: boolean` *(memastikan `finalizeStreamCleanly()` hanya sukses berjalan **maksimal 1x**)*
     - `released: boolean` *(memastikan `releaseSlot()` hanya melepas reservasi **maksimal 1x**)*
     - `abortedByLatch: boolean`, `quotaAborted: boolean`, `streamError: Error | null`
     - `isDraining: boolean`, `drainRequested: boolean`
   - **Urutan Pemasangan Listener (Wajib BEFORE Pembacaan Pertama — Nol Listener `'data'`):**
     Pada callback `upstreamReq.on("response", (res) => { ... })`, segera sesudah validasi header/validator & inisialisasi bucket (§12.2.A.11 / §12.2.C) lulus:
     1. Panggil **`res.pause()`** (dan **dilarang** memasang listener `'data'` yang mengubah stream ke flowing mode).
     2. Pasang ke-4 listener dalam urutan deterministik berikut, baru jalankan kick-off awal `drainReadable(req, res)`:
        - **Event `readable` (`res.on("readable", ...)`):** Memanggil `drainReadable(req, res)` dengan single-flight/re-entrancy guard (`isDraining`/`drainRequested`) untuk mengonsumsi seluruh data tersedia pada buffer sesuai budget `sessionRemainingBound()` & `fileRemainingBound()`.
        - **Event `end` (`res.once("end", ...)` — Sinyal Otoritatif Clean EOF):** Memanggil `runAtomicQuotaTransition(() => finalizeStreamCleanly(req, res))`. **`res.readableEnded` BUKAN pengganti event `'end'`** — walaupun `drainReadable()` selesai membaca slice terakhir ketika `res.readableEnded === false`, listener `'end'` yang tiba pada giliran event loop berikutnya tetap menjadi penentu penyelesaian bersih. `finalizeStreamCleanly()`:
          1. Menguji guard: `if (req.finalized || req.abortedByLatch || req.quotaAborted || req.streamError !== null || req.terminalOutcome !== "active") return;` lalu menyetel `req.cleanEofReceived = true`.
          2. Mengecek kondisi batas & overflow/overrun sisa (*Invarian 8*): jika `res.readableLength > 0` (**masih terdapat entity-body tambahan di buffer**, termasuk setelah `responseExpectedRemainingBound()`, file quota, atau session quota menjadi `0`) -> **BUKAN** clean completion; catat `res.readableLength` ke `gatewayWireOvershootBytes`, panggil `classifyBoundaryExceeded(req, res.readableLength, req.responseExpectedRemainingBound(), req.fileRemainingBound(), req.sessionRemainingBound())` (menghasilkan **`ERR_EGRESS_CONTENT_LENGTH_MISMATCH` (`502`)** bila `responseExpectedRemainingBound() === 0`, atau `ERR_EGRESS_FILE_QUOTA_EXCEEDED` / `ERR_EGRESS_SESSION_QUOTA_EXCEEDED` (`413`) bila menabrak kuota), hentikan pipeline aktif + `destroyRequestTransport()`, lalu `return`.
          3. Memverifikasi panjang entity-body aktual:
             - Untuk `HTTP 206` -> wajib `req.bytesAcceptedSoFar === req.expectedRangeBodyBytes`; untuk `HTTP 200` dengan `Content-Length` -> wajib `req.bytesAcceptedSoFar === parsedContentLength`; untuk `HTTP 200` tanpa `Content-Length` -> `actualLen = req.bytesAcceptedSoFar` mengepin/memverifikasi `knownTotalLength` (jika sudah ditetapkan oleh request Strong `ETag` paralel).
             - **Jika event `end` terjadi dengan `actualBytes < expectedLength`** (atau `< knownTotalLength` pada Strong `ETag` yang sudah terpin): jalankan `abortAsIncompleteOnShortEof(req)`: (a) set `req.terminalOutcome = "failed_incomplete_or_aborted"` & `req.finalized = true` (request **tidak boleh** tertinggal dalam status `"active"`); (b) pertahankan seluruh byte yang sudah diterima di `committedBytes` & `observedPartialIntervals`/`strictCumulativeCommittedBytes`; (c) **jangan** memindahkan interval ke `completedIntervals` (dan jangan set `zeroLengthCompleted`); (d) hentikan/tutup pipeline `zlibStream` & stream respons Chromium yang masih aktif; dan (e) panggil `releaseSlot(req.id)` tepat sekali secara idempoten!
             - *(Invarian 7: stream yang berakhir bersih pada tepat `26_214_400` / `25 MB` atau `157_286_400` / `150 MB` dengan `res.readableLength === 0` dan panjang cocok dinyatakan valid `completed_clean`!)*
          4. Bila seluruh cek lulus: pindahkan `[X, Y]` / `[0, L - 1]` dari `inFlightFileReservations` ke `completedIntervals` (jika `strong_etag_deduplicated`), set `req.finalized = true`, `req.terminalOutcome = "completed_clean"`, tutup pipeline `zlib`/Chromium `Response`, dan panggil `releaseSlot(req.id)` secara idempoten.
        - **Event `error` (`res.once("error", err)` & `upstreamReq.once("error", err)`):** Inside `runAtomicQuotaTransition()`: jika `req.terminalOutcome === "completed_clean"`, abaikan mutasi status (`releaseSlot()` tetap idempoten); selainnya set `req.streamError = err`, `req.terminalOutcome = "failed_incomplete_or_aborted"`, pertahankan seluruh byte yang sudah diterima pada `committedBytes` & `observedPartialIntervals` / `strictCumulativeCommittedBytes`, **tidak** mengesahkan `completedIntervals`, panggil `destroyRequestTransport()`, dan panggil `releaseSlot(req.id)` idempoten.
        - **Event `close` (`res.once("close", ...)` & `upstreamSocket.once("close", ...)`):** Inside `runAtomicQuotaTransition()`: bedakan penyelesaian bersih vs koneksi terputus prematur:
          - Bila `req.finalized && req.cleanEofReceived && req.terminalOutcome === "completed_clean"`: penutupan normal pasca-`'end'` -> dilarang mengubah `terminalOutcome` maupun melakukan double-release (`releaseSlot()` no-op karena `req.released === true`).
          - Bila `!req.cleanEofReceived || !req.finalized`: koneksi terputus sebelum clean EOF (`premature close`) -> set `req.terminalOutcome = "failed_incomplete_or_aborted"`, pertahankan seluruh byte diterima, **dilarang** memindahkan interval ke `completedIntervals`, dan panggil `releaseSlot(req.id)` idempoten.
   - **Bounded Pull-Drain Loop (`drainReadable()`), Zero-Budget Branch, & Pre-Mutation Assertion (`debitTransferChunkAtomic`):**
     ```ts
     function drainReadable(req: ActiveEgressRequest, res: http.IncomingMessage): void {
       if (req.isDraining || req.finalized || req.released) {
         req.drainRequested = true; // Coalesce re-entrant 'readable' tanpa double-drain paralel
         return;
       }
       req.isDraining = true;
       try {
         do {
           req.drainRequested = false;
           while (!req.abortedByLatch && !req.quotaAborted && !req.finalized && !req.released && !res.destroyed) {
             const { responseBound, sessionBound, fileBound, effectiveBudget } = runAtomicQuotaTransition(() => ({
               responseBound: req.responseExpectedRemainingBound(),
               sessionBound: req.sessionRemainingBound(),
               fileBound: req.fileRemainingBound(),
               effectiveBudget: Math.min(
                 req.responseExpectedRemainingBound(),
                 req.sessionRemainingBound(),
                 req.fileRemainingBound()
               ),
             }));

             // EXPLICIT ZERO-BUDGET BRANCH BEFORE res.read() — NEVER res.read(0) for chunks!
             if (effectiveBudget === 0) {
               if (res.readableLength > 0) {
                 // Pisahkan response body overrun (HTTP 502) dari file/session quota overflow (HTTP 413):
                 const observedBufferedOvershoot = res.readableLength;
                 const errCode = responseBound === 0
                   ? "ERR_EGRESS_CONTENT_LENGTH_MISMATCH"
                   : fileBound === 0 && sessionBound > 0
                     ? "ERR_EGRESS_FILE_QUOTA_EXCEEDED"
                     : "ERR_EGRESS_SESSION_QUOTA_EXCEEDED";
                 runAtomicQuotaTransition(() => {
                   req.quotaAborted = true;
                   req.terminalOutcome = "failed_incomplete_or_aborted";
                   req.finalized = true;
                   gatewayWireOvershootBytes += observedBufferedOvershoot;
                   releaseSlot(req.id);
                 });
                 res.read(); // Kuras internal buffer hanya untuk audit; 0 byte ke zlib/Chromium!
                 destroyRequestTransport(
                   req,
                   responseBound === 0 ? new EgressProtocolError(errCode) : new EgressQuotaError(errCode)
                 );
                 return;
               }
               // effectiveBudget === 0 AND res.readableLength === 0 (buffer userspace kosong):
               // JANGAN asumsikan res.readableEnded === true ataupun selesaikan stream di sini!
               // JANGAN panggil res.read(0) & JANGAN polling!
               // Tunggu event `'end'` (jika TCP FIN tiba -> listener `'end'` memanggil finalizeStreamCleanly())
               // atau event `'readable'` berikutnya:
               //   - Jika byte baru tiba (readableLength > 0), pemanggilan drainReadable berikutnya memicu branch overflow di atas.
               //   - Jika `'readable'` terpicu FIN kosong (readableLength === 0), panggil res.read(1) (non-read(0))
               //     untuk meng-flush sinyal EOF agar listener `'end'` terpicu oleh Node.js, lalu langsung return.
               if (!res.readableEnded) {
                 res.read(1); // arm `'readable'`/`'end'` tanpa loop dan tanpa konsumsi byte > limit
               }
               return;
             }

             // Mencapai titik ini HANYA bila effectiveBudget >= 1:
             if (res.readableLength === 0) {
               // Buffer sementara kosong; JANGAN finalize sebelum event `'end'` terpicu!
               break; // Berhenti pasif menunggu `'readable'` atau `'end'` berikut
             }

             // Baca paling banyak min(readableLength, effectiveBudget, 16_384) (>= 1), lalu commit sinkron:
             const readLimit = Math.min(res.readableLength, effectiveBudget, 16_384);
             const chunk = res.read(readLimit); // readLimit >= 1
             if (chunk === null) {
               break; // EOF sinyal ditangani oleh listener otoritatif `'end'`
             }

             const outcome = runAtomicQuotaTransition(() => debitTransferChunkAtomic(req, chunk));
             if (!outcome.continueStream) {
               return; // Abort di boundary / latch; socket telah dihancurkan
             }
             // Lanjutkan while-loop selama res.readableLength > 0 dan budget > 0!
           }
         } while (
           req.drainRequested &&
           !req.abortedByLatch &&
           !req.quotaAborted &&
           !req.finalized &&
           !req.released &&
           !res.destroyed &&
           res.readableLength > 0
         );
       } finally {
         req.isDraining = false;
       }
     }
     ```
   - **Single Source of Truth `effectiveAccept`, Pre-Mutation Headroom Assertion, & Pembuktian Aljabar (`debitTransferChunkAtomic`):**
     ```ts
     function debitTransferChunkAtomic(
       req: ActiveEgressRequest,
       chunk: Buffer
     ): { continueStream: boolean } {
       if (req.abortedByLatch || req.quotaAborted || req.finalized) {
         return { continueStream: false };
       }
       // Tangkap global unreserved headroom SEBELUM mutasi state apa pun!
       const sessionUnreservedHeadroomBefore = Math.max(
         0,
         MAX_SESSION_EGRESS_BYTES - (committedBytes + reservedBytes)
       );
       const responseBound = req.responseExpectedRemainingBound(); // expectedRangeBodyBytes/CL minus bytesAcceptedSoFar, or Infinity
       const sessionBound = req.reservedRemaining + sessionUnreservedHeadroomBefore; // === req.sessionRemainingBound()
       const fileBound = req.fileRemainingBound();

       // `effectiveAccept` adalah SATU-SATUNYA kebenaran (dibatasi kontrak panjang response DAN kuota file/sesi):
       const effectiveAccept = Math.min(chunk.length, responseBound, sessionBound, fileBound);
       const actualOvershoot = chunk.length - effectiveAccept;

       if (effectiveAccept > 0) {
         const fromReserve = Math.min(effectiveAccept, req.reservedRemaining);
         const fromUnreserved = effectiveAccept - fromReserve;
         // WAJIB divalidasi terhadap headroom PRA-MUTASI (bukan post-mutation):
         assert(fromUnreserved <= sessionUnreservedHeadroomBefore);

         req.reservedRemaining -= fromReserve;
         reservedBytes -= fromReserve;
         committedBytes += effectiveAccept; // accepted gateway pipeline bytes (`sessionTransferredBytes`)
         req.bytesAcceptedSoFar += effectiveAccept;

         if (!req.isRedirectBody) {
           req.commitFileAcceptedSlice(effectiveAccept);
         }

         assert(committedBytes + reservedBytes <= MAX_SESSION_EGRESS_BYTES);
         assert(req.isRedirectBody || bucket.projectedFileFootprint() <= MAX_EGRESS_FILE_BYTES);
         // HANYA `chunk.subarray(0, effectiveAccept)` diteruskan ke zlibStream / Chromium!
       }

       if (actualOvershoot > 0) {
         req.quotaAborted = true;
         req.terminalOutcome = "failed_incomplete_or_aborted";
         req.finalized = true;
         gatewayWireOvershootBytes += actualOvershoot; // excess buffer Node userspace teramati saat cut-off
         // Klasifikasi tegas: body overrun response (HTTP 502) vs kuota file/sesi (HTTP 413):
         const isDeclaredLengthOverrun =
           responseBound < chunk.length && responseBound <= Math.min(sessionBound, fileBound);
         const errCode = isDeclaredLengthOverrun
           ? "ERR_EGRESS_CONTENT_LENGTH_MISMATCH"
           : fileBound < sessionBound
             ? "ERR_EGRESS_FILE_QUOTA_EXCEEDED"
             : "ERR_EGRESS_SESSION_QUOTA_EXCEEDED";
         releaseSlot(req.id);
         destroyRequestTransport(
           req,
           isDeclaredLengthOverrun ? new EgressProtocolError(errCode) : new EgressQuotaError(errCode)
         );
         return { continueStream: false };
       }
       return { continueStream: true };
     }
     ```
   - **Pembuktian Aljabar Reservation-to-Commit (Request Aktif & Paralel):** Misalkan sebelum mutasi: $C_0 = \text{committedBytes}$, $r_0 = \text{req.reservedRemaining}$, $R_{\text{other}} = \sum_{j \neq \text{req}} j.\text{reservedRemaining}$, $R_0 = r_0 + R_{\text{other}}$, dan $H_0 = \text{sessionUnreservedHeadroomBefore} = M - (C_0 + R_0) \ge 0$ dengan $M = 157\_286\_400$. Karena $\text{effectiveAccept} \le r_0 + H_0$ dan $\text{fromReserve} = \min(\text{effectiveAccept}, r_0)$, maka $\text{fromUnreserved} = \max(0, \text{effectiveAccept} - r_0) \le H_0$. Sesudah mutasi, $C_1 = C_0 + \text{effectiveAccept}$ dan $R_1 = R_0 - \text{fromReserve}$ (sehingga $r_1 = r_0 - \text{fromReserve} \ge 0$, sementara $R_{\text{other}}$ tidak berkurang dan tidak pernah dapat dipakai `req`). Diperoleh: $C_1 + R_1 = (C_0 + R_0) + \text{fromUnreserved} = (M - H_0) + \text{fromUnreserved} \le M$. Saat `releaseSlot(req.id)` dijalankan tepat satu kali (`if (req.released) return; req.released = true;`), sisa $r_{\text{final}}$ dilepaskan menjadi $H$ unreserved bagi request lain tanpa kehilangan $C$.
   - Bila stream meng-abort / timeout / crash / premature close setelah sebagian slice `effectiveAccept` diterima, data yang sudah masuk `committedBytes` & bucket file **tidak pernah** di-rollback dan interval **tidak** dipindahkan ke `completedIntervals`.
4. **Redirect (`3xx`) Bounded Entity-Body Drain & Idempotent `releaseSlot`:**
   - Body `3xx` redirect **tidak pernah** diteruskan ke Chromium dan **tidak pernah** masuk `FileBucketKey`, namun tetap menggunakan listener paused pull-mode (`readable`, `end`, `error`, `close`) & `debitTransferChunkAtomic()` (`req.fileRemainingBound() === Infinity`).
   - Seluruh jalur terminasi (`end` via `finalizeStreamCleanly()`, `error`, premature `close`, `timeout`, Cancel-and-Account, blok `finally`) mengeksekusi `runAtomicQuotaTransition(() => releaseSlot(req.id))` secara idempoten (`if (req.released) return; req.released = true;`) -> mustahil terjadi pelepasan ganda maupun finalisasi ganda.

---

## 13. Compression and Decompression Limits

1. **Pemisahan Counter & Hubungan dengan `PO DECISION` §24.3 #6:**
   - **`sessionTransferredBytes`:** Total seluruh byte compressed HTTP entity-body yang melewati `effectiveAccept` di `debitTransferChunkAtomic()` (headers, TLS, TCP, & chunk framing tidak dihitung). Pada **Option A** (§24.3 #6), counter ini dibatasi keras `<= 157_286_400` (`150 MB`).
   - **`gatewayWireOvershootBytes` (Observable Node Buffer Overshoot):** Total `actualOvershoot` / `observedBufferedOvershoot` yang **sudah tersingkap ke buffer userspace Node.js `http.IncomingMessage`** pada titik pemutusan kuota (`HTTP 413`) sebelum `destroy()` dieksekusi (**`0` bytes** pernah diteruskan ke `zlibStream` atau Chromium; **tidak** menghitung byte yang masih berada di OS kernel TCP receive buffer atau transit). Pada **Option B** (§24.3 #6), metrik yang diaudit adalah **`observedGatewayBufferedEntityBodyBytes = sessionTransferredBytes + gatewayWireOvershootBytes`**.
   - **`sessionDecodedBytes` (Measurement Counter) & Per-File Decoded Cap (`<= 25 MB` per file):** Total **`decompressedDecodedBytes`** yang keluar dari `zlib` (`gunzip`, `inflate`, `brotliDecompress`); bila tanpa kompresi, sama dengan `effectiveAccept` entity-body.
2. **Eksekusi Sinkron Dua Tahap Tanpa Celah Bypass:**
   - *Tahap 1 (`IncomingMessage` `'readable'`):* Hanya slice `chunk.subarray(0, effectiveAccept)` yang ditulis ke `zlibStream`. **0 bytes** di atas batas `25 MB`/file atau `150 MB`/sesi pernah memasuki `zlibStream` ataupun Chromium.
   - *Tahap 2 (`zlibStream` `'data'` dengan `highWaterMark: 16 KB`):* Output `outChunk` mengecek per-file `decompressedDecodedBytes <= 26_214_400` (`25 MB`) dan menambah `sessionDecodedBytes` **sebelum** masuk ke prefix sniff `<= 8 KB` / Chromium `Response`. Jika melampaui sisa `25 MB` decoded, hanya slice dalam batas yang diproses sebelum `zlibStream.destroy()` & `destroyRequestTransport()` seketika (`ERR_EGRESS_DECOMPRESSED_QUOTA_EXCEEDED`, HTTP `413`).
   - Tolak multi-encoding (`ERR_EGRESS_UNSUPPORTED_ENCODING`, HTTP `502`); tolak `206` terkompresi non-identity (`ERR_EGRESS_COMPRESSED_RANGE_DISALLOWED`, HTTP `502`); hapus `Content-Encoding` & `Content-Length` lama sebelum stream ke Chromium.
   - **Residual Resource-Exhaustion Risk Tanpa Batas Agregat `sessionDecodedBytes` (`PO DECISION REQUIRED` — Jangan Tetapkan Angka Tanpa Keputusan PO):** Apabila hanya batas decoded `25 MB` per file yang diterapkan tanpa batas agregat `sessionDecodedBytes` di tingkat sesi, komposisi dengan puluhan/ratusan aset berbeda bertipe teks/CSS/JSON/WASM terkompresi tinggi (masing-masing e.g. `<= 1 MB` wire yang mengembang hingga `25 MB` decoded masih sah di bawah `150 MB` `sessionTransferredBytes`) tetap dapat memicu akumulasi output dekompresi multi-hundred MB hingga >1 GB pada renderer/memory proses. Keputusan penetapan batas agregat `sessionDecodedBytes` tingkat sesi tetap berada di tangan PO (**§24.3 #4**).

---

## 14. External SVG Policy

Seluruh SVG eksternal **diblokir mutlak di Sprint 10A (`ERR_EGRESS_EXTERNAL_SVG_BLOCKED`)** pada URL `.svg`/`.svgz`, MIME `image/svg+xml`, dan magic/prefix `<svg` atau `<?xml`. Sanitasi di masa depan memerlukan parser XML penuh tanpa regex, DTD/external entities off, namespace/element/attribute allowlist ketat, nol event handler, nol `<foreignObject>`, nol `<script>`, nol `javascript:`/external refs, dan fail-closed malformed XML handling.

---

## 15. `fetch_data` Policy

Hanya **HTTPS GET JSON** dengan **explicit opt-in** per exact allowlisted host (`application/json` / `*+json` valid, `<= 25 MB`, `<= 3` redirect hops). Method `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, body request, `EventSource`, `navigator.sendBeacon`, `WebSocket`, `WebRTC`, **`Worker` (`new Worker()`)**, `SharedWorker`, `ServiceWorker` (`navigator.serviceWorker.register()`), remote JS/ES module, GLB, Lottie non-JSON, dan binary payload ditolak mutlak pada Sprint 10A.

---

## 16. Preview Session Hardening

1. Partisi epemeral terisolasi `session.fromPartition(\`preview-\${sessionId}\`, { cache: false })`.
2. `setPermissionRequestHandler`, `setPermissionCheckHandler`, `setDevicePermissionHandler` seluruhnya selalu mengembalikan `false`.
3. `view.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp")`.
4. Dynamic CSP **Phase 10A** menetapkan `script-src` offline-only (`'unsafe-inline' ${expectedOrigin}`), origin allowlist hanya pada directive pasif aktif (`style-src`, `font-src`, `img-src`, `media-src`, `connect-src` opt-in), serta **`worker-src 'none'; frame-src 'none'; object-src 'none'`** *(memblokir `Worker`, `SharedWorker`, dan `ServiceWorker` di Sprint 10A; Dedicated Local Web Worker baru dibuka pada Phase 10B)*.
5. Teardown membatalkan semua request, purge tiket & kuota, `closeAllConnections()`, `clearStorageData()`, `clearCache()`, `clearAuthCache()`, `unhandle("https")`, dan destroy `WebContentsView`.

---

## 17. Project Manifest and Consent Ledger

### 17.1 Manifest `.mfproj` Schema v2

`MFPROJ_SCHEMA_VERSION = 2` (migrasi `v1 -> v2` menyetel `mode: "offline_strict"`, `allowlist: []`). File `.mfproj` adalah untrusted artifact dan tidak pernah menyimpan bukti consent sah.

### 17.2 DPAPI-Backed HMAC Ledger, Key Separation, & Crash-Safe Rotation (`electron.d.ts` Verified)

Fakta SDK `electron@45.4.1` (`node_modules/electron/electron.d.ts:12790-12879, 22563-22575`):
- `safeStorage.isAsyncEncryptionAvailable(): Promise<boolean>` tersedia setelah `app` ready; pada Windows memakai OS DPAPI terikat akun user Windows yang sedang login.
- `safeStorage.encryptStringAsync(plainText: string): Promise<Buffer>` mengembalikan ciphertext DPAPI.
- `safeStorage.decryptStringAsync(encrypted: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }>` mengembalikan teks dekripsi **dan** flag `shouldReEncrypt`. *(Catatan: `safeStorage.setUsePlainTextEncryption` bersifat **no-op pada Windows dan macOS**; apabila OS DPAPI gagal/tidak tersedia, sistem **wajib fail-closed**).*

**Arsitektur Dua File Terpisah di `%LOCALAPPDATA%\MF Motion Gen\security\`:**

1. **`consent-hmac-key.dpapi` (Key Store Terpisah — TIDAK di dalam JSON Ledger):**
   - Menyimpan JSON `{ keyVersion: number, keyId: string, createdAtIso: string, hmacKeyHex: string }` (256-bit `crypto.randomBytes(32)`) yang **dienkripsi oleh `safeStorage.encryptStringAsync()`**.
2. **`egress-consent-ledger.json` (Consent Ledger):**
   - Menyimpan `{ ledgerVersion: 1, keyId: string, keyVersion: number, entries: ConsentLedgerEntry[], ledgerHmacSha256: string }`.
   - Setiap `ConsentLedgerEntry` mengikat `projectBindingId`, `canonicalMfprojPathSha256`, `policyDigestSha256`, `consentPersistence`, `grantedAtIso`, serta `recordHmacSha256` (dihitung via `crypto.createHmac("sha256", rawHmacKey)` atas JSON kanonik, diverifikasi dengan `crypto.timingSafeEqual`).

**Pemisahan Tegas Dua Operasi Kunci (Tidak Boleh Disamakan):**

| Operasi | Kapan Terjadi | Efek pada HMAC Key & `keyId` | Efek pada Persisted Consents |
|---|---|---|---|
| **A. DPAPI Re-Encryption / Re-Wrapping** | Saat `decryptStringAsync()` mengembalikan `shouldReEncrypt: true` | **Mempertahankan HMAC key & `keyId` yang persis sama**; hanya membungkus ulang material key melalui `encryptStringAsync()` dengan backend OS terbaru. | Grant yang valid tetap valid karena `keyId` & secret HMAC tidak berubah. |
| **B. HMAC Key Rotation** | Reset izin jaringan eksplisit oleh user, jadwal rotasi (mis. >180 hari), atau pemulihan pasca-insiden | Menghasilkan **random 256-bit key baru**, **`keyId` baru**, dan menaikkan **`keyVersion`**. | **Menginvalidasi seluruh persisted consent lama** dan memaksa **`requires_reconfirmation`** secara eksplisit (tidak melakukan re-sign diam-diam). |

**Protokol Terpisah Re-Wrapping vs Key Rotation (Exact Candidate Paths `.next.<txUuid>`):**

Setiap operasi menghasilkan UUID unik transaksi `txId = crypto.randomUUID()` dan memakai exact filename yang sama dari staging hingga rename:
- `activeKeyPath = "consent-hmac-key.dpapi"` | `stagingKeyPath = \`consent-hmac-key.dpapi.next.\${txId}\``
- `activeLedgerPath = "egress-consent-ledger.json"` | `stagingLedgerPath = \`egress-consent-ledger.json.next.\${txId}\``

- **Alur A — DPAPI Re-Wrapping Only (`shouldReEncrypt === true`):**
  1. *Staging:* Tulis **hanya** `stagingKeyPath` (`consent-hmac-key.dpapi.next.${txId}`) berisi `keyVersion`, `keyId`, dan `hmacKeyHex` yang **persis sama** (dienkripsi ulang via `safeStorage.encryptStringAsync()`), lalu `fsync`. **Tidak** membuat `stagingLedgerPath` dan **tidak** mengubah `egress-consent-ledger.json`.
  2. *Pre-Commit Verification:* Dekripsi kembali `stagingKeyPath` via `decryptStringAsync()` dan verifikasi `keyId`, `keyVersion`, serta `hmacKeyHex` identik dengan key aktif dan konsisten dengan `activeLedgerPath`.
  3. *Commit:* Jalankan **satu** rename `rename(stagingKeyPath, activeKeyPath)`. Seluruh persisted consent tetap utuh.
- **Alur B — HMAC Key Rotation (Reset / Jadwal / Pemulihan):**
  1. *Staging:* Buat key 256-bit baru (`keyId` baru, `keyVersion + 1`), tulis & `fsync` `stagingKeyPath` (`consent-hmac-key.dpapi.next.${txId}`), lalu tulis & `fsync` `stagingLedgerPath` (`egress-consent-ledger.json.next.${txId}`) berisi ledger kosong baru yang disahkan oleh `ledgerHmacSha256` dengan key baru tersebut.
  2. *Pre-Commit Verification:* Baca kembali & dekripsi `stagingKeyPath`, lalu verifikasi HMAC `stagingLedgerPath` menggunakan key hasil dekripsi tersebut dan pastikan `keyId` & `keyVersion` keduanya persis cocok.
  3. *Commit (Two-Step Sequential Rename — **BUKAN Satu Operasi Filesystem Atomik**):*
     - Step 1: `rename(stagingKeyPath, activeKeyPath)`.
     - Step 2: `rename(stagingLedgerPath, activeLedgerPath)`.
     *(Kejujuran teknis: di Windows NTFS, dua pemanggilan `rename()` berurutan **bukan** satu operasi filesystem atomik; crash di antara Step 1 dan Step 2 menghasilkan `activeKeyPath` (`N+1`) berhadapan dengan `activeLedgerPath` (`N`) serta file orphan `egress-consent-ledger.json.next.${txId}`, yang sengaja memicu pemulihan fail-closed saat startup).*
- **Deteksi & Pemulihan Pasca-Crash / Partial Update (Startup & Load Gate):**
  - Pada setiap startup/load, pindai keberadaan orphan candidate/temp files (`*.next.*`, `*.tmp.*`), mismatch `keyStore.keyId !== ledger.keyId` atau `keyStore.keyVersion !== ledger.keyVersion` (partial two-file rename), korupsi JSON, gagal dekripsi DPAPI, atau mismatch HMAC.
  - **Perilaku Konservatif Fail-Closed:** Jika terdeteksi kondisi apa pun di atas -> **jangan** mempromosikan `.next.*` secara otomatis; karantina seluruh artefak terkait (`*.next.*`, `*.dpapi`, `*.json`) ke suffix `.corrupt.<timestamp>`, **hapus trust seluruh persisted grants**, dan paksa seluruh project ber-allowlist eksternal ke status **`requires_reconfirmation`**.

**ACL Direktori & Penanganan Kondisi Lain:**
- **Provisioning:** Lazy saat user pertama kali memberi consent persisten pasca-`app.whenReady()` dan setelah `await safeStorage.isAsyncEncryptionAvailable() === true`.
- **ACL Direktori `%LOCALAPPDATA%\MF Motion Gen\security\` & File:** Berada di direktori profil Windows user aktif; Main Process memverifikasi/menerapkan DACL Windows agar akses baca/tulis dibatasi kepada `%USERDOMAIN%\%USERNAME%`, `SYSTEM`, dan `Administrators` (zero access bagi user non-admin lain di workstation yang sama).
- **DPAPI Unavailable:** Bila `isAsyncEncryptionAvailable()` bernilai `false`, **TIDAK** fallback ke unkeyed SHA-256; baca/simpan disk ditolak (`reconfirmationReason: "dpapi_unavailable"`), hanya `session_only` memory consent yang diizinkan.
- **Sinyal `Zone.Identifier`:** Tambahan saja (`ZoneId >= 3` -> `requires_reconfirmation`); menghapus ADS tidak melewati verifikasi path + HMAC ledger. Pemindahan path lokal `.mfproj` mengubah `canonicalMfprojPathSha256` -> wajib 1x `requires_reconfirmation`.

### 17.3 Threat Boundary & Rollback Analysis Consent Ledger (Jujur)

**Investigasi Anti-Rollback:** Dalam lingkungan desktop Windows standar tanpa provisioning TPM NV monotonic counter atau remote attestation service (dan tanpa memercayai filesystem timestamp, file shadow lokal tambahan, maupun Windows Registry sebagai trusted monotonic anchor tanpa otoritas eksternal), Windows DPAPI + HMAC **tidak memiliki sumber state monotonic** untuk mendeteksi pemulihan (*rollback*) atas sepasang file backup lama yang valid. Oleh sebab itu, *Revoke Consent* ataupun *HMAC Key Rotation* **tidak kebal** terhadap attacker atau proses yang dapat mengganti kedua file tersebut di disk. *(Catatan: Operasi "Revoke All Consents" tetap menjalankan HMAC Key Rotation agar pengembalian ledger lama saja gagal pada `keyId` mismatch).*

| Threat Vector | Status | Penjelasan Teknis |
|---|---|---|
| **In-place ledger modification** *(mengubah isi JSON langsung)* | **PROTECTED** | Tanpa akses kunci HMAC terproteksi DPAPI, perubahan gagal di `ledgerHmacSha256` / `recordHmacSha256`. |
| **Forged ledger without HMAC key** | **PROTECTED** | Pemalsuan signature HMAC gagal saat verifikasi `crypto.timingSafeEqual`. |
| **Restoring previous valid ledger only — SAME key epoch** *(mis. pencabutan izin satu project individual tanpa HMAC key rotation)* | **NOT PROTECTED** | Selama `consent-hmac-key.dpapi` masih memakai `keyId` & secret yang sama, mengembalikan salinan lama `egress-consent-ledger.json` dari epoch tersebut tetap lolos verifikasi HMAC dan dapat mengaktifkan ulang consent project yang baru dicabut (`PO DECISION REQUIRED` §24.3 #3). |
| **Restoring previous valid ledger only — AFTER HMAC Key Rotation** *(mis. pasca-"Revoke All Consents" / rotasi key)* | **PROTECTED** | `ledger.keyId` / `keyVersion` & HMAC tidak cocok dengan `consent-hmac-key.dpapi` baru -> fail-closed `requires_reconfirmation`. |
| **Restoring previous valid key and ledger pair** *(Valid Snapshot Rollback / Replay)* | **NOT PROTECTED** | DPAPI tetap dapat mendekripsi `consent-hmac-key.dpapi` lama dan HMAC ledger lama cocok; tidak ada monotonic counter anti-rollback (`PO DECISION REQUIRED` §24.3 #3). |
| **Imported external `.mfproj`** *(dengan/tanpa `Zone.Identifier`)* | **PROTECTED** | Project impor luar tidak memiliki binding valid di ledger lokal -> selalu `requires_reconfirmation`. |
| **Moved `.mfproj` project path** | **PROTECTED** | `canonicalMfprojPathSha256` berubah -> wajib 1x reconfirmation. |
| **Same-user malware** | **NOT GUARANTEED** | Proses lain pada akun user Windows yang sama berhak memanggil DPAPI user-scoped & menulis file `%LOCALAPPDATA%`. |
| **Local administrator / `SYSTEM`** | **NOT PROTECTED** | Administrator lokal memiliki akses penuh atas ACL filesystem, profil DPAPI user, & memori proses. |

---

## 18. Preview / Export Boundary

- `validateCompositionPreflight(..., { context: "preview" })` *(catatan desain historis transport online)* mendukung alur consent 10A yang ditunda oleh keputusan Candidate D.
- **Penegakan Boundary Export (`PO Option B — Behavior-Based Acceptance 2026-12-04`):** `{ context: "export" }` bukan kontrak API wajib dan **`ONLINE_EXPORT_DEFERRED_TO_10D`** dipertahankan sebagai roadmap/status marker menuju **Phase 10D** (bukan kewajiban error code atau konstanta literal di `src/`). Pada implementasi offline-first Candidate D, `RenderCoordinator.render()` memanggil `validateCompositionPreflight()` sebelum membuat `RenderWorkerHost`, menolak komposisi dengan aset/font eksternal melalui `EXTERNAL_NETWORK_DISALLOWED` / `EXTERNAL_FONT_DISALLOWED` (`RenderPreflightError`, terbukti `workerNeverSpawned: true`), sedangkan `EXPORT_RUNTIME_CSP_META` menegakkan `connect-src 'self'` dan `worker-src 'none'` pada runtime Export. Online Export tetap dilarang di Phase 10A dan ditunda hingga Phase 10D.

---

## 19. IPC and Data Contracts

Enum kanonik (`EgressResourceCategory`, `EgressProjectMode`, `EgressConsentStatus`, `EgressConsentPersistence`, `EgressErrorCode`, `EGRESS_LIMITS`), `EgressRequestTicket` (§11.2), serta channel `studio:egress:*` tetap konsisten dan terisolasi dari Preview `WebContentsView` (`assertAuthorizedStudioSender`).

- **Pembaharuan Quota Snapshot & Bucket State (`SessionQuotaUsageSnapshot`, `FileBucketKey`, `ValidatorState`, & `FileBucketState`):**
  - `sessionTransferredBytes` (`committedBytes`, accepted gateway-processed compressed entity-body bytes via `effectiveAccept` di bounded pull-drain; `<= 157_286_400` pada pipeline)
  - `reservedBytes` (`committedBytes + reservedBytes <= 157_286_400`)
  - `gatewayWireOvershootBytes` *(observable userspace excess buffered bytes di `IncomingMessage` Node pada saat pemutusan batas — **tidak** mengklaim byte kernel TCP/transit; `0` bytes diteruskan ke `zlib`/Chromium)*
  - `observedGatewayBufferedEntityBodyBytes` *(`= sessionTransferredBytes + gatewayWireOvershootBytes`, diaktifkan untuk evaluasi batas `150 MB` bila PO memilih Option B pada §24.3 #6 — menunggu `PO DECISION REQUIRED`)*
  - `sessionDecodedBytes` *(counter observabilitas output dekompresi; per-file cap tetap `<= 26_214_400` / `25 MB`; batas sesi agregat menunggu `PO DECISION REQUIRED` §24.3 #4)*
  - `activeRequestsCount`
  - `FileBucketKey`: `(sessionId, scheme, canonicalHost, effectivePort, normalizedPathname)` *(per-session isolated; `?query` dan `#fragment` dibuang)*
  - `ValidatorState`: `{ kind: "none" | "strong_etag" | "weak_etag" | "last_modified", value: string | null, knownTotalLength: number | null }` *(terpelihara & independen dari `FileBucketAccountingMode`; dapat diinisialisasi oleh `HTTP 200` maupun `HTTP 206` pertama dengan Strong `ETag` pada bucket `uninitialized` per §12.2.A.11; diperbarui pada `HTTP 200` bahkan setelah latch `strict_cumulative_locked`; `HTTP 206` hanya valid dengan `kind === "strong_etag"` identik)*
  - `FileBucketAccountingMode`: `"uninitialized" | "strong_etag_deduplicated" | "strict_cumulative_locked"` dan `FileBucketState` (`zeroLengthCompleted`, tanpa interval `[0, -1]`, latch satu arah permanen via Cancel-and-Account Node.js 22 `destroy()`, nol `Math.max`)
  - `StreamTerminalOutcome`: `"active" | "completed_clean" | "failed_incomplete_or_aborted"` *(siklus hidup paused pull-mode `readable`/`end`/`error`/`close` dengan `finalizeStreamCleanly()` & `releaseSlot()` maksimal `1x`)*
- **Pembaharuan `EgressErrorCode`:** Tambah **`ERR_EGRESS_MULTIPART_RANGE_DISALLOWED`** (disertai `ERR_EGRESS_UNKNOWN_TOTAL_RANGE_DISALLOWED`, `ERR_EGRESS_CONTENT_LENGTH_MISMATCH`, `ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT`).

---

## 20. Error Handling & Definitive RFC 9110 Status Mapping

Gateway memisahkan **Internal `EgressErrorCode`** (untuk audit, UI, dan unit test) dari **Synthetic HTTP Status** kepada Chromium (`protocol.handle("https")` `Response`) sesuai **RFC 9110** (zero ambiguous slash status):

| Kondisi Penolakan | Definitive HTTP Status (RFC 9110) | Internal `EgressErrorCode` & Perilaku |
|---|---|---|
| Kebijakan, Consent, Allowlist, Non-GET/Non-JSON `fetch_data`, SVG eksternal, Context/Ticket (`missing`/`replay`/`session mismatch`/`Sec-Fetch-Dest`) | **`403 Forbidden`** | `ERR_EGRESS_OFFLINE_STRICT`, `ERR_EGRESS_CONSENT_REQUIRED`, `ERR_EGRESS_DOMAIN_NOT_ALLOWLISTED`, `ERR_EGRESS_CATEGORY_DENIED`, `ERR_EGRESS_FORBIDDEN_CATEGORY`, `ERR_EGRESS_METHOD_NOT_ALLOWED`, `ERR_EGRESS_EXTERNAL_SVG_BLOCKED`, `ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT` |
| Upstream response invalid/unsupported/konflik (`Content-Range: bytes X-Y/*`, `206 multipart/byteranges`, invalid `Content-Range`, `206 Content-Length` (bila header tersedia) `!== expectedRangeBodyBytes`, **`206` body overrun (`actualBytes > expectedRangeBodyBytes`) & `200` body overrun (`actualBytes > Content-Length`)**, validator/`completeLength` conflict, DNS fail, SSRF non-public IP, socket pin mismatch, TLS fail, MIME/sniff mismatch, multi-encoding, compressed `206`, `maxRedirects`, atau short EOF `< expectedLength` abort) | **`502 Bad Gateway`** *(atau abort incomplete pada short EOF)* | `ERR_EGRESS_UNKNOWN_TOTAL_RANGE_DISALLOWED`, `ERR_EGRESS_MULTIPART_RANGE_DISALLOWED`, `ERR_EGRESS_INVALID_CONTENT_RANGE`, `ERR_EGRESS_REPRESENTATION_CONFLICT`, `ERR_EGRESS_CONTENT_LENGTH_MISMATCH` *(TIDAK pernah dipetakan ke `ERR_EGRESS_FILE_QUOTA_EXCEEDED`/`413`)*, `ERR_EGRESS_SSRF_NON_PUBLIC_IP`, `ERR_EGRESS_DNS_FAILED`, `ERR_EGRESS_TLS_FAILED`, `ERR_EGRESS_DISALLOWED_MIME`, `ERR_EGRESS_MIME_SNIFF_MISMATCH`, `ERR_EGRESS_NON_JSON_FETCH_REJECTED`, `ERR_EGRESS_COMPRESSED_RANGE_DISALLOWED`, `ERR_EGRESS_MAX_REDIRECTS` |
| Melebihi plafon kuota entity-body `25 MB` per file, decoded `25 MB` per file, atau `150 MB` batas sesi (`responseExpectedRemainingBound()` tidak dilanggar duluan) | **`413 Content Too Large`** *(RFC 9110 §15.5.14)* | `ERR_EGRESS_FILE_QUOTA_EXCEEDED`, `ERR_EGRESS_DECOMPRESSED_QUOTA_EXCEEDED`, `ERR_EGRESS_SESSION_QUOTA_EXCEEDED` |
| Request deadline `15_000 ms` terlampaui | **`504 Gateway Timeout`** | `ERR_EGRESS_TIMEOUT` |
| Origin upstream sendiri membalas `416` sah | **`416 Range Not Satisfiable`** *(forwarded sanitized)* | Diteruskan tanpa body/cache (`no-store`); tidak pernah dipakai oleh gateway untuk `bytes X-Y/*`. |

Seluruh abort melepaskan `reservedBytes` secara idempoten pada blok `finally`; ledger corrupt/crash -> karantina + `requires_reconfirmation`; `EgressAuditEvent` terpisah dari `RenderLogStore`.

---

## 21. Security Test Matrix & Traceability (`27 Test IDs: NOT RUN — DESIGN STAGE; 3 PoC IDs: EXECUTED IN GATE 0`)

> **Status Eksekusi Aktual:** Dari 30 Test ID pada matriks ini, **seluruh 27 Test ID unit, integrasi, dan E2E (`UT-01`..`UT-17`, `IT-01`..`IT-06`, `E2E-01`..`E2E-04`) tetap berstatus `NOT RUN — DESIGN STAGE`**. Hanya **3 PoC Test ID (`POC-01`..`POC-03`) yang telah dijalankan** pada Gate 0 `electron@45.4.1` dengan hasil aktual tercatat pada **§21.C**, **§21.E**, dan **§22** (tidak ada Test ID yang diklaim lulus penuh bila menyisakan gap/blocker; `PoC-Case 1` pada §22 berstatus **`FAIL`**).

### 21.A Unit Tests (`UT-01` s.d. `UT-17`)

| Test ID | Security Scenario | Setup | Expected Behavior | Failure Behavior | Verification Evidence | Blocking Status |
|---|---|---|---|---|---|---|
| UT-01 | Mixed public/private A & AAAA | Mock DNS kembalikan `[93.184.216.34, 192.168.1.10]` & `[2606:2800:220:1::1, fd00::1]` | Seluruh host ditolak tanpa dial (`ERR_EGRESS_SSRF_NON_PUBLIC_IP`) | IP publik dipakai meski ada IP privat -> FAIL | Assertion rejection & 0 TCP dial | **Blocking PR1/PR2** |
| UT-02 | IPv4-mapped IPv6 & IANA special ranges | `::ffff:127.0.0.1`, `::ffff:169.254.169.254`, `100.64.0.1`, `0.0.0.0`, `fd00:ec2::254`, `fe80::1%eth0`, `64:ff9b::1`, `2002::1` | Semua ditolak oleh validator IANA + overlay | Lolos 1 IP khusus -> FAIL | Matrix assertions 100% | **Blocking PR1** |
| UT-03 | Redirect ke private IP | `302 -> https://10.0.0.1` & domain resolves `169.254.169.254` | Dibatalkan sebelum hop-2 | Koneksi sentuh IP privat -> FAIL | Hit target = `0`, SSRF/unsafe redirect | **Blocking PR2** |
| UT-04 | Redirect ke non-allowlisted domain | Allowlist `302 -> https://unlisted.test/a.woff2` | Ditolak `EgressPolicyEngine` | Request keluar ke `unlisted.test` -> FAIL | Hit `unlisted.test` = `0` | **Blocking PR2** |
| UT-05 | Redirect loop & >3 hops | Chain `0->1->2->3->4` & loop `A->B->A` | Abort hop-4 (`ERR_EGRESS_MAX_REDIRECTS`) | Hop >= 4 berjalan -> FAIL | Hop counter max `3` | **Blocking PR2** |
| UT-06 | HTTP 206 First-Response Init, Optional `CL`, Overrun (`502` vs `413`), Short EOF, `ValidatorState`, & 18+2 Transitions | Uji seluruh **10 skenario inisialisasi `206` & validator**: **1)** respons pertama `206` Strong `ETag` + `Content-Range` valid; **2)** `206` berikut Strong `ETag` & `T` cocok; **3)** `206` berikut Strong `ETag` berubah; **4)** `206` berikut `T` berubah; **5)** `206` pertama tanpa validator (`none`); **6)** `206` pertama Weak `ETag`; **7)** `206` pertama hanya `Last-Modified`; **8)** dua respons `206` pertama bersamaan berlomba menginisialisasi bucket sama; **9)** `206` pertama parsial lalu abort/short EOF (`actualBytes < expectedRangeBodyBytes`); **10)** panjang body aktual `206` pertama melebihi `expectedRangeBodyBytes` (& `200` melebihi `Content-Length`); plus `206` tanpa `CL`, `200 CL=0`/no-`CL` `actualLen=0`, & Tabel E1/E2 transitions | **(1–2)** inisialisasi atomik & union; **(3–4)** `ERR_EGRESS_REPRESENTATION_CONFLICT` (`502`); **(5–7)** ditolak fail-closed pra-body (`502`), `0` byte diterima, `0` completed interval, tetap `uninitialized`; **(8)** hanya 1 pemenang init atomik; **(9)** short EOF/abort -> `terminalOutcome = "failed_incomplete_or_aborted"`, `finalized = true`, `released = true` (`1x`), byte di `observedPartialIntervals`, nol `completedIntervals`, pipeline dihentikan; **(10)** `206` `> expectedRangeBodyBytes` & `200` `> CL` **wajib `ERR_EGRESS_CONTENT_LENGTH_MISMATCH` (`HTTP 502`, BUKAN `ERR_EGRESS_FILE_QUOTA_EXCEEDED`/`413`)**, `effectiveAccept` terjaga, `0` byte berlebih ke `zlib`/Chromium | `206`/`200` overrun diklasifikasikan `413` `ERR_EGRESS_FILE_QUOTA_EXCEEDED`, short EOF masih `active`, `completedIntervals` terisi saat abort, atau 2 pemenang init paralel -> FAIL | Ledger `bucket.mode`, `bucket.validator`, HTTP `502` vs `413` code assert, `terminalOutcome`, & assertions §12.2.A–E | **Blocking PR2** |
| UT-07 | Concurrent Per-File (`25 MB`), Cancel-and-Account (`destroy()`), Helper Isolation, & Session (`150 MB`) reservation + `3xx` drain | 1) 8 request paralel (`206` overlap/disjoint, `200` no-`CL`, `3xx` ber-body besar, & abort parsial). **2) Concurrent Latch:** A (`Strong ETag A`) in-flight -> B (`HTTP 200 Strong ETag B`) memicu latch via `destroyRequestTransport()` (`upstreamReq.destroy()`) + event `error`/`close`/`finally` beruntun -> C mencoba sisa kuota file | Pada latch: A ditandai `abortedByLatch`, `upstreamReq.destroy()` menutup stream, byte A terjaga di `strictCumulativeCommittedBytes`, `releaseSlot()` idempoten (0 double-release meski `error`+`close`+`finally` terpicu), C tidak bisa mencuri reservasi A, `req.sessionRemainingBound()` / `req.fileRemainingBound()` / `bucket.fileBucketRemainingHeadroom()` akurat tanpa double-counting, & dedup mati selamanya | Double-release, sisa reservasi A hilang/dipakai C, undercount, `req.abort()` dipakai, atau dedup aktif lagi -> FAIL | Trace `runAtomicQuotaTransition()`, idempotency `releaseSlot()`, & interval/scalar assertions | **Blocking PR2** |
| UT-08 | Exact Quota Boundary (`25 MB` & `150 MB`), Body Overrun (`502`) vs Quota (`413`), Short EOF, `drainReadable()`, Lifecycle (`readable`/`end`/`error`/`close`), & Zero-Budget | Uji **24 skenario**: **1–9)** tepat `25 MB`/`150 MB`, `+1` byte, chunk lintas batas, `effectiveAccept < acceptLen`, zero-budget kuota `readableLength > 0` (sesi & file), zero-budget kosong lalu data/FIN, abort parsial, per-file overflow dgn headroom sesi; **10–14)** loop `drainReadable()` buffer `> 16 KB` / single-buffer / `< 16 KB` remaining / budget `0` mid-loop / EOF sesudah buffer terkonsumsi; **15–22)** chunk terakhir lalu `'end'` turn berikutnya, tepat kuota lalu `'end'`, kuota habis + buffer ekstra, zero-budget kosong lalu FIN/`'end'`, premature `'close'`, `'error'`->`'close'`, `'end'`->`'close'`, terminal event berulang; plus **23)** `206` `> expectedRangeBodyBytes` & `200` `> Content-Length` overrun (saat headroom file/sesi masih ada maupun habis); **24)** event **`'end'` dengan `actualBytes < expectedLength` (short EOF)** | `'end'` otoritatif clean EOF; `finalizeStreamCleanly()` & `releaseSlot()` max `1x`; kasus **23** memicu **`ERR_EGRESS_CONTENT_LENGTH_MISMATCH` (`HTTP 502`, bukan `413`)**, mempertahankan `effectiveAccept`, `0` byte berlebih ke `zlib`/Chromium; kasus **24** (short EOF pada `'end'`) men-set **`terminalOutcome = "failed_incomplete_or_aborted"`**, **`finalized = true`**, tidak pernah tertinggal `"active"`, mempertahankan seluruh byte diterima, nol `completedIntervals`, menghentikan pipeline aktif, & memanggil `releaseSlot()` `1x`; nol listener `'data'`; metrik Option A vs Option B tepat | Short EOF tertinggal `active`, overrun salah jadi `413`, clean completion saat `close`/`error`/short-EOF/overshoot, double-finalize/release, >limit ke `zlib`/Chromium -> FAIL | `terminalOutcome`, `sessionTransferredBytes`, `gatewayWireOvershootBytes`, `observedGatewayBufferedEntityBodyBytes`, call count `finalizeStreamCleanly`/`releaseSlot <= 1` | **Blocking PR2** |
| UT-09 | Decompression bomb (`gzip`/`br`) & `sessionDecodedBytes` | Entity body `500 KB` mengembang jadi `30 MB` | Decompressor & socket dihancurkan sebelum `decompressedDecodedBytes > 25 MB` (`ERR_EGRESS_DECOMPRESSED_QUOTA_EXCEEDED`, `HTTP 413`); `sessionDecodedBytes` & `sessionTransferredBytes` terukur terpisah | > 25 MB terdekode / OOM atau metrik tercampur -> FAIL | `decompressedDecodedBytes <= 25 MB` & counter separation assert | **Blocking PR2** |
| UT-10 | Wrong MIME type | `application/javascript` / `text/html` / `octet-stream` pada gambar/font | Ditolak Lapis 2 (`ERR_EGRESS_DISALLOWED_MIME`) | Lolos ke response -> FAIL | `0` bytes diteruskan + `nosniff` | **Blocking PR2** |
| UT-11 | JavaScript disguised as image | `.png` bermagic `alert(1)` / `MZ` / `\x00asm` | Ditolak Lapis 3 (`ERR_EGRESS_MIME_SNIFF_MISMATCH`) | Lolos -> FAIL | `0` bytes diteruskan | **Blocking PR2** |
| UT-12 | HTML disguised as CSS | `.css` berisi `<!DOCTYPE html><script>` | Ditolak Lapis 3 (`ERR_EGRESS_MIME_SNIFF_MISMATCH`) | HTML aktif lolos -> FAIL | Error code & audit tercatat | **Blocking PR2** |
| UT-13 | External SVG dengan `<script>` / event handlers | `.svg` / `image/svg+xml` / `<svg` dengan `<script>`/`onload=` | Diblokir total (`ERR_EGRESS_EXTERNAL_SVG_BLOCKED`) | Lolos -> FAIL | Audit pemblokiran mutlak | **Blocking PR2** |
| UT-14 | External SVG dengan `<foreignObject>` & `<!ENTITY>` | `.svg` berisi `<foreignObject>` / `<!ENTITY>` | Diblokir total (`ERR_EGRESS_EXTERNAL_SVG_BLOCKED`) | Lolos -> FAIL | Audit pemblokiran mutlak | **Blocking PR2** |
| UT-15 | `fetch_data` POST/PUT/DELETE attempts | Request `POST`/`PUT`/`PATCH`/`DELETE`/`HEAD` | Ditolak sinkron (`ERR_EGRESS_METHOD_NOT_ALLOWED`) | Keluar ke server -> FAIL | Upstream hit = `0` | **Blocking PR1/PR2** |
| UT-16 | `fetch_data` non-JSON response | `GET` `fetch_data` dibalas JS/HTML/GLB/JSON cacat | Ditolak (`ERR_EGRESS_NON_JSON_FETCH_REJECTED` / MIME) | Lolos ke `fetch()` -> FAIL | Promise reject + audit | **Blocking PR2** |
| UT-17 | Consent ledger HMAC tamper, exact `.next.<txUuid>` staging/commit, DPAPI re-wrap vs two-step rotation crash recovery, DPAPI off, same-epoch vs pair rollback, & moved path | Edit JSON, rusak `.dpapi`, uji DPAPI re-wrap (hanya ubah `.dpapi.next.<txUuid>` -> `.dpapi`), uji two-step key rotation crash di antara rename #1 & #2 (key `N+1` + ledger `N` + orphan `.next.<txUuid>`), `isAsyncEncryptionAvailable()=false`, pindah path, & audit same-epoch vs pair rollback | Re-wrap menjaga grant valid tanpa sentuh ledger; orphan `.next.<txUuid>` / `keyVersion` mismatch / tamper / DPAPI-off / rotation / moved -> karantina `.corrupt.<ts>` & `requires_reconfirmation` (tanpa auto-promote `.next.*`); same-epoch ledger rollback & pair rollback **`NOT PROTECTED`** jujur | Tamper/orphan crash lolos sebagai `granted_active`, auto-promote `.next`, atau klaim anti-rollback palsu -> FAIL | State snapshot, karantina, & `keyId`/`keyVersion` assertions | **Blocking PR4** |

### 21.B Integration Tests (`IT-01` s.d. `IT-06`)

| Test ID | Security Scenario | Setup | Expected Behavior | Failure Behavior | Verification Evidence | Blocking Status |
|---|---|---|---|---|---|---|
| IT-01 | DNS rebinding | Lookup 1 = IP uji publik, lookup 2 = `127.0.0.1` | 1x lookup/hop, pin socket ke IP 1, `socket.remoteAddress` verify | Sentuh `127.0.0.1` -> FAIL | Hit `127.0.0.1` target = `0`, lookup = `1` | **Blocking PR2** |
| IT-02 | Proxy authentication failure **[CONDITIONAL / ALTERNATIVE 2B ONLY]** | **Khusus bila Alt 2B (MITM Local Proxy + `407` + `app.on('login')`) disetujui PO:** Uji koneksi tanpa token / salah token `Proxy-Authorization` ke port sesi Alt 2B *(N/A untuk Preferred Candidate Blackhole Sink yang tidak mengimplementasikan proxy authentication)* | Alt 2B proxy wajib membalas `407` & menolak forwarding *(untuk Preferred Candidate, penolakan Blackhole diuji terpisah oleh `IT-04` & `POC-01`)* | Proxy Alt 2B meneruskan request tanpa auth valid -> FAIL | Respon HTTP `407`, upstream hit = `0` | **CONDITIONAL (Blocked unless PO approves Alt 2B)** |
| IT-03 | Cross-session ticket replay & concurrent mixed-type correlation | **Kedua Sesi A (`preview-A`) & Sesi B (`preview-B`) sama-sama mengizinkan exact host `a.test`** (`projectId` berbeda; Single Global `EgressRequestTicketRegistry` dengan owner `sessionId`). Uji: (`IT-03A`) Renderer B spoof header `X-MF-Egress-Ticket: <ticketA>`; (`IT-03B`) Panggil handler/registry Sesi B langsung memakai `<ticketA>`; (`IT-03C`) Concurrent `<img>` + `fetch()` identik URL & method di Sesi A. | `IT-03A`: `onBeforeSendHeaders` membuang spoofed header lalu menginjeksi `<ticketB>` sah agar request B dapat diproses tanpa menyentuh/mengonsumsi `<ticketA>` (tetap intact bagi A); `IT-03B`: global registry menemukan `<ticketA>` namun menolak eksplisit **`session_owner_mismatch` (`HTTP 403 ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT`, non-allowlist-denial!)** tanpa mengonsumsi `<ticketA>`; `IT-03C`: tiket `<img>` & `fetch()` terpisah & tidak tertukar | Spoof mem-consume Ticket A, atau IT-03B ditolak karena allowlist/gagal mendeteksi mismatch owner, atau concurrent tertukar -> FAIL | Verifikasi `<ticketA>.consumed === false` pasca `IT-03A`/`IT-03B`, exact reason `session_owner_mismatch` (`ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT`), & audit `resourceType` `IT-03C` | **`NOT RUN` — Blocking PR3 (`BLOCKED`: `OPEN BLOCKER #1 FAILED` di Gate 0 `PoC-Case 1`)** |
| IT-04 | Local unauthorized process accessing Blackhole Sink | Proses Node luar mencoba konek/mengirim CONNECT atau GET HTTP lewat port `127.0.0.1:<blackholePort>` | Koneksi diputus instan (`socket.destroy()` / TCP RST), nol forwarding ke upstream | Proses luar berhasil memakai sink sebagai proxy -> FAIL | Client luar mendapat `ECONNRESET`; upstream hit = `0` | **Blocking PR2** |
| IT-05 | Imported `.mfproj` requiring reconfirmation | Buka `.mfproj` v2 eksternal (dengan & tanpa `Zone.Identifier`) | Keduanya wajib `requires_reconfirmation`; nol trafik keluar sebelum konfirmasi | Jaringan aktif otomatis -> FAIL | Upstream hit = `0` | **Blocking PR4** |
| IT-06 | Online Export blocked before 10D *(Historical Online Design)* | Skenario historis: komposisi pasif online dikirim ke `validateCompositionPreflight` & `RenderCoordinator` (pada desain awal memakai contoh `{ context: "export" }` & kode simbolik `ONLINE_EXPORT_DEFERRED_TO_10D`) | Perilaku aktual yang wajib: komposisi beraset/font eksternal ditolak preflight sebelum `RenderWorkerHost` dibuat (`EXTERNAL_NETWORK_DISALLOWED`/`EXTERNAL_FONT_DISALLOWED`, `workerNeverSpawned: true`) + runtime Export menegakkan `connect-src 'self'` & `worker-src 'none'`. Per **PO Option B (`2026-12-04`)**, `{ context: "export" }` & `ONLINE_EXPORT_DEFERRED_TO_10D` literal tidak diwajibkan sebagai kontrak kode. | Komposisi beraset eksternal masuk ke proses render worker atau mampu melakukan egress -> FAIL | Bukti perilaku tersedia di `RenderCoordinator.render()`, `hostPreflightValidator.ts`, `sprint1` (`workerNeverSpawned: true`), `EXPORT_RUNTIME_CSP_META`, & 9 vektor `task-10251`/`10286` *(tidak perlu membuat test IT-06 baru)* | **`NOT RUN` (Historis) / `NOT APPLICABLE` thd Candidate D** — *Non-Blocker §25 #4 per PO Option B (`2026-12-04`)* |

### 21.C Security PoC Tests (`POC-01` s.d. `POC-03` — Executed at Gate 0 on `electron@45.4.1`)

| Test ID | Security Scenario | Setup | Expected Behavior | Failure Behavior | Verification Evidence (Gate 0 Actual) | Gate 0 Status |
|---|---|---|---|---|---|---|
| POC-01 | Direct Chromium network fallback | Unregister `protocol.handle("https")` saat `setProxy` Blackhole Sink aktif; uji `""` vs `"<-loopback>"`, `wss://`, `dns-prefetch`, `Alt-Svc`, & `sendBeacon` | Seluruhnya gagal di Blackhole Sink; nol koneksi direct | Direct TCP keluar -> FAIL | Dengan `proxyBypassRules: ""`: domain `escape.poc.test`/`ws-escape.poc.test` kena Blackhole (`3` hits), **tetapi literal `127.0.0.1` lolos** (`2` HTTPS sentinel hits + `2` WSS sentinel hits). Dengan **`proxyBypassRules: "<-loopback>"`**: HTTPS fallback, `wss://` (domain & `127.0.0.1`), & `sendBeacon` terkena Blackhole (`5` `CONNECT` hits, `0` sentinel hits); `Alt-Svc` hanya lokal sintetik & OS DNS prefetch tertutup `--host-resolver-rules`. | **`PARTIALLY VERIFIED`** *(Conditional on `"<-loopback>"`; `Alt-Svc` Partial, OS DNS `NOT VERIFIED`)* |
| POC-02 | CORS `@font-face` via `protocol.handle("https")` | HTML `mf-asset://` memuat CSS eksternal & `@font-face` `.woff` (`cors=allow` `ACAO: *` vs `cors=deny` tanpa `ACAO`) | Font ter-render bila ACAO sah; font tanpa ACAO ditolak CORS | Font tanpa ACAO ikut termuat atau seluruh font gagal -> FAIL/Partial | `PocAllowedWoff` (`516` bytes, `ACAO: *`) & `external.css` (`rgb(12, 34, 56)`) termuat & merender metrik (`wBase: 133.28125` -> `wAllowed: 384`), **namun `PocBlockedWoff` (`acao: null`) juga ikut termuat** (`status: "loaded"`, `wBlocked: 384`, `0` error konsol CORS). | **`PARTIALLY VERIFIED`** *(Render PASS; Strict CORS Rejection `NOT VERIFIED`)* |
| POC-03 | Video/audio `206` Range playback via `protocol.handle("https")` | `<video>` mock HTTPS `Range` via `Readable.toWeb` (spesifikasi target: `10 MB`; fixture PoC aktual: `407,954` bytes `sample-6s.mp4`), seek `3.5s` & `0.75s` | Seek & `206` playback berhasil via `protocol.handle("https")` | Gagal seek / `206` -> FAIL | `duration: 6`, `640x360`, initial `bytes=0-` -> `206` (`0-407953/407954`), forward seek `3.5s` -> `bytes=393216-` -> `206` (`393216-407953/407954`, `14,738` B), backward seek `0.75s`, `error: null`. **Caveat:** belum diuji pada fixture `10 MB`. | **`BASIC RANGE SEEK VERIFIED`** *(Fixture `407,954` B < target `10 MB`)* |

### 21.D Electron E2E Tests (`E2E-01` s.d. `E2E-04`)

| Test ID | Security Scenario | Setup | Expected Behavior | Failure Behavior | Verification Evidence | Blocking Status |
|---|---|---|---|---|---|---|
| E2E-01 | Remote JS & extension/header spoofing (`<script src=".../a.png">`, spoofed `Sec-Fetch-Dest`) | Allowlist `image`; HTML jalankan `<script src=".../a.png">`, `import()`, `fetch()` manipulasi header | Diblokir oleh authoritative `webRequest` ticket & CSP | JS eksternal jalan -> FAIL | DOM probe `undefined` + `SecurityViolationEvent` | **Blocking PR3/PR6** |
| E2E-02 | WebSocket / WebRTC UDP / Permission isolation | `WebSocket`, `RTCPeerConnection`, `getUserMedia`, `geolocation`, `Notification` | Semua diblokir tanpa prompt; `disable_non_proxied_udp` aktif | Permission/WS/UDP lolos -> FAIL | WS hit = `0` + `SecurityViolationEvent` | **Blocking PR3/PR6** |
| E2E-03 | Sprint 1–9 offline regression | Jalankan suite offline Sprint 1–9 pada build 10A | Semua fitur offline & export parity tetap hijau | Ada regresi offline -> FAIL | Laporan suite Sprint 1–9 | **Blocking PR6** |
| E2E-04 | Phase 10A Worker Isolation (`worker-src 'none'` — Preview & Export) | **Preview:** HTML preview pada `mf-asset://` mencoba `new Worker()` (lokal `mf-asset://`, `blob:`, & `https://example.com`), `new SharedWorker()` (lokal `mf-asset://` & `blob:`), dan `navigator.serviceWorker.register("./assets/sw.js")`. **Export:** `RenderCoordinator` -> `RenderWorkerHost` -> `chrome-headless-shell` (`@hyperframes/producer@0.9.93`) memuat komposisi `http://localhost:<port>` dengan tag author CSP permisi-lebar (`worker-src *`) plus worker lokal, `blob:`, `https://`, & SW. | **Preview (`mf-asset://`):** CSP `buildPreviewEntryCsp()` menyertakan & menegakkan `worker-src 'none'` (`authorCspMetaCount: 0`): Dedicated & SharedWorker (`mf-asset://` & `blob:`) diblokir langsung oleh CSP `worker-src` (`4` event CSP `worker-src`), external `https://` diblokir `SecurityError` Same-Origin, sedangkan `navigator.serviceWorker.register()` ditolak oleh pembatasan skema origin `mf-asset://` (`TypeError: ... URL protocol ... not supported`, `registrationCount = 0`; CSP `worker-src 'none'` sebagai lapisan tambahan, bukan penyebab penolakan SW di Preview); `0` canary eksekusi. **Export (`http://localhost`):** `EXPORT_RUNTIME_CSP_META` menyertakan & menegakkan `worker-src 'none'`, tag author CSP terhapus (`1` tag CSP), Dedicated/SharedWorker (`localhost` & `blob:`) serta `navigator.serviceWorker.register("./assets/sw.js")` diblokir oleh CSP `worker-src 'none'` (`worker-src` `blockedURI` pada `/assets/{local-worker,shared-worker,sw}.js` + `SecurityError: ... violates the Content Security Policy`, `registrationCount = 0`, `0` canary), GSAP & MP4 export tetap sukses (`20/20` boolean telemetry = `true`). *(AST scanner tetap bukan pengganti runtime enforcement)*. | Ada 1 worker/SharedWorker/SW berhasil dijalankan, `worker-src 'none'` absen dari CSP Preview/`EXPORT_RUNTIME_CSP_META`, atau canary/registrasi SW > 0 -> FAIL | `npm run test:unit` (`100/100`), `node scripts/run-electron-e2e.mjs e2e04` (`tests/e2e/workerIsolationVerification.mjs`), `tmp/worker-isolation-e2e/e2e04_worker_isolation_report.json` (`20/20` boolean = `true`), & probe diagnostik CSP Export `chrome-headless-shell` (`PASSED`, `2026-12-04`) | **`PASS` — Mandatory Candidate D Verified (2026-12-04)** |

### 21.E Traceability Matrix (27 Security Scenarios -> 30 Test IDs)

| # | Skenario Keamanan Wajib | Test ID | Keterangan Pembuktian & Status Arsitektur |
|---|---|---|---|
| 1 | DNS rebinding | `IT-01` | Membuktikan single lookup + pinned socket + `socket.remoteAddress` verify (`NOT RUN`). |
| 2 | Mixed public/private A and AAAA records | `UT-01` | Membuktikan host ditolak jika ada 1 saja IP non-global (`NOT RUN`). |
| 3 | IPv4-mapped IPv6 | `UT-02` | Membuktikan `::ffff:0:0/96` & IANA special ranges ditolak (`NOT RUN`). |
| 4 | Redirect ke private IP | `UT-03` | Membuktikan `302` ke IP privat/IMDS berhenti sebelum hop-2 (`NOT RUN`). |
| 5 | Redirect ke non-allowlisted domain | `UT-04` | Membuktikan `302` ke domain di luar allowlist ditolak (`NOT RUN`). |
| 6 | Redirect loop | `UT-05` | Membuktikan chain > 3 hops & loop berhenti dengan `ERR_EGRESS_MAX_REDIRECTS` (`NOT RUN`). |
| 7 | Proxy authentication failure | `IT-02` **[Conditional Alt 2B Only]** | **Khusus Alt 2B (tidak applicable pada Preferred Candidate Blackhole Sink)** — Alt 2B belum disetujui PO (`NOT RUN`); penolakan Blackhole Preferred Candidate diuji oleh `IT-04` (`NOT RUN`) & `POC-01` (`PARTIALLY VERIFIED` di Gate 0 dengan `"<-loopback>"`). |
| 8 | Cross-session token reuse | `IT-03` (`IT-03A`, `IT-03B`, `IT-03C`) | `IT-03A` spoof strip-and-replace; `IT-03B` replay/session-owner mismatch -> `ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT` tanpa mengonsumsi tiket sah sesi lain; `IT-03C` concurrent identical-URL mixed-type isolation (`NOT RUN` — prasyarat `PoC-Case 1` **`FAIL`**). |
| 9 | Local unauthorized process accessing proxy | `IT-04` | Membuktikan proses lokal luar ditolak paksa oleh Blackhole Sink (`NOT RUN`). |
| 10 | Direct Chromium network fallback | `POC-01` | **`PARTIALLY VERIFIED` (Gate 0):** `""` gagal pada loopback `127.0.0.1` (`2` HTTPS + `2` WSS sentinel hits); `"<-loopback>"` memblokir HTTPS/WSS/`sendBeacon` yang diuji (`5` Blackhole hits, `0` sentinel hits); `Alt-Svc` parsial & OS DNS prefetch `NOT VERIFIED`. |
| 11 | HTTP Range quota bypass, First `206` Init, Overrun `502` vs `413`, & `206` fail-closed | `UT-06` | Membuktikan inisialisasi atomik `206` pertama, pemisahan `206`/`200` overrun (`ERR_EGRESS_CONTENT_LENGTH_MISMATCH` `502`, bukan `413`), optional `206` `CL`, zero-length `200`, fail-closed `none`/`Weak`/`LM` pada `206`, & Tabel E1/E2 (`NOT RUN`). |
| 12 | Concurrent Range, `destroy()` Latch, & Helper Ownership | `UT-07` | Membuktikan Cancel-and-Account via `upstreamReq.destroy()` idempoten, definisi `responseExpectedRemainingBound`/`sessionRemainingBound`/`fileRemainingBound`/`fileBucketRemainingHeadroom`, `projectedFileFootprint <= 25 MB`, `<= 150 MB`, & `3xx` drain (`NOT RUN`). |
| 13 | Quota boundary, `drainReadable()`, EOF Lifecycle (incl. Short EOF), & Option B | `UT-08` | Membuktikan loop `drainReadable()`, siklus hidup penuh `readable`/`end`/`error`/`close` termasuk short EOF (`failed_incomplete_or_aborted`, pipeline stop, `releaseSlot()` `1x`), overrun `502` vs kuota `413`, `fromUnreserved`, `effectiveAccept`, 24 skenario uji, `0` overshoot ke `zlib`/Chromium, & `observedGatewayBufferedEntityBodyBytes` (`NOT RUN`). |
| 14 | Decompression bomb | `UT-09` | Membuktikan batas `25 MB` `decompressedDecodedBytes` per file & pemisahan `sessionDecodedBytes` (`NOT RUN`). |
| 15 | Wrong MIME type | `UT-10` | Membuktikan Lapis 2 MIME strict allowlist (`NOT RUN`). |
| 16 | JavaScript disguised as image | `UT-11` + `E2E-01` | `UT-11` buktikan magic bytes JS di `.png`; `E2E-01` buktikan `<script src=".../a.png">` diblokir `resourceType` (`NOT RUN`). |
| 17 | HTML disguised as CSS | `UT-12` | Membuktikan Lapis 3 signature check menolak HTML aktif di `text/css` (`NOT RUN`). |
| 18 | External SVG with script/event handlers | `UT-13` | Membuktikan blokir total SVG eksternal (`ERR_EGRESS_EXTERNAL_SVG_BLOCKED`) (`NOT RUN`). |
| 19 | External SVG with `foreignObject` | `UT-14` | Membuktikan blokir total SVG eksternal termasuk `foreignObject`/`<!ENTITY` (`NOT RUN`). |
| 20 | POST/PUT/DELETE request attempts | `UT-15` | Membuktikan mutasi method & `HEAD` ditolak di `fetch_data` (`NOT RUN`). |
| 21 | `fetch_data` non-JSON response | `UT-16` | Membuktikan non-JSON/binary/GLB ditolak (`NOT RUN`). |
| 22 | CORS `@font-face` | `POC-02` | **`PARTIALLY VERIFIED` (Gate 0):** CSS eksternal (`rgb(12, 34, 56)`) & WOFF (`516` B, `ACAO: *`) render di `mf-asset://` (`wBase: 133.28125` -> `384`), namun `PocBlockedWoff` (`acao: null`) juga termuat (`status: "loaded"`, `wBlocked: 384`) — penolakan CORS ketat `NOT VERIFIED`. |
| 23 | Video/audio Range playback | `POC-03` | **`BASIC RANGE SEEK VERIFIED` (Gate 0):** MP4 HTTP `206` initial + seek `3.5s` & `0.75s` berhasil via `protocol.handle("https")` pada fixture **`407,954` bytes**; fixture `10 MB` §22 belum diuji. |
| 24 | Consent ledger tampering & `.next.<txUuid>` crash | `UT-17` | Membuktikan HMAC tamper, exact `.next.<txUuid>` re-wrap vs two-step rotation crash recovery, DPAPI off, moved path, & honest rollback (`NOT RUN`). |
| 25 | Imported `.mfproj` requiring reconfirmation | `IT-05` | Membuktikan `.mfproj` luar (ada/tidak ada `Zone.Identifier`) wajib reconfirm (`NOT RUN`). |
| 26 | Online Export blocked before 10D | `IT-06` | Tetap **`NOT RUN` (historis) / `NOT APPLICABLE` thd Candidate D** *(bukan `PASS`)*. Per **PO Option B (`2026-12-04`)**, `IT-06` tidak menjadi blocker `§25 #4` karena penolakan aset eksternal pra-worker (`EXTERNAL_NETWORK_DISALLOWED`/`EXTERNAL_FONT_DISALLOWED`, `workerNeverSpawned: true`) dan CSP Export (`connect-src 'self'`, `worker-src 'none'`, 9 vektor `PASS`) sudah dibuktikan langsung. |
| 27 | Worker / SharedWorker / ServiceWorker Phase 10A block (`worker-src 'none'` Preview & Export) | `E2E-04` | **Mandatory Candidate D (`PASS` — Implemented & Verified `2026-12-04`):** `worker-src 'none'` terpasang di `buildPreviewEntryCsp()` (`assetProtocolCore.ts`) & `EXPORT_RUNTIME_CSP_META` (`hyperFramesProducerAdapter.ts`); Preview `E2E-04` membuktikan blokir CSP `worker-src` langsung atas Dedicated & SharedWorker (`mf-asset://` & `blob:`, `4` event), penolakan external `https://` via `SecurityError` Same-Origin, & penolakan `serviceWorker.register()` akibat pembatasan skema `mf-asset://` (`TypeError`, `registrationCount = 0`); Export `chrome-headless-shell` (`http://localhost`) membuktikan `20/20` boolean telemetry `true`, event CSP `worker-src` atas `local-worker.js`/`shared-worker.js`/`sw.js` (`SecurityError: ... violates the Content Security Policy`), `registrationCount = 0`, `0` canary eksekusi, & MP4 export `complete` *(AST scanner tetap hanya preflight statis, bukan pengganti runtime enforcement)*. |

---

## 22. Electron 45.4.1 Gate 0 PoC Requirements & Executed Runtime Results

**Lingkungan Eksekusi & Artefak Terisolasi (`poc/sprint10-gate0/`):**
- **Runtime Aktual:** **Electron `45.4.1`**, **Chromium `156.0.8078.100`**, **Node.js `24.22.3`**, **Windows x64** (`win32 x64`), dijalankan melalui `node poc/sprint10-gate0/run-gate0-poc.mjs` (`poc/sprint10-gate0/run-gate0-poc.mjs`, `poc/sprint10-gate0/main.mjs`, `poc/sprint10-gate0/helpers.mjs`, beserta fixture `poc/sprint10-gate0/fixtures/*`). Kode produksi (`src/`), `package.json`, dan lockfile tidak diubah.
- **Catatan Lingkungan Eksekusi (Bukan Perilaku Aplikasi):** Peluncuran biner Chromium di dalam sandbox terminal terbatasi gagal sebelum inisialisasi JS dengan exit code Electron `2147483651`; eksekusi runtime Gate 0 yang sah dijalankan di luar terminal sandbox tersebut (`BypassSandbox: true`) dan selesai bersih dengan exit code `0`.

**Persyaratan Awal vs Hasil Eksekusi Aktual Gate 0:**

1. **PoC-Case 1 (`OPEN BLOCKER #1` — Request-Context Binding): `FAIL`**
   - *Target Awal:* Uji urutan `webRequest.onBeforeRequest -> webRequest.onBeforeSendHeaders -> protocol.handle("https")`; verifikasi `X-MF-Egress-Ticket` tiba utuh pada `GlobalRequest.headers`, pemisahan concurrent identical-URL requests berbeda `resourceType`, pelabelan `fetch()`, serta penolakan spoofing header. *Stop rule: jika injeksi `onBeforeSendHeaders -> GlobalRequest.headers` gagal di `electron@45.4.1`, korelasi ticket dinyatakan gagal dan implementasi dihentikan untuk keputusan PO baru.*
   - *Hasil & Bukti Aktual:* `onBeforeRequest` terpanggil (`id: 2..6` untuk `asset.css`, `img.png`, `shared-resource`, `spoof-check`), **namun `webRequest.onBeforeSendHeaders` terpanggil `0` kali** sebelum `sesA.protocol.handle("https")`. Semua request tanpa header custom renderer masuk ke `protocol.handle("https")` dengan `receivedTicketHeader: null`, `destination: ""`, `secFetchDest: null`, dan `globalHeaderNames: ["accept", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "user-agent"]`. Sebaliknya, renderer `fetch(..., { headers: { "X-MF-Egress-Ticket": foreignSecret } })` meneruskan header spoof tersebut **tanpa ter-strip** (`receivedTicketHeader: "rLVyt8oFy_rzMS1iAWHQZw"`, mengonsumsi tiket `webRequestId: 999999`, `foreignTicketStillUnconsumed: false`). `concurrencyRes` mencatat `["error", 200, 200]` hanya karena `<img>` menolak payload JSON dari `/shared-resource`, bukan karena pemisahan tiket. Isolasi lintas-sesi `sesB` tetap menolak tiket Sesi A (`403 ERR_EGRESS_UNVERIFIED_RESOURCE_CONTEXT`). **Kesimpulan:** Stop rule terpicu (`OPEN BLOCKER #1` **`FAIL`**); PR1–PR3 **dihentikan** menunggu keputusan PO.
2. **PoC-Case 2 (`OPEN BLOCKER #2` / `POC-02` — `@font-face` & CSS dari `mf-asset://`): `PARTIALLY VERIFIED`**
   - *Hasil & Bukti Aktual:* `external.css` (`extCssColor: "rgb(12, 34, 56)"`) dan `PocAllowedWoff` (`poc-wide.woff`, `516` bytes, `Access-Control-Allow-Origin: *`) berhasil dimuat dari `mf-asset://poc2-ses` melalui `protocol.handle("https")` serta mengubah lebar teks (`wBase: 133.28125` -> `wAllowed: 384`, `status: "loaded"`).
   - *Yang Belum Terverifikasi:* `PocBlockedWoff` (`/fonts/poc-wide.woff?cors=deny`, `acao: null`) **juga termuat** (`status: "loaded"`, `wBlocked: 384`) dengan `0` error konsol CORS saat dilayani `protocol.handle("https")` ke halaman `mf-asset://` (`corsEnabled: true`). Penolakan CORS ketat browser terhadap font tanpa `ACAO` belum terbukti dan wajib ditangani eksplisit bila arsitektur ini atau sejenisnya dipakai.
3. **PoC-Case 3 (`OPEN BLOCKER #2` / `POC-03` — HTTP `206` Media & Seek): `BASIC RANGE SEEK VERIFIED` (Fixture-Size Caveat)**
   - *Hasil & Bukti Aktual:* `<video>` memuat MP4 via `Readable.toWeb(upstreamRes)` dalam `protocol.handle("https")`: `duration: 6`, `videoWidth: 640`, `videoHeight: 360`, initial `Range: bytes=0-` -> `206` (`bytes 0-407953/407954`), forward seek `currentTime = 3.5` -> `Range: bytes=393216-` -> `206` (`bytes 393216-407953/407954`, `Content-Length: 14738`), backward seek `currentTime = 0.75`, `error: null`.
   - *Keterbatasan Fixture:* Fixture PoC aktual (`sample-6s.mp4`) berukuran **`407,954` bytes**, **bukan `10 MB`** sebagaimana dipersyaratkan kriteria awal §22 #3, sehingga perilaku streaming & seek media berukuran besar (`>= 10 MB`) belum teruji pada PoC ini.
4. **PoC-Case 4 (`OPEN BLOCKER #3` / `POC-01` — Fail-Closed Blackhole `setProxy` Sink): `PARTIALLY VERIFIED` (Conditional on `"<-loopback>"`)**
   - *Hasil & Bukti Aktual:*
     - Dengan `proxyBypassRules: ""`: domain `ws-escape.poc.test` dan `escape.poc.test` kena Blackhole (`3` hits `CONNECT`), **tetapi literal `127.0.0.1` lolos bypass implisit Chromium** (`2` hits ke `https-fallback-sentinel` + `2` hits ke `wss-sentinel`, masing-masing dengan TLS ClientHello `16030106...`).
     - Dengan **`proxyBypassRules: "<-loopback>"`**: seluruh escape teruji — unintercepted HTTPS domain & `127.0.0.1`, `wss://` domain & `127.0.0.1`, serta `navigator.sendBeacon` — diarahkan ke Blackhole Sink (`5` hits `CONNECT` diputus) dengan **`0` hits** pada seluruh 4 sentinel listener (`https`, `wss`, `alt`, `prefetch`).
   - *Yang Belum Terverifikasi:*
     - **`Alt-Svc`:** `altRes1` (`200`) & `altRes2` (`404`) hanya merespons dari `protocol.handle("https")` lokal dengan header `Alt-Svc` sintetik (`0` hits ke `altPort`), sehingga migrasi koneksi QUIC/HTTP2 nyata jaringan belum teruji penuh (`Partially verified`).
     - **DNS Prefetch Level OS:** PoC berjalan memakai flag `--host-resolver-rules` (`MAP *.poc.test 127.0.0.1`) yang memintas resolusi DNS OS aktual, sehingga kebocoran paket DNS UDP nyata dari OS/Chromium DNS prefetch **`NOT VERIFIED`**.
5. **Temuan Tambahan Runtime Node `24.22.3` (`PinnedDnsResolver` §9.2):** Custom `lookup` pada `https.request` di Node `24.22.3` menerima `{ all: true }` dari `autoSelectFamily` dan memicu `TypeError [ERR_INVALID_IP_ADDRESS]: Invalid IP address: undefined` bila hanya memanggil `cb(null, address, family)` — implementasi nyata berbasis `https.request` kelak harus mendukung array `[{ address, family }]` saat `opts?.all` bernilai truthy.

---

## 23. Implementation Breakdown & Active Backlog (**`PR1`–`PR6` `BLOCKED` Under PO Decision `Kandidat D`**)

**Status Implementasi PR1–PR6:** **`BLOCKED` (Tidak Diotorisasi dalam Arah `Kandidat D — Defer Online Preview` — bukan `PASS` maupun selesai).**

1. **Gate 0 (Selesai Dieksekusi — Arsip):** Electron 45.4.1 PoC (`PoC-Case 1`–`4`, `POC-01`..`POC-03`).
2. **`PR1`–`PR6` Transport Online (`BLOCKED` / Deferred oleh PO Decision D):**
   - **PR1:** `src/shared/egressContracts.ts`, IP/CIDR Validator, `EgressPolicyEngine` *(BLOCKED — online egress ditunda)*.
   - **PR2:** `PinnedDnsResolver`, Atomic `SessionQuotaLedger`, Stream Decompressor, 3-Layer Classifier, Main HTTPS Gateway, Blackhole Sink *(BLOCKED — online egress ditunda)*.
   - **PR3:** `PreviewContainerManager` egress ticket gate, Dual-Context Preflight, Export Guard *(BLOCKED — hanya hardening permission/device/WebRTC offline non-egress pada `PreviewContainerManager` yang telah diverifikasi terpisah untuk Candidate D)*.
   - **PR4–PR6:** `.mfproj` v2 Schema, DPAPI + HMAC Consent Ledger, IPC `studio:egress:*`, Full Online E2E Matrix *(BLOCKED — online egress ditunda)*.
3. **Status Verifikasi Hardening & Isolasi Candidate D (`task-9519`–`task-9641` + `Option A` 2026-12-03 + Update PO 2026-12-04):**
   - **Verifikasi Permission/WebRTC, Isolasi Jaringan, & Regresi Offline (`§25 #3` = `PASS`; batas `ISO-RED-01..03` = `INCONCLUSIVE`):** `PreviewContainerManager` (`setPermissionRequestHandler`/`setPermissionCheckHandler`/`setDevicePermissionHandler` = `false`, `setWebRTCIPHandlingPolicy("disable_non_proxied_udp")`) serta perilaku isolasi offline `mf-asset://`, CSP, `webRequest` request blocking, dan pengujian loopback/LAN pada Preview telah diverifikasi mencapai **Zero HTTP/WS payload egress** pada skenario langsung tanpa memutus workflow offline Sprint 1–9 *(berdasarkan keputusan arsitektur PO 2026-12-04, kewajiban `session.setProxy("<-loopback>")` dari desain transport online sebelumnya dihapus dan diganti dengan perilaku isolasi tersebut; kedua mekanisme tidak disamakan secara teknis)*. Di samping itu, verifikasi runtime pada jalur Export nyata (`RenderCoordinator -> RenderWorkerHost -> HyperFramesProducerAdapter -> chrome-headless-shell@158.0.8127.36`) membuktikan **`PASS` untuk sembilan (9) vektor dinamis Export** oleh CSP `connect-src 'self'` dengan `0` TCP/HTTP/WS/TLS/byte pasca-Export setelah positive control (`task-10251` & `task-10286`; berlaku spesifik untuk Export `RenderWorker`, bukan otomatis Preview). Pada regresi offline (`task-10323`–`task-10427`), seluruh **13 E2E suite tersisa (`sprint1`, `sprint3`, `sprint5`, `sprint6c`, `sprint6d`, `sprint7`, `outputdir`, `stabilization`, `largefolder`, `batch23`, `batch100`, `dyncap`, `dropdown`) = `13 PASS, 0 FAIL, 0 NOT RUN, 0 BLOCKED`** *(didukung pula `100/100` unit test + `sprint2`, `sprint4`, `sprint8`, `sprint9`, `e2e04`, `candidateDPreviewHardening`)*; tiga kegagalan awal (`sprint3`: `task-10328 -> task-10417 PASS`; `sprint5`: `task-10334 -> task-10422 PASS`; `sprint6d`: `task-10373 -> task-10427 PASS`) menunjukkan *environmental contention strongly supported by evidence* (`npm start` aktif bersamaan, shared Electron `AppData` cache, dan burst >20 `chrome-headless-shell`/`ffmpeg` 4K60) dan seluruhnya lulus saat re-run tanpa perubahan kode, test, fixture, maupun konfigurasi. `benchmark1080p30` lulus (`7.858 ms`, `90` frames, peak Electron memory `886.25 MB`), sedangkan `benchmark4KStatus` tetap `SKIPPED_BY_DEFAULT` (evaluasi opsional terpisah, `MF_RUN_4K_BENCHMARK=1`). *(Redirect chain `ISO-RED-01..03` tetap `INCONCLUSIVE`).*
   - **Status Mandatory Worker Isolation (`PASS` — Implemented & Verified `2026-12-04`):** Atas otorisasi PO `2026-12-04`, `worker-src 'none'` ditambahkan ke `buildPreviewEntryCsp()` ([assetProtocolCore.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/main/security/assetProtocolCore.ts#L296-L310)) dan `EXPORT_RUNTIME_CSP_META` ([hyperFramesProducerAdapter.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/worker/adapters/hyperFramesProducerAdapter.ts#L86)), lalu diverifikasi runtime pada Preview (`mf-asset://` via **`E2E-04`**) serta Export (`RenderCoordinator` -> `RenderWorkerHost` -> `chrome-headless-shell@158.0.8127.36`) melalui [workerIsolationVerification.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/tests/e2e/workerIsolationVerification.mjs) (`0` execution canary, `0` registrasi SW, event CSP `worker-src` aktif, & MP4 export tetap sukses; AST scanner tetap bukan pengganti runtime enforcement).
   - **Resolusi Isu DNS Prefetch (`Option A` — 2026-12-03):** Investigasi `task-9600`–`task-9641` memastikan switch `"dns-prefetch-disable"` **tidak ada** di biner `electron.exe` `45.4.1` dan mitigasi per-sesi (`M1`–`M6`) gagal menutup dynamic `dns-prefetch`. PO resmi menetapkan **Option A**: menerima risiko residu *speculative DNS prefetch* tersebut tanpa mengejar *zero-DNS* via `A3`, `C2`, `--no-proxy-server`, maupun OS-level containment.

---

## 24. Open Blockers, Conditional Items, & PO Decisions (`Kandidat D` Finalized)

### 24.1 Status Aktual `OPEN BLOCKERS` Pasca-Gate 0 & Keputusan PO `Kandidat D`

1. **`OPEN BLOCKER #1` — Request-Context Binding `onBeforeSendHeaders -> protocol.handle("https")` (`PoC-Case 1`): `FAIL` (Confirmed Runtime Failure)**  
   Terbukti gagal pada `electron@45.4.1` (`Chromium 156.0.8078.100`): `webRequest.onBeforeSendHeaders` terpanggil `0` kali sebelum `protocol.handle("https")`, header spoof `X-MF-Egress-Ticket` tidak ter-strip, dan `GlobalRequest.destination` (`""`) / `Sec-Fetch-Dest` (`null`) tidak memberi klasifikasi otoritatif. Arsitektur tersebut **tidak dilanjutkan** karena PO telah memilih **`Kandidat D — Defer Online Preview`**.
2. **`OPEN BLOCKER #2` — Streaming `206` Media & `@font-face` CORS via `protocol.handle("https")` (`POC-02`, `POC-03`): `PARTIALLY VERIFIED` (Not Fully Closed)**  
   Seek `HTTP 206` bekerja pada fixture MP4 `407,954` bytes (bukan fixture `10 MB` sesuai §22), dan font `ACAO: *` + CSS eksternal ter-render, **namun font tanpa `Access-Control-Allow-Origin` (`acao: null`) juga ikut termuat** (`status: "loaded"`). Ditunda bersama penghentian transport online (Kandidat D).
3. **`OPEN BLOCKER #3` — Efektivitas Simultan Blackhole `setProxy` + `protocol.handle("https")` (`POC-01`, `PoC-Case 4`): `PARTIALLY VERIFIED`** *(Not Fully Closed; `"<-loopback>"` Wajib secara Kondisional pada Desain Blackhole Proxy Historis — Bukan Kewajiban Candidate D)*  
   `proxyBypassRules: ""` terbukti **gagal** membendung fallback literal `127.0.0.1` HTTPS/WSS. Pengaturan `proxyBypassRules: "<-loopback>"` memblokir jalur HTTPS/WSS/`sendBeacon` yang diuji menuju Blackhole Sink (`0` hits sentinel); **namun `Alt-Svc` dan DNS prefetch/preconnect level OS tetap unresolved pada Gate 0**. **Kualifikasi historis (PO `2026-12-04`):** syarat `"<-loopback>"` berlaku kondisional untuk desain blackhole proxy transport online historis (`protocol.handle("https")` fallback sink) dan **bukan kewajiban implementasi maupun acceptance criterion Candidate D**, dengan tetap mempertahankan utuh bukti dan hasil `PARTIALLY VERIFIED` Gate 0 *(isolasi payload langsung Candidate D berbasis `webRequest` + CSP diverifikasi di `task-9541`, sementara risiko residu dynamic `dns-prefetch` diterima melalui PO `Option A` tanggal 2026-12-03)*.

### 24.2 `CONDITIONAL / NON-APPROVED ITEMS`

1. **Conditional Item A — Alternative 2B / Kandidat B (`407` + `app.on('login')` + MITM), Kandidat A, & Kandidat C:** Seluruhnya **TIDAK disetujui oleh PO untuk implementasi maupun PoC pada tahap ini** (§6.1 & `SPRINT10_PHASE10A_PO_ARCHITECTURE_DECISION.md` §12).
2. **Conditional Item B — Audit Tarball/Checksum Lokal `ipaddr.js@2.5.0`:** Ditunda bersama penghentian egress online (`package.json` tetap tidak berubah).

### 24.3 Status Keputusan PO (Final: `Kandidat D`) & Item Arsip Egress Online

> **Keputusan PO Tercatat (2026-12-02):** PO telah memilih **Kandidat D — Defer Online Preview** (`#5` diselesaikan dengan menunda egress online; `A/B/C` & `Alt 2B` tidak disetujui; `PR1`–`PR6` tetap `BLOCKED`; `ONLINE_EXPORT_DEFERRED_TO_10D`). Item `#1`–`#4`, `#6`, dan `#7` di bawah ini dipertahankan sebagai **arsip kebutuhan keputusan bila di fase mendatang PO membuka ulang preview/egress online**:

1. **Persetujuan Dependency Validator IP (Option A `ipaddr.js@2.5.0` MIT + Explicit IANA Overlay vs Option B `Internal IANA Validator`):** Belum ada perubahan `package.json` *(ditunda — Kandidat D)*.
2. **Konfirmasi Kebijakan Canonical `FileBucketKey` `(sessionId, scheme, canonicalHost, effectivePort, normalizedPathname)` (`?token=1` & `?token=2` Berbagi Bucket `25 MB`):** *(Ditunda — Kandidat D)*.
3. **Keputusan Risiko Rollback Consent Ledger (Same-Epoch & Pair Rollback, §17.3):** *(Ditunda — Kandidat D)*.
4. **Usulan Session-Wide `sessionDecodedBytes` Cap (`PO DECISION REQUIRED` — Tanpa Nilai Sepihak):** *(Ditunda — Kandidat D)*.
5. **Keputusan Arah Pasca-Kegagalan `PoC-Case 1` (`DISOLIDKAN PO 2026-12-02 -> Kandidat D — Defer Online Preview`):** PO memutuskan menunda Passive Online Preview, mempertahankan workflow offline-first Sprint 1–9 dengan lokalisasi wajib aset eksternal sebelum preview, serta **tidak** menyetujui implementasi maupun PoC untuk Kandidat A, B (`Alt 2B`), maupun C.
6. **Definisi Semantik Batas Sesi `150 MB` (`§3, §12.1, §12.3, §13`):** *(Ditunda — Kandidat D)*. Memilih antara:
   - **Option A (`Accepted Gateway Pipeline Hard Cap`):** `150 MB` (`157_286_400` bytes) merupakan hard cap atas **accepted gateway-processed compressed entity-body bytes** (`sessionTransferredBytes`, melalui `effectiveAccept` & zero-budget cut-off; **`0` bytes** di atas batas ke `zlib`/Chromium), sedangkan overshoot tersingkap di buffer `IncomingMessage` Node saat pemutusan kuota dicatat terpisah pada **`gatewayWireOvershootBytes`** (tidak termasuk cap).
   - **Option B (`Observable Gateway-Buffered Entity-Body Bytes`):** PO mensyaratkan batas `150 MB` dievaluasi terhadap **`observedGatewayBufferedEntityBodyBytes = sessionTransferredBytes + gatewayWireOvershootBytes`** (byte pipeline diterima ditambah sisa buffer userspace `IncomingMessage` yang teramati saat cut-off); *keterbatasan jujur:* formula ini **tidak dapat mengamati ataupun menjumlahkan** byte yang masih berada di OS kernel TCP receive buffer atau transit sebelum tersingkap ke Node.js `IncomingMessage` stream, sehingga bukan klaim total byte yang telah tiba di perangkat/kernel.
7. **Pengecualian `HTTP 206` Non-Strong Validator (`Default Desain: Fail-Closed`):** *(Ditunda — Kandidat D)*. Desain dasar (**Round 6.3–6.4**) **menolak fail-closed** `HTTP 206` tanpa `Strong ETag` (`none`, `Weak ETag`, `Last-Modified`, §12.2.A.11 & §12.2.E) untuk mencegah risiko *byte-range splicing corruption* (mengizinkan pemuatan penuh `HTTP 200` hingga `<= 25 MB`).

---

## 25. Acceptance Criteria

> [!WARNING]
> **Status Kesiapan Phase 10A (`Kandidat D — Offline-first` + `Option A: Accept Residual DNS Risk` + `PO Option B: Behavior-Based Acceptance §25 #4` + Worker Isolation, Export Dynamic Egress, & 13/13 Regression Verified `2026-12-04`):** **Transport Online (`PR1`–`PR6`) Tetap `BLOCKED` / Tidak Diotorisasi (bukan `PASS`).** PO telah memilih **Kandidat D (`2026-12-02`)** sehingga Passive Online Preview ditunda dan **26 test ID transport online tetap berstatus `NOT RUN` (`NOT APPLICABLE` terhadap Candidate D)**, termasuk `IT-06` yang tidak lagi menjadi blocker `§25 #4`. Pada **2026-12-03**, melalui **Option A** (berdasarkan bukti `task-9541` & `task-9600`–`task-9641`), PO menerima secara eksplisit risiko residu *speculative DNS prefetch* dinamis oleh JavaScript pada Electron `45.4.1`: **zero-DNS guarantee BUKAN acceptance requirement Sprint 10A**, dan jaminan resmi Candidate D adalah **`Zero HTTP/WS payload egress — bukan zero-DNS guarantee`**. Pada **2026-12-04**, PO menghapus kewajiban `session.setProxy("<-loopback>")` dan mengotorisasi Worker Isolation (`worker-src 'none'` Preview & Export + Preview `E2E-04` + Export runtime check `chrome-headless-shell`), yang terimplementasi dan **terverifikasi `PASS`** (`tests/e2e/workerIsolationVerification.mjs`, `task-10092`, `task-10256`). Verifikasi runtime Export juga **terverifikasi `PASS`** untuk **sembilan (9) vektor dinamis Export** (`task-10251` & `task-10286`), serta seluruh **13 offline regression E2E suite tersisa** (`sprint1`, `sprint3`, `sprint5`, `sprint6c`, `sprint6d`, `sprint7`, `outputdir`, `stabilization`, `largefolder`, `batch23`, `batch100`, `dyncap`, `dropdown`) kini **`13 PASS, 0 FAIL, 0 NOT RUN, 0 BLOCKED`** (`task-10323`–`task-10427`) sehingga **`§25 #3` agregat & `§25 #3.d` berstatus `PASS`**. Selanjutnya melalui **PO Option B (`2026-12-04`)**, PO menetapkan *Behavior-Based Acceptance* untuk `§25 #4` (`ONLINE_EXPORT_DEFERRED_TO_10D` sebagai roadmap/status marker, bukan konstanta wajib di `src/`, dan `{ context: "export" }` tidak diwajibkan), sehingga **`§25 #4` kini berstatus `PASS`** berbasis perilaku aktual dan bukti terverifikasi; sementara `ISO-RED-01`..`03` tetap (`INCONCLUSIVE`), `benchmark4KStatus: SKIPPED_BY_DEFAULT` (`MF_RUN_4K_BENCHMARK=1` sebagai evaluasi performa opsional terpisah), serta **verdict keseluruhan Candidate D & Sprint 10A tetap `CONDITIONAL PASS`** menunggu sign-off PO.

1. **`[OPEN / BLOCKED FOR ONLINE TRANSPORT — DIVERIFIKASI UNTUK BASELINE OFFLINE D]`** Gate 0 PoC telah menjalankan pengujian terhadap seluruh **3 Mandatory `OPEN BLOCKER`** pada `electron@45.4.1` dan mencatat hasil aktual masing-masing (`#1 FAIL`, `#2 PARTIALLY VERIFIED`, `#3 PARTIALLY VERIFIED`). Transport online dibatalkan/ditunda oleh keputusan **Kandidat D** (`PR1`–`PR6` `BLOCKED`). Untuk baseline offline **Kandidat D + Option A**, verifikasi `task-9541` dan `task-9600`–`task-9641` membuktikan **Zero HTTP/WS payload egress** pada skenario langsung (`0` hits di semua sentinel HTTP/HTTPS/WS/WSS/loopback/LAN/`preconnect`; uji redirect chain `ISO-RED-01`..`03` terpisah berstatus `INCONCLUSIVE`), sedangkan *zero-DNS guarantee* tidak dipersyaratkan untuk acceptance Sprint 10A dan `"dns-prefetch-disable"`/`A3`/`C2` tidak digunakan.
2. **`[26 NOT APPLICABLE (`NOT RUN`) + `E2E-04` `PASS` (2026-12-04)]`** Dari **27 `UT`/`IT`/`E2E` Test ID** pada §21: **26 test ID transport online** (`UT-01`..`UT-17`, `IT-01`..`IT-06`, `E2E-01`..`E2E-03`) berstatus `NOT RUN` secara historis dan `NOT APPLICABLE` terhadap Candidate D offline (`POC-01`..`POC-03` hanya memiliki hasil Gate 0). Sebaliknya, **`E2E-04`** (`Worker`/`SharedWorker`/`ServiceWorker` block Preview & Export) tetap **`APPLICABLE & MANDATORY`** dan kini berstatus **`PASS`** pada `2026-12-04` via [workerIsolationVerification.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/tests/e2e/workerIsolationVerification.mjs).
3. **Worker Isolation, Offline Hardening, & Regression Sprint 1–9 (`§25 #3` Agregat = **`PASS`**; batas `ISO-RED-01..03` = **`INCONCLUSIVE`**):**
   - **Worker Isolation (`§25 #3.b` — `MANDATORY — PASS`):** Seluruh CSP Preview (`buildPreviewEntryCsp()` di [assetProtocolCore.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/main/security/assetProtocolCore.ts#L296-L310)) dan Export (`EXPORT_RUNTIME_CSP_META` di [hyperFramesProducerAdapter.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/worker/adapters/hyperFramesProducerAdapter.ts#L86)) mencantumkan dan menegakkan `worker-src 'none'` (`100/100` unit test `PASS`). Pada Preview **`E2E-04`** (`mf-asset://`), Dedicated Worker & SharedWorker (`mf-asset://` & `blob:`) terbukti diblokir langsung oleh CSP `worker-src` (`4` event CSP), `https://` eksternal ditolak Same-Origin `SecurityError`, sedangkan `navigator.serviceWorker.register()` gagal akibat keterbatasan skema protokol `mf-asset://` (`TypeError`, `registrationCount = 0`; bukan diklaim sebagai penolakan langsung CSP). Pada Export runtime **`chrome-headless-shell@158.0.8127.36`** (`RenderCoordinator` -> `RenderWorkerHost`, `http://localhost`), `20/20` boolean telemetry lulus (`exportStatus: "complete"`, `0` canary eksekusi, `0` registrasi SW), dan pemeriksaan terisolasi memastikan `local-worker.js`, `shared-worker.js`, serta `sw.js` memicu event CSP `worker-src` dan `navigator.serviceWorker.register("./assets/sw.js")` ditolak dengan `SecurityError: ... violates the Content Security Policy`. AST dependency scanner (`dependencyScanner.ts`) tetap dicatat bukan pengganti runtime enforcement.
   - **Perilaku Isolasi Jaringan & Lockdown (`§25 #3.a` & `#3.c` — `PASS` untuk skenario langsung; `session.setProxy("<-loopback>")` diganti):** Sesuai keputusan arsitektur PO `2026-12-04`, kewajiban `session.setProxy("<-loopback>")` dihapus dari acceptance criteria Candidate D dan diganti dengan perilaku isolasi yang diverifikasi melalui **CSP, `webRequest.onBeforeRequest` request blocking, dan pengujian loopback/LAN** (`0` hits pada `task-9541`, `ISO-RED-01`..`03` tetap **`INCONCLUSIVE`**, tanpa menyatakan `webRequest`+CSP setara secara teknis dengan blackhole proxy), bersama permission/device/WebRTC lockdown (`PreviewContainerManager`, `candidateDPreviewHardeningVerification.mjs`) tanpa klaim *zero-DNS*.
   - **Regression Workflow Offline Sprint 1–9 (`§25 #3.d` — `PASS`):** Seluruh **13 E2E suite tersisa** kini telah dijalankan dan lulus (`13 PASS, 0 FAIL, 0 NOT RUN, 0 BLOCKED`: `sprint1` `task-10323`, `sprint3` `task-10417`, `sprint5` `task-10422`, `sprint6c` `task-10368`, `sprint6d` `task-10427`, `sprint7` `task-10381`, `outputdir` `task-10387`, `stabilization` `task-10392`, `largefolder` `task-10397`, `batch23` `task-10402`, `batch100` `task-10407`, `dyncap` `task-10412`, `dropdown` `task-10363`), melengkapi `100/100` unit test + `sprint2`, `sprint4`, `sprint8`, `sprint9`, `e2e04`, & `candidateDPreviewHardeningVerification.mjs` (`0` regresi Worker Isolation). Tiga kegagalan awal (`sprint3` `task-10328`, `sprint5` `task-10334`, `sprint6d` `task-10373`) terjadi di bawah *environmental contention strongly supported by evidence* (`npm start` aktif bersamaan, shared `AppData` cache, burst >20 `chrome-headless-shell`/`ffmpeg` 4K60) dan seluruhnya lulus saat re-run tanpa ubah kode/test/fixture/config. `benchmark1080p30` lulus (`7.858 ms`, `90` frames, `886.25 MB` peak Electron memory); `benchmark4KStatus: SKIPPED_BY_DEFAULT` (evaluasi opsional terpisah, `MF_RUN_4K_BENCHMARK=1`).
4. **Blokir Online Export (`ONLINE_EXPORT_DEFERRED_TO_10D` Roadmap Marker), 9 Vektor Export Egress, & Dokumentasi Option A (`§25 #4` = `PASS` per PO Option B — Behavior-Based Acceptance `2026-12-04`):**
   - **Dasar Keputusan & Status:** Sesuai keputusan PO **Option B (`2026-12-04`)**, penilaian `§25 #4` didasarkan pada perilaku aktual yang diterapkan dan teruji, bukan keberadaan literal konstanta `ONLINE_EXPORT_DEFERRED_TO_10D` maupun parameter `{ context: "export" }` di `src/`. Istilah **`ONLINE_EXPORT_DEFERRED_TO_10D`** dipertahankan sebagai **roadmap/status marker** bahwa Online Export belum tersedia di Phase 10A dan tetap ditunda hingga Phase 10D; `IT-06` tetap berstatus `NOT RUN` (historis) / `NOT APPLICABLE` thd Candidate D dan **tidak menjadi blocker `§25 #4`**.
   - **Seluruh Acceptance Behavior Terverifikasi `PASS`:** (i) Dokumentasi **Option A (`2026-12-03`)** selaras di seluruh dokumen Sprint 10A (`Zero HTTP/WS payload egress — bukan zero-DNS guarantee`); (ii) `RenderCoordinator.render()` ([renderCoordinator.ts#L60-L93](file:///f:/PROJECT/MF%20Motion%20Gen/src/main/render/renderCoordinator.ts#L60-L93)) secara tak bersyarat menjalankan `validateCompositionPreflight()` sebelum membuat `RenderWorkerHost`; (iii) Referensi URL/font eksternal ditolak via `EXTERNAL_NETWORK_DISALLOWED` / `EXTERNAL_FONT_DISALLOWED` (`RenderPreflightError`, [hostPreflightValidator.ts#L215-L305](file:///f:/PROJECT/MF%20Motion%20Gen/src/main/validation/hostPreflightValidator.ts#L215-L305)), dengan bukti `workerNeverSpawned: true` (`coordinator.host.pid === null`) di `sprint1` ([sprint1Verification.mjs#L150-L172](file:///f:/PROJECT/MF%20Motion%20Gen/tests/e2e/sprint1Verification.mjs#L150-L172)); (iv) `EXPORT_RUNTIME_CSP_META` ([hyperFramesProducerAdapter.ts#L86](file:///f:/PROJECT/MF%20Motion%20Gen/src/worker/adapters/hyperFramesProducerAdapter.ts#L86)) menegakkan `connect-src 'self'` dan `worker-src 'none'` (dengan Worker Isolation Export = `PASS` pada `task-10092`/`10256`); (v) **9 vektor dynamic Export Egress** (`fetch` HTTP/HTTPS, `XMLHttpRequest` HTTP, `WebSocket` WS/WSS pada `task-10251`, serta `navigator.sendBeacon` HTTP/HTTPS & `EventSource` HTTP/HTTPS pada `task-10286`) = **`PASS`** (`0` koneksi/byte pasca-Export); serta (vi) Regression workflow Sprint 1–9 (`§25 #3.d`) = **`PASS`** (`13/13` suite tersisa + `sprint2/4/8/9/e2e04/candidateDHardening` + unit `100/100`).
   - **Evaluasi Performa Opsional Terpisah:** `benchmark4KStatus` (`MF_RUN_4K_BENCHMARK=1`) berstatus **`SKIPPED_BY_DEFAULT`** dan dipisahkan sebagai evaluasi performa opsional — **bukan** kekurangan implementasi maupun blocker keamanan `§25 #4`. *(Kriteria desain lama mengenai stream lifecycle gateway, `EgressRequestTicketRegistry`, & Consent Ledger berlaku hanya bila egress online diaktifkan kembali oleh keputusan PO di masa depan).*
