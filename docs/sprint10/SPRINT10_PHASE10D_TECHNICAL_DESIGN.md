# MF Motion Gen 2.0 — Phase 10D Technical Design & Security Architecture
## Controlled Passive Online Preview & Deterministic Online Export (`Opsi 1 — Offline Snapshot Materializer`)

- **Status:** **PO Approved, Implemented, & Verified `PASS` (`2026-12-06`)**
- **Target File:** `docs/sprint10/SPRINT10_PHASE10D_TECHNICAL_DESIGN.md`
- **Prerequisite Baseline:** `main` @ `c63ca76` (**Phase 10C `PASS`** — Local Single-Threaded WASM, membangun di atas Phase 10B `363a370` & Sprint 10A Candidate D `385e53f`)
- **Pinned Runtime:** Windows x64, `electron@45.4.1` (`Chromium 156.0.8078.100`, `Node.js 24.22.3`), `@hyperframes/engine@0.9.93`, `@hyperframes/producer@0.9.93`, `chrome-headless-shell@158.0.8127.36`

---

## 1. Keputusan Product Owner & Kontrak Scope Phase 10D

Berdasarkan keputusan PO tanggal `2026-12-06` atas **Phase 10D Gate Brief**:

1. **Arsitektur Transport Resmi: `Opsi 1 — Offline Snapshot Materializer` (Zero Renderer Egress):**
   - Baik **Preview (`WebContentsView` `mf-asset://`)** maupun **Export (`chrome-headless-shell@158` via `RenderWorker`)** **tetap 100% tertutup dari egress jaringan langsung** (`networkPolicyManager.ts` dan `EXPORT_RUNTIME_CSP_META` / `EXPORT_WORKER_SCRIPT_HTTP_CSP` tidak dilonggarkan ke `https://*`).
   - Tidak ada localhost MITM proxy, tidak ada ephemeral CA, dan verifier TLS Chromium tidak pernah dioverride (`setCertificateVerifyProc` tetap tidak dipakai) — sehingga **Gate 0 `OPEN BLOCKER #1`** (*`onBeforeSendHeaders` `0` calls pada `protocol.handle("https")`*) tereliminasi secara arsitektural.
   - Seluruh aset pasif eksternal (`https://`) yang statis dan diizinkan eksplisit oleh user diunduh oleh **Main Process** melalui `EgressPolicyEngine` + `PinnedDnsResolver` → diverifikasi MIME + magic bytes → disimpan ke working copy lokal terisolasi (`.mf-snapshots/`) → direwrite ke path lokal relatif sehingga Preview dan Export memakan **byte snapshot identik**.
2. **Skema `.mfproj` v2 & Portabilitas Consent:**
   - Menaikkan `MFPROJ_SCHEMA_VERSION` dari `1` ke `2` (`MfProjManifestV2`) sambil menjaga kompatibilitas baca penuh untuk `.mfproj` **`v1`**.
   - Menyimpan `externalAllowlist` & `allowlistDigestSha256` per project, serta mencatat integritas file `.mf-snapshots/` di `fileSha256ByRelPath`.
   - Karena `.mfproj` menyematkan `.mf-snapshots/`, membuka `.mfproj` v2 di mesin lain tetap bisa **Preview & Export offline 100%** dari snapshot terverifikasi SHA-256 tanpa akses internet. Namun untuk **mengunduh / me-refresh** resource eksternal apa pun dari `.mfproj` pihak ketiga (atau allowlist yang belum punya consent lokal valid), user **wajib melihat modal Consent Allowlist eksplisit** terlebih dahulu (didukung DPAPI-HMAC local consent cache di `%LOCALAPPDATA%\MF Motion Gen\consent-ledger.json` per `(projectId/archiveSha256, allowlistDigestSha256)` agar project lokal sendiri tidak ditanya berulang kali).
3. **DNS/SSRF Guard & Resource Limits (Zero-Dependency):**
   - `PinnedDnsResolver` dibangun di Main Process tanpa dependensi npm eksternal baru, memakai validator CIDR IANA IPv4 + IPv6 + IPv4-mapped IPv6 (`::ffff:0:0/96`), pola `node:https` single-lookup + custom `net.LookupFunction` kompatibel `Node.js 24.22.3` (`options?.all === true` → array), serta verifikasi `socket.remoteAddress`.
   - Batas baku per sesi/download: **`<= 25 MB` per file** (compressed maupun decompressed), **`<= 150 MB` total per sesi materialisasi**, **timeout `15 detik` per request**, **maks `3` redirect hop** dengan re-evaluasi allowlist & DNS pin per hop, **blokir mutlak `.svg` / `image/svg+xml` eksternal**, dan **blokir mutlak remote `<script>`** (JS library eksternal tetap lewat jalur offline Sprint 9: Bundled Catalog / On-Demand SHA-256 / Local Attach).
4. **Kebijakan Missing-`ACAO` / Tainted Canvas Transparency:**
   - Main fetcher selalu mengunduh secara **anonim** (nol cookie, nol header `Authorization`, nol kredensial).
   - Aset statis (`stylesheet`, `font`, `image`, `media`) yang tidak mengirim header `Access-Control-Allow-Origin` tetap dapat dimaterialisasi untuk rendering DOM/`@font-face`, namun mencatat `corsStatus: "missing_acao" | "acao_allowed"` pada snapshot manifest dan memicu peringatan diagnostik (`EXTERNAL_CORS_TAINT_WARNING`) jika komposisi terdeteksi memakai `<canvas>` / WebGL — serta tersedia opsi strict-CORS opt-in bila user ingin menolak asset tanpa `ACAO`.

### Explicit Non-Goals Phase 10D
- **Dynamic Runtime External URLs:** `fetch("https://...")`, `XMLHttpRequest.open("GET", "https://...")`, `new Image().src = apiBase + id`, atau dynamic `import("https://...")` tetap ditolak di preflight & runtime (`EXTERNAL_NETWORK_DISALLOWED`). (Bila nanti dibutuhkan, menjadi scope terpisah *IPC `fetch_data` JSON Bridge / Live MITM PoC*).
- **Remote Arbitrary JS / Remote `.wasm` arbitrer / External SVG:** Tetap diblokir keras; library JS pakai Sprint 9, WASM pakai Phase 10C lokal (`<= 25 MB`).

---

## 2. Arsitektur End-to-End (`Opsi 1 — Offline Snapshot Materializer`)

```mermaid
flowchart TD
  HTML["Imported HTML / CSS (External Passive URLs)"] --> Scanner["dependencyScanner.ts (Detect static external stylesheet, font, image, media + allowlist hosts)"]
  Scanner -->|Unapproved external URLs| Gate["Studio UI Modal: Explicit Host Allowlist Consent"]
  Gate -->|User Approves Hosts + Resources| MainFetch["Main: SnapshotCoordinator + EgressPolicyEngine"]
  MainFetch -->|Single DNS Lookup + IANA Public IP Check| NodeHttps["Pinned node:https Client (TLS >= 1.2, redirect=manual <= 3 hops, 0 cookies)"]
  NodeHttps -->|25MB/file, 150MB/session, Magic-Bytes + No SVG/JS| SnapDir["Working Copy: .mf-snapshots/ + snapshots.lock.json (SHA-256)"]
  SnapDir -->|Recursive CSS @import/url() Resolve + Re-consent if new host| SnapDir
  SnapDir -->|Deterministic Rewrite Plan| WorkingHtml["Working Copy HTML/CSS (./.mf-snapshots/...)"]
  WorkingHtml --> Preview["Preview WebContentsView (mf-asset://, Zero Egress)"]
  WorkingHtml --> Export["Export RenderWorker (chrome-headless-shell@158, Zero Egress)"]
  Preview <-->|Identical Local Bytes| Parity["CompositionParityVerifier (SSIM/MAE Parity Gate)"]
  Export <-->|Identical Local Bytes| Parity
```

### Detail Alur Eksekusi

1. **Preflight & Discovery (`src/main/validation/dependencyScanner.ts` & `hostPreflightValidator.ts`):**
   - Memperluas scanner agar seluruh referensi pasif eksternal (`<link rel="stylesheet">`, `<style>` `@import`/`url()`, inline `style="background:url(...)"`, `<img src>`, `<img srcset>`, `<video src|poster>`, `<audio src>`, `<source src>`, serta `@import`/`@font-face src` di CSS lokal) tercatat dengan kategori eksplisit (`"stylesheet" | "font" | "image" | "media"`), canonical `hostname`, `scheme`, dan apakah host internal/invalid (mis. `http://`, `127.0.0.1`, `.svg`).
   - Selama belum dimaterialisasi ke `.mf-snapshots/`, preflight **Export** (`RenderCoordinator.render()`) dan preflight ketat Preview (`openVerifiedDirectory` / `validateCompositionPreflight`) tetap memblokir URL eksternal (`EXTERNAL_NETWORK_DISALLOWED` / `EXTERNAL_FONT_DISALLOWED`) — sehingga isolasi default-deny Sprint 1–10C **tidak pernah mundur sedikit pun**.
2. **Allowlist & Consent Validation (`src/main/security/egressPolicyEngine.ts` + `consentLedgerService.ts`):**
   - Setiap target host harus lolos static validation terlebih dahulu (`https:`, port `443` kecuali `allowLocalHttpForTest`, zero userinfo, valid FQDN non-privat/non-`.local`).
   - Exact host allowlist (tanpa wildcard `*`) mengikat tuple `(hostname, allowedResourceTypes)`.
   - `ConsentLedgerService` menyimpan entri persetujuan user terikat `(allowlistDigestSha256, archiveOrCompositionKey)` memakai Electron `safeStorage` (DPAPI Windows) + HMAC-SHA256 lokal agar tidak bisa dipalsukan lewat edit JSON biasa. Jika DPAPI tidak tersedia di environment test terisolasi, tersedia mock/ephemeral key provider yang **tidak** membypass UI consent di runtime produksi.
3. **DNS Pinning & SSRF Protection (`src/main/security/pinnedDnsResolver.ts`):**
   - Menggunakan `dns.promises.lookup(hostname, { all: true, verbatim: true })` sekali sebelum dial TCP/TLS.
   - Menolak seketika (`ERR_EGRESS_PRIVATE_IP`) bila ada SATU SAJA record IPv4 atau IPv6 yang bukan IP unicast global publik (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `0.0.0.0/8`, `192.0.0.0/24`, `192.0.2.0/24`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4`, `::`, `::1`, `::ffff:0:0/96` dengan ekstraksi IPv4 inner, `fc00::/7`, `fe80::/10`, `ff00::/8`, `2001:db8::/32`).
   - Mengimplementasikan custom `net.LookupFunction` kompatibel **`Node.js 24.22.3`** (`autoSelectFamily` memanggil `lookup(host, { all: true }, cb)` → wajib mengembalikan array `dns.LookupAddress[]`, bukan string scalar) yang mengembalikan daftar IP tervalidasi dari cache satu kali tersebut tanpa OS DNS lookup kedua.
   - Pada callback `socket` setelah connect (`secureConnect`), memeriksa `socket.remoteAddress` benar-benar ada di himpunan IP terpinning, lalu mempertahankan SNI `servername: hostname` dan `rejectUnauthorized: true`, `minVersion: "TLSv1.2"`.
4. **3-Layer Inspection, Compression Cap, & Recursive CSS Discovery (`src/main/snapshots/snapshotFetcher.ts`):**
   - Menangani HTTP `301`/`302`/`303`/`307`/`308` secara manual (`maxRedirects = 3`): setiap `Location` di-resolve dengan `new URL(loc, currentUrl)`, wajib tetap `https:`, port `443`, tidak masuk IP privat, **dan domain redirect target wajib ada dalam allowlist project yang telah disetujui** (jika tidak, gagal fail-closed `ERR_EGRESS_REDIRECT_BLOCKED`).
   - Streaming byte + dekompresi (`gzip`/`deflate`/`br`) memakai transform stream berbatas ketat (`<= 25 MB` baik `compressedBytes` maupun `decompressedBytes`, `<= 150 MB` agregat per sesi materialisasi lewat `SessionQuotaLedger`).
   - Mengirim header `User-Agent` Chromium desktop modern (`Chrome/156.0.0.0`) agar CDN font seperti Google Fonts mengembalikan CSS `.woff2` modern yang konsisten dengan Preview & Export.
   - **Validasi MIME & Magic Bytes (`<= 8 KB` prefix):**
     - `stylesheet` → `text/css` (menolak `<svg`, `<!doctype html>`, `<script` jika HTML masquerading). Tokenizes CSS `@import` & `url(...)` dengan parser CSS aman (handling komentar `/*...*/`, quoted/unquoted, escape dasar) untuk menemukan sub-aset (mis. `https://fonts.gstatic.com/...woff2`). **Bila sub-aset CSS merujuk hostname baru yang belum ada di allowlist** (misal CSS `fonts.googleapis.com` menunjuk `fonts.gstatic.com`), materializer menghentikan fase download pada URL tersebut dan meminta konfirmasi allowlist tambahan dari user (two-step / unified pre-approval)!
     - `font` → MIME font valid + magic signature `wOF2`, `wOFF`, TTF (`00 01 00 00` / `true`), atau `OTTO`.
     - `image` → `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/avif` + magic bytes (**menolak total `.svg` / `image/svg+xml` / `<svg` / `<?xml`**).
     - `media` → `video/mp4`, `video/webm`, `audio/mpeg`, `audio/mp4`, `audio/ogg`, `audio/wav` + magic bytes.
5. **Working Copy Materialization, Rewrite Diff, & `.mfproj` v2 (`src/main/snapshots/snapshotMaterializer.ts`, `src/main/project/projectArchiveService.ts`):**
   - Seperti kebijakan Sprint 9, source asli user tidak pernah ditimpa: jika komposisi masih `original_file`, materializer mempromosikannya ke `working_copy` terlebih dahulu.
   - Menulis file bersih ke `<workingCopy>/.mf-snapshots/<hash8>-<safeName>.<ext>` + menulis `snapshots.lock.json` dan CSS snapshot yang URL-nya sudah di-rewrite menjadi relatif (`./<file>`), lalu menerapkan rewrite URL HTML ke working copy dengan SHA-256 optimistic lock check.
   - `MfProjManifestV2` (`schemaVersion: 2`) menambahkan `externalAllowlist` dan `allowlistDigestSha256` (opsional di UI saat project pure-offline, namun selalu terbaca bersih untuk `v1` maupun `v2`). `compositionParityVerifier.ts` menyertakan hash `.mf-snapshots/` dan `allowlistDigestSha256` dalam parity binding agar perubahan allowlist/snapshot men-trigger verifikasi parity ulang.

---

## 3. Rencana Implementasi Bertahap (`PR1`–`PR4`) & File Terdampak

| Paket | Fokus | File Baru / Diubah |
|---|---|---|
| **PR1 — Security Core & DNS Pinning** | Contracts + IANA CIDR validator + Node 24 `PinnedDnsResolver` + `EgressPolicyEngine` + `SessionQuotaLedger` + DPAPI-HMAC `ConsentLedgerService` | *Baru:* `src/shared/egressContracts.ts`, `src/main/security/pinnedDnsResolver.ts`, `src/main/security/egressPolicyEngine.ts`, `src/main/security/consentLedgerService.ts` |
| **PR2 — Safe Fetcher & Recursive CSS/HTML Materializer** | HTTP streaming manual redirects (`<= 3` hops), zlib bomb cap (`25 MB`), 3-layer MIME/magic inspector (no SVG/JS), `.mf-snapshots/` writer & HTML/CSS rewriter | *Baru:* `src/main/snapshots/snapshotFetcher.ts`, `src/main/snapshots/snapshotMaterializer.ts`; *Ubah:* `src/main/validation/dependencyScanner.ts` (tangkap `<img srcset>`, `<video poster>`, CSS `@import`, host/type breakdown) |
| **PR3 — Project Persistence `.mfproj` v2 & Workspace/IPC** | `MfProjManifestV2` backward-compat `v1`, parity digest binding, Studio IPC handlers (`approveAndSnapshotExternalAssets`, allowlist inspection/revoke) | *Ubah:* `src/shared/projectContracts.ts`, `src/main/project/projectArchiveService.ts`, `src/main/project/projectWorkspaceManager.ts`, `src/main/verification/compositionParityVerifier.ts`, `src/main/ipc/studioIpcHandler.ts`, `src/preload/studioPreload.cts` |
| **PR4 — Studio UI Allowlist & Consent UX** | Panel/modal persetujuan host eksternal, tampilan kategori aset + warning `missing_acao`/taint + badge status snapshot offline-ready (Bahasa Indonesia natural) | *Ubah:* `src/shared/uiStrings.ts`, `src/renderer/index.html`, `src/renderer/studioApp.ts`, `docs/INDONESIAN_UI_GLOSSARY.md` |

---

## 4. Threat Model & Edge Case Coverage

1. **DNS Rebinding / Dual-Stack SSRF (`PR1`):** `PinnedDnsResolver` hanya melakukan 1 DNS lookup (`all: true`) dan menolak **seluruh** query jika salah satu IP record adalah IP privat/loopback/link-local/`::ffff:127.0.0.1`, lalu mengunci soket ke IP hasil validasi (`socket.remoteAddress` check).
2. **Redirect Bounce ke Loopback/Domain Liar (`PR2`):** `redirect: "manual"`, setiap hop divalidasi ulang; redirect ke `127.0.0.1`, `http://`, atau host di luar allowlist dibatalkan sebelum request hop baru keluar.
3. **Zlib Compression Bomb / Slowloris (`PR2`):** Baik bytes di wire maupun bytes hasil `gunzip`/`brotliDecompress` dihitung sinkron per chunk (abort stream segera di byte ke-`25 MB + 1`), serta hard deadline timeout `15 detik`.
4. **Remote SVG / HTML / JS Masquerading (`PR2`):** Respon image `.svg`, `image/svg+xml`, atau body `<svg`/`<?xml` ditolak mutlak; respon `text/html` atau JS pada request `stylesheet`/`font`/`image`/`media` ditolak oleh validator magic bytes.
5. **Secondary Host Hidden Inside External CSS (`PR2`):** CSS dari `fonts.googleapis.com` memuat URL ke `fonts.gstatic.com` — materializer mendeteksi host baru sebelum mengunduhnya, sehingga `fonts.gstatic.com` **tidak** terambil diam-diam tanpa izin eksplisit user.
6. **Project Cross-Contamination & Stale `.mfproj` Parity (`PR3`):** `externalAllowlist` terikat pada project aktif; pergantian/tutup project membersihkan state allowlist & consent in-memory; edit/hapus snapshot terdeteksi SHA-256 manifest `mfproj`.

---

## 5. Rencana Pengujian Wajib

1. **Unit Tests (`npm run test:unit`):**
   - `pinnedDnsResolver.test.mjs`: tolak IPv4 private/loopback/CGNAT/link-local (`169.254.169.254`), IPv6 `::1`/`fe80::`/`fc00::`, `::ffff:127.0.0.1`, dual-record (`93.184.216.34` + `127.0.0.1`), mock Node 24 `lookup({ all: true })` verification.
   - `egressAndSnapshot.test.mjs`: `redirect: "manual"` > 3 hops & redirect ke unlisted/loopback diblokir; gzip/brotli bomb > 25 MB dibatalkan; SVG payload berkedok `.png` ditolak magic-byte check; host allowlist exact matching (no wildcard); DPAPI consent ledger verification & fallback.
   - `projectPersistence.test.mjs`: save/open `.mfproj` v2 dengan `externalAllowlist` & `.mf-snapshots/` + backward-compatible open `.mfproj` v1.
2. **Electron Security & Parity E2E Tests (`tests/e2e/phase10dSnapshotVerification.mjs`):**
   - Server HTTPS lokal (atau loopback test mode terisolasi dengan sertifikat test) + DNS/sentinel listener mensimulasikan **Google Fonts-style CSS (`fonts.css` -> `.woff2` dari host ke-2) + gambar eksternal (`image/png`) + dynamic `fetch("https://...")` negatif**:
     - Tanpa consent → preflight menolak Export & Preview (`workerNeverSpawned: true`).
     - Consent host CSS tanpa host font ke-2 → gagal meminta approval host ke-2, `0` hit tak berizin ke host ke-2.
     - Setelah approval lengkap → `.mf-snapshots/` termaterialisasi ke working copy; Preview (`mf-asset://`) menampilkan custom font + gambar; Export (`chrome-headless-shell@158`) menghasilkan video MP4 **tanpa 1 pun koneksi internet keluar saat render** (`sentinel hits = 0` selama Preview maupun Export!), dengan Preview–Export visual parity **`SSIM >= 0.985`**.
     - Dynamic JS `fetch("https://...")`, remote `<script>`, dan remote `.svg` tetap terblokir.
     - Save ke `.mfproj` v2 → buka ulang → Export offline langsung `PASS` dari snapshot tanpa perlu fetch internet ulang.
   - Re-run regression suite unit & E2E terdampak (`sprint2`, `sprint4`, `sprint7`, `sprint9`, `e2e04`, `localwasm`).

---

## 6. Hasil Verifikasi Aktual (`2026-12-06`)

1. **Typecheck & Build:** `npm run typecheck; npm run build` **`PASS`** (`task-11887`, exit `0`).
2. **Unit Tests (`npm run test:unit`):** **`110/110 PASS`** across `16` suites (`0` fail, `0` skipped; `task-11837` outside sandbox; sandbox run `task-11833` sebelumnya hanya gagal pada 2 test symlink Windows `EPERM`). Mencakup test baru `pinnedDnsResolver.test.mjs`, `egressAndSnapshot.test.mjs`, serta pembaruan `.mfproj` v2 di `projectPersistence.test.mjs` dan `multiCompositionWorkspace.test.mjs`.
3. **Phase 10D E2E (`node scripts/run-electron-e2e.mjs phase10d` — `tests/e2e/phase10dSnapshotVerification.mjs`):** **`PASS`** pada 2 eksekusi berturut-turut (`task-11898` 46s, `task-11904` 17s; setelah 1 gagal intermiten pada run awal `task-11891` di baris 321 sebelum sinkronisasi assertion two-step). Membuktikan DPAPI `safeStorage` round-trip nyata, two-step UI consent modal, materialisasi `.mf-snapshots/` + `snapshots.lock.json`, `0` network hits saat Preview & Export, parity SSIM `0.997937–0.998014`, serta reopen & export `.mfproj` v2 secara offline (`complete`, `consoleErrorCount: 0`).
4. **Impacted Regression E2E Suites (`7/7 PASS`):**
   - `sprint7` (`task-11910`, 28s) — `SPRINT_7_PROJECT_PERSISTENCE_PASS`
   - `batch100` (`task-11916`, 48s) — `reopened100: 100`, `batch100Completed: 100`
   - `sprint9` (`task-11922`, 1m17s) — `consoleErrorCount: 0`, `8/8` sub-tests `PASS`
   - `sprint2` (`task-11930`, 29s) — `SPRINT 2 SECURE PREVIEW E2E PASSED`
   - `sprint4` (`task-11940`, 17s) — `SPRINT 4 IMPORT & ASSET TREE E2E PASSED`
   - `e2e04` (`task-11946`, 24s) — `E2E-04 PHASE 10B CONTROLLED WORKER & ISOLATION PASSED` (`BIT_IDENTICAL`, SSIM `0.998724–0.998761`, `0` sentinel hits)
   - `localwasm` (`task-11952`, 21s) — `PHASE 10C LOCAL SINGLE-THREADED WASM E2E PASSED` (`BIT_IDENTICAL`, SSIM `0.998675–0.998706`, `0` sentinel hits)
5. **Batasan Kejujuran:** Suite E2E di luar 7 suite terdampak (`sprint3`, `sprint5`, `sprint6a`–`sprint6c`, `stabilization`) tidak dijalankan ulang di Phase 10D karena area intinya tidak dimodifikasi, dan `sprint6d` (`benchmark4KStatus`) tetap **`SKIPPED_BY_DEFAULT`**.
