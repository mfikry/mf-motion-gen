# MF Motion Gen 2.0 — Security Architecture & Threat Model
## Phase 4: Untrusted Content Isolation & Hardening Specification (Final Polish Draft)

**Dokumen:** Arsitektur Keamanan & Model Ancaman (Security Architecture & Threat Model Final Polish Draft)  
**Tahap:** Phase 4 — Architecture & Design  
**Tanggal:** 24 November 2026  
**Penulis:** Antigravity (Implementation Engineer & Technical Researcher)  
**Reviewer:** ChatGPT (Project Manager & Technical Architect)  
**Persetujuan & Keputusan:** Product Owner (User)  
**Status Dokumen:** REVISED DRAFT FOR PM & PO REVIEW (Pending Validation Gate)

---

## Bagian Khusus: PM Final Polish Corrections & Decision Status

Revisi ini menyelesaikan seluruh temuan mikro-koreksi terakhir dari Project Manager (PM):
1. **Protocol Main Document Authorization (Tanpa Bergantung `request.destination`):**
   - Menghapus ketergantungan pada `request.destination === 'document'` pada `protocol.handle()` karena ketersediaannya tidak dijamin konsisten pada `GlobalRequest` di semua versi Electron.
   - Menggunakan **`webRequest.details.resourceType === 'mainFrame'`** + exact entry URL allowlist di `NetworkPolicyManager`, serta memakai **strict undefined check (`request.initiatorOrigin === undefined`)** di `protocol.handle()` hanya untuk exact permitted entry HTML. Origin opaque (`null` atau `"null"`) dan empty string (`""`) **wajib ditolak** dengan `403`. Seluruh subresource wajib memiliki exact `request.initiatorOrigin`.
2. **WebContents Navigation Guard (`will-redirect` & Programmatic Load Guard):**
   - Menambahkan listener **`will-redirect`** sejajar dengan `will-navigate` pada `WebContents`, dan tetap menolak popup via `setWindowOpenHandler()`.
   - Mendokumentasikan bahwa `will-navigate` **tidak menangkap pemanggilan programatik `loadURL()` maupun `goBack()`/`back()`**, sehingga seluruh navigasi programatik dari Main Process diwajibkan melewati gatekeeper tunggal yang hanya mengizinkan exact entry URL.
3. **Perlindungan Windows Alternate Data Stream (ADS) & Path Ambiguity:**
   - Menolak karakter `:` (termasuk `%3a`) **pada setiap segmen path**, bukan hanya drive-letter di awal path, untuk menutup celah NTFS Alternate Data Streams (`file.png:Zone.Identifier`, `index.html::$DATA`), lengkap dengan test case eksplisit.
4. **Lainnya (Dipertahankan dari Putaran Sebelumnya):**
   - Penghapusan `--disable-web-security=false`, validasi raw URL sebelum `new URL()`, Byte Range handler RFC-compliant + 7 test matrix, dedicated ephemeral preview session partition, dan label residual TOCTOU.
   - *Status: Proposed (Menunggu Persetujuan PM & PO).*

---

## 1. Prinsip Keamanan Dasar (*Core Security Principles*)

Sesuai ketentuan non-negosiasi pada `AGENTS.md`:
> *"Imported HTML, JavaScript, CSS, SVG, images, and archives are untrusted. Never expose Node, filesystem, shell, process, credentials, or privileged IPC to imported content. Do not treat a Web Worker or browser sandbox alone as a complete security strategy."*

Seluruh konten yang diimpor pengguna (termasuk kode HTML hasil AI Studio) **wajib diperlakukan sebagai muatan tidak tepercaya (*untrusted payload*)** yang berpotensi memuat skrip eksploitasi browser, teknik pelarian sandbox (*sandbox escape*), maupun serangan injeksi sistem operasi.

---

## 2. Model Ancaman & Vektor Serangan (*Threat Modeling*)

```mermaid
flowchart TD
    subgraph Attackers ["Sumber Ancaman Eksternal"]
        MaliciousPayload["Untrusted HTML / JS / SVG / Archive Payload (Gemini AI Studio / Untrusted Source)"]
    end

    subgraph Attack_Vectors ["Vektor Serangan yang Dicegah"]
        V1["Vektor 1: XSS-to-RCE via Node Integration / Preload Leak"]
        V2["Vektor 2: Directory Traversal / Zip Slip / Symlink Race (TOCTOU)"]
        V3["Vektor 3: Privileged IPC Spoofing / Parameter Tampering"]
        V4["Vektor 4: Denial of Service (Infinite Loops / Memory Bombs / Process Hang)"]
        V5["Vektor 5: Data Exfiltration via Network (Fetch/XHR/WebSocket/Arbitrary file:)"]
        V6["Vektor 6: Cross-Session Data Leak via Standard Scheme Local Storage"]
    end

    subgraph Defense_Mechanisms ["Mekanisme Pertahanan Berlapis (Defense in Depth)"]
        D1["Isolasi Proses & Konteks: nodeIntegration: false, contextIsolation: true, no Preload"]
        D2["Containment realpath + path.relative + FD Read (Residual TOCTOU), Anti-Symlink"]
        D3["Zod Schema Validation & senderFrame Origin Check pada IPC Main"]
        D4["6-Tier Watchdog & Windows Process Tree Kill (taskkill Prototype)"]
        D5["Centralized Network Policy: Blokir HTTP/S/WS/FTP/file:, Exact Origin mf-asset://sessionId/"]
        D6["Ephemeral Storage Policy: session.clearStorageData & Temp Purge"]
    end

    MaliciousPayload --> V1 & V2 & V3 & V4 & V5 & V6
    V1 --> D1
    V2 --> D2
    V3 --> D3
    V4 --> D4
    V5 --> D5
    V6 --> D6
```

---

## 3. Rincian Batas Eksekusi & Isolasi (*Execution Boundaries*)

### 3.1 Boundary 1: Host Main Process (Privileged Zone)
- **Tingkat Kepercayaan:** Trusted.
- **Akses Sistem:** Memiliki akses ke Node.js runtime, sistem berkas lokal, pemanggilan biner `ffmpeg.exe`, dan jendela sistem operasi.
- **Kebijakan Keamanan:**
  - Bertindak sebagai gerbang (*gatekeeper*) tunggal yang memvalidasi seluruh input pengguna melalui Zod runtime validation.
  - Memeriksa asal frame pengirim pada setiap panggilan IPC (`event.senderFrame`).
  - Menolak seluruh permintaan navigasi yang tidak menuju ke berkas lokal terverifikasi.
  - Mematikan kemampuan devtools dan remote debugging pada build rilis produksi.

### 3.2 Boundary 2: Studio UI Renderer Process (Semi-Trusted Zone)
- **Tingkat Kepercayaan:** Trusted UI.
- **Akses Sistem:** Tidak memiliki akses langsung ke Node.js (`nodeIntegration: false`).
- **Kebijakan Keamanan:**
  - Hanya dapat berkomunikasi dengan Main Process melalui API typed yang diekspos secara ketat oleh `contextBridge` di skrip preload `src/preload/index.ts`.
  - Mengelola tampilan antarmuka React dan scrubber timeline.
  - Tidak mengeksekusi konten HTML impor di dalam konteks DOM-nya sendiri.

### 3.3 Boundary 3: Preview Container (Untrusted Zone)
- **Tingkat Kepercayaan:** UNTRUSTED.
- **Partisi Session Ephemeral Terpisah:** Preview **WAJIB menggunakan dedicated ephemeral Electron Session/partition** (`session.fromPartition('preview-' + activeSessionId, { cache: false })`), terpisah total dari Session utama Studio UI agar kebijakan `webRequest`, handler protokol, dan partisi storage tidak pernah bercampur dengan antarmuka aplikasi.
- **Redesain Boundary Preview & Navigation Allowlist:**
  1. **Target Utama — Dedicated `WebContentsView` di atas Origin Sesi (`mf-asset://<sessionId>/index.html`):** Memiliki proses renderer OS terpisah murni di luar UI Studio dengan `WebPreferences` mandiri (`nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, zero preload). Karena dokumen HTML dan aset lokal berada di origin exact yang sama (`mf-asset://<sessionId>`), seluruh pemuatan aset berjalan sebagai **same-origin** tanpa opaque origin `null` maupun `Access-Control-Allow-Origin: null`.
  2. **Navigation Allowlist & Programmatic Guard di Level `WebContents`:**
     - Main Process memasang listener **`will-navigate`** dan **`will-redirect`** pada `WebContents` preview view: kedua handler menolak seluruh navigasi atau redirect yang bukan menuju exact entry HTML URL (`mf-asset://<sessionId><allowedEntryPath>`).
     - **Batasan `will-navigate`:** Event `will-navigate` di Electron **tidak menangkap pemanggilan programatik `webContents.loadURL()` maupun `navigationHistory.goBack()` / `back()`**. Oleh karena itu, seluruh navigasi programatik dari Main Process wajib melalui helper tunggal `loadAuthorizedPreviewEntry(view, entryUrl)` yang memvalidasi exact entry URL, serta menonaktifkan/membersihkan riwayat navigasi (*back/forward disabled*).
     - Seluruh jendela baru dan popup tetap diblokir absolut via `webContents.setWindowOpenHandler(() => ({ action: 'deny' }))`.
  3. **Alternatif Fallback — Sandboxed `<iframe>` (`sandbox="allow-scripts"`):** Membagi proses OS dengan UI Renderer dan menciptakan **opaque origin `null`**. Memperlakukan origin `null` sebagai trusted origin melalui `Access-Control-Allow-Origin: null` adalah anti-pattern keamanan. Oleh karena itu, **`WebContentsView` dengan exact origin dan session partisi terpisah adalah arsitektur yang direkomendasikan**.
- **Keputusan Final:** Menunggu verifikasi empiris responsivitas scrubbing pada **Security Spike 4.2**.
- **Kebijakan Keamanan Mutlak:**
  - **Zero Preload Exposure:** Kontainer preview **SAMA SEKALI TIDAK DIBEKALI PRELOAD SCRIPT**. Variabel global seperti `window.api`, `window.electron`, `require`, atau `process` bernilai `undefined`.
  - **Zero Node & IPC Access:** Tidak memiliki akses ke `ipcRenderer`. Komunikasi dari Studio UI ke preview hanya menggunakan `MessagePort` / pesan satu arah dengan payload waktu tervalidasi.
  - **Larangan Akses Arbitrer `file:`:** Seluruh aset lokal hanya dilayani melalui protokol terisolasi `mf-asset://<sessionId>/...`.

### 3.4 Boundary 4: Render Worker (`utilityProcess` & Headless Browser)
- **Tingkat Kepercayaan:** Trusted Orchestrator + Untrusted Browser Execution.
- **Mekanisme Kerja:**
  - `utilityProcess` berjalan dengan Node.js aktif untuk memanggil child process biner browser dan biner FFmpeg.
  - Konten HTML/JS impor **DILARANG KERAS dieksekusi di dalam Node runtime `utilityProcess`**.
  - `utilityProcess` menginstruksikan `chrome-headless-shell` via Chrome DevTools Protocol (CDP) untuk memuat HTML di dalam browser headless terisolasi dengan flag keamanan sandbox aktif (`--enable-sandbox`).
  - **Same-Origin Policy (SOP) Default Aktif:** Flag `--disable-web-security` (atau varian apa pun termasuk `--disable-web-security=false`) **DILARANG KERAS** ditambahkan pada argumen peluncuran Chromium. Same-Origin Policy harus selalu aktif secara default oleh engine Chromium.
  - Browser headless menangkap frame gambar mentah RGBA via `HeadlessExperimental.beginFrame` dan mengalirkannya langsung ke stdin pipe `ffmpeg.exe`.

---

## 4. Kebijakan Keamanan Jaringan, Skema Kustom & File System

### 4.1 Kebijakan Akses Jaringan Terpusat (*Default-Deny Network Policy*)

#### 1. Koreksi Cakupan Filter Electron `webRequest`, Validasi URL & Sentralisasi Listener:
- **Partisi Terisolasi:** Kebijakan ini dipasang secara eksklusif pada **dedicated ephemeral preview session** (`session.fromPartition('preview-' + activeSessionId, { cache: false })`), terpisah dari Studio UI session.
- **Koreksi Cakupan Filter `*://*/*`:** Dalam spesifikasi match pattern Chromium/Electron, pola `*://*/*` **HANYA mencakup skema `http://` dan `https://`**. Pola tersebut **TIDAK memblokir `file:`, `ftp:`, `ws:`, maupun `wss:`**.
- **Aturan Single-Listener Electron:** Pada API `session.webRequest`, **hanya listener terakhir yang didaftarkan pada event yang sama yang akan dieksekusi**. Pemasangan `onBeforeRequest` disentralisasikan pada satu `NetworkPolicyManager` per sesi.
- **Validasi Exact Origin via URL Parsing (Bukan String Prefix):** Validasi tidak boleh hanya mengandalkan `startsWith()` string prefix; URL wajib diparsing menggunakan `new URL(details.url)` untuk memeriksa `protocol === 'mf-asset:'`, `hostname === activeSessionId`, `port === ''`, dan `username/password === ''`.
- **Verifikasi Filter pada Electron Target:** Daftar pola `['<all_urls>', 'ws://*/*', 'wss://*/*', 'file://*/*', 'ftp://*/*']` **wajib diuji secara empiris** di Electron target pada Security Spike 4.2 untuk memverifikasi bahwa tidak ada pola yang ditolak parser Electron dan setiap skema benar-benar terintersep.

```typescript
// src/main/security/networkPolicyManager.ts
import { session } from 'electron';

export function registerCentralizedNetworkPolicy(
  previewSession: Electron.Session,
  activeSessionId: string,
  allowedEntryPath: string // Misal '/index.html'
): void {
  // Listener tunggal terpusat pada dedicated ephemeral preview session
  previewSession.webRequest.onBeforeRequest(
    { urls: ['<all_urls>', 'ws://*/*', 'wss://*/*', 'file://*/*', 'ftp://*/*'] },
    (details, callback) => {
      try {
        const parsed = new URL(details.url);
        const isValidCustomSession =
          parsed.protocol === 'mf-asset:' &&
          parsed.hostname === activeSessionId &&
          parsed.port === '' &&
          parsed.username === '' &&
          parsed.password === '';

        // 1. Otorisasi Dokumen Utama (mainFrame): HANYA mengizinkan exact entry HTML URL sesi
        if (details.resourceType === 'mainFrame') {
          const isExactEntry =
            isValidCustomSession &&
            parsed.pathname === allowedEntryPath &&
            parsed.search === '';
          if (isExactEntry) {
            return callback({ cancel: false });
          }
          console.warn(`[SECURITY VIOLATION] Blocked non-entry mainFrame load: ${details.url}`);
          return callback({ cancel: true });
        }

        // 2. Tolak seluruh subFrame secara eksplisit (selaras dengan CSP frame-src 'none')
        if (details.resourceType === 'subFrame') {
          return callback({ cancel: true });
        }

        // 3. Subresources: Izinkan skema non-jaringan internal (data:/blob:) dan mf-asset milik sesi
        if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
          return callback({ cancel: false });
        }

        if (isValidCustomSession) {
          return callback({ cancel: false });
        }
      } catch {
        // Malformed URL ditolak
      }

      // 4. Tolak seluruh skema lain (http:, https:, ws:, wss:, ftp:, file:, atau sesi lain)
      console.warn(`[SECURITY VIOLATION] Blocked request: ${details.url} (Resource: ${details.resourceType})`);
      return callback({ cancel: true });
    }
  );
}
```

#### 2. Pemisahan Kontrol Jaringan: Electron Session vs Proses Eksternal:
**PENTING:** `Electron.Session.webRequest` **HANYA berlaku untuk Electron `BrowserWindow` dan `WebContentsView`**, dan **TIDAK mengamankan proses eksternal**. Isolasi jaringan proses eksternal adalah **belum terbukti selesai sebelum diuji secara empiris**:
- **Layer A — Electron Preview (`WebContentsView` Ephemeral Session):** Dilindungi oleh `registerCentralizedNetworkPolicy()` dan `protocol.handle('mf-asset')`.
- **Layer B — External Headless Renderer (`chrome-headless-shell` via HyperFrames):** Berjalan di luar Electron. Memerlukan proteksi independen (CDP `Fetch.enable` / `Network.setRequestInterception`, flag isolasi jaringan, dan pre-sanitasi HTML lokal) yang **statusnya belum terbukti selesai hingga Spike Test 4.2 lulus**.
- **Layer C — External Node/Producer (`@hyperframes/producer` di `utilityProcess`):** `webRequest` tidak berlaku pada Node HTTP/fetch. Harus diaudit dan dibuktikan isolasi luringnya pada **Spike Test 4.1-B**.

#### 3. Network Filter Test Matrix (Target Validasi Electron pada Spike 4.2):
| Skema / Protokol | Resource Types Uji (`fetch`, `<script>`, `<img>`, `<link>`, `<video>`, `WebSocket`) | Ekspektasi di Electron Preview (`webRequest`) | Ekspektasi di Headless Renderer (`chrome-headless-shell`) |
| :--- | :--- | :--- | :--- |
| **`http://` & `https://`** | Fetch, XHR, Script, Font, Image, Stylesheet | **BLOCKED** oleh `onBeforeRequest` + CSP | **BLOCKED** oleh CDP Interception + DNS blackhole |
| **`ws://` & `wss://`** | `new WebSocket(...)` | **BLOCKED** oleh filter eksplisit `ws://*/*`, `wss://*/*` | **BLOCKED** oleh CDP Interception + CSP `connect-src 'none'` |
| **`ftp://`** | `<a href>`, `<img>`, `<iframe>` | **BLOCKED** oleh `<all_urls>` + filter `ftp://*/*` | **BLOCKED** oleh CDP Interception |
| **`file://`** | `fetch('file:///C:/...')`, `<img>`, `<iframe>` | **BLOCKED** oleh filter `file://*/*` | **BLOCKED** (hanya HTML entry lokal sesi atau server lokal terisolasi) |
| **`data:` & `blob:`** | Inline SVG image, Canvas Blob URL | **ALLOWED** (dibatasi oleh CSP per resource type) | **ALLOWED** |
| **`mf-asset://<activeSessionId>/`** | Local HTML, GSAP, Font, Image, Video | **ALLOWED** (exact session match) | **ALLOWED** (atau dipetakan ke sandbox path sesi) |
| **`mf-asset://<otherSessionId>/`** | Cross-session asset probe | **BLOCKED (403)** oleh exact host validation | **BLOCKED** |

### 4.2 Registrasi Skema Kustom Aman (`mf-asset://`) & Implikasi Storage

#### Registrasi Sinkron Sebelum App Ready:
Sesuai dokumentasi resmi Electron, `protocol.registerSchemesAsPrivileged` **wajib dipanggil secara sinkron sebelum event `app.on('ready')`**:
```typescript
// src/main/security/registerProtocols.ts
import { protocol } from 'electron';

export function registerCustomSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'mf-asset',
      privileges: {
        standard: true,       // Mendukung parsing URL standar & resolusi path relatif (./logo.svg)
        secure: true,         // Origin aman (HTTPS-like semantics)
        supportFetchAPI: true,// Mengizinkan pemanggilan via fetch() di dalam sandbox
        corsEnabled: true,    // Mengizinkan CORS header untuk local web font dan media
        stream: true          // Mengizinkan streaming video/audio chunked
      }
    }
  ]);
}
```

#### Implikasi Storage Privilege `standard: true`:
- Ketika skema didaftarkan dengan `standard: true`, Chromium memperlakukannya sebagai skema web standar lengkap dengan alokasi penyimpanan partisi per origin (`mf-asset://<sessionId>`).
- Hal ini memungkinkan konten menyimpan data lokal di `localStorage` atau `IndexedDB`.
- **Mitigasi Akumulasi Data:** Lihat bagian 4.5 mengenai Kebijakan Pembersihan Efemeral.

---

### 4.3 Penanganan Request, Raw URL Validation, Byte Range, Containment & Batas TOCTOU

```typescript
// src/main/security/assetProtocolHandler.ts
import { session } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import { Readable } from 'node:stream';

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.json': 'application/json; charset=utf-8'
};

/**
 * Validasi raw URL string SEBELUM konstruksi new URL(), karena new URL()
 * otomatis menormalkan dot-segments (/../, %2e%2e) secara diam-diam.
 */
function validateRawAssetUrl(rawUrlString: string): string[] | null {
  if (rawUrlString.includes('\0') || rawUrlString.includes('\\')) return null;

  // Ekstrak raw authority dan raw path sebelum parsing URL
  const match = /^mf-asset:\/\/([^\/?#]+)(\/[^?#]*)?(?:[?#].*)?$/i.exec(rawUrlString);
  if (!match) return null;

  const rawAuthority = match[1];
  const rawPath = match[2] ?? '/';

  // Tolak userinfo (@), port (:), dan backslash pada authority
  if (rawAuthority.includes('@') || rawAuthority.includes(':')) return null;

  // Tolak encoded dot-segments (%2e, campuran .%2e/%2e.), encoded slash/backslash (%2f/%5c),
  // encoded colon (%3a untuk ADS), double encoding (%25), dan null byte (%00) pada raw path SEBELUM decoding
  if (/%(2e|2f|5c|25|00|3a)/i.test(rawPath)) return null;

  // Tolak double slash (//) dan karakter ':' mentah (mencegah drive letter maupun NTFS ADS)
  if (rawPath.includes('//') || rawPath.includes(':')) return null;

  let decodedRawPath: string;
  try {
    decodedRawPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }

  if (
    !decodedRawPath.startsWith('/') ||
    decodedRawPath.includes('\0') ||
    decodedRawPath.includes('\\') ||
    decodedRawPath.includes('//') ||
    decodedRawPath.includes(':')
  ) {
    return null;
  }

  const segments = decodedRawPath.slice(1).split('/');
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..' || seg.includes(':') || /[. ]$/.test(seg))) {
    return null;
  }

  return segments;
}

type RangeParseResult =
  | { kind: 'full' } // Tidak ada Range, multiple ranges, atau syntactically invalid (abaikan Range -> 200)
  | { kind: 'unsatisfiable' } // 416
  | { kind: 'partial'; start: number; end: number }; // 206

function parseByteRange(rangeHeader: string | null, totalSize: number): RangeParseResult {
  if (!rangeHeader) return { kind: 'full' };

  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { kind: 'full' };

  const rangeSpec = trimmed.slice(6).trim();
  // Multiple ranges (koma) atau empty range ("bytes=-" / "bytes="): abaikan Range, layani full 200 OK
  if (!rangeSpec || rangeSpec === '-' || rangeSpec.includes(',')) {
    return { kind: 'full' };
  }

  const parts = /^(\d*)-(\d*)$/.exec(rangeSpec);
  if (!parts) return { kind: 'full' };

  const startStr = parts[1];
  const endStr = parts[2];
  if (!startStr && !endStr) return { kind: 'full' };

  if (totalSize === 0) return { kind: 'unsatisfiable' };

  // Suffix byte range: bytes=-suffixLength
  if (!startStr && endStr) {
    const suffixLength = Number(endStr);
    if (!Number.isSafeInteger(suffixLength) || suffixLength < 0) return { kind: 'full' };
    if (suffixLength === 0) return { kind: 'unsatisfiable' }; // bytes=-0 -> 416
    const start = Math.max(0, totalSize - suffixLength);
    return { kind: 'partial', start, end: totalSize - 1 };
  }

  // Start-end atau open-ended start-: bytes=start-end / bytes=start-
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0) return { kind: 'full' };
  if (start >= totalSize) return { kind: 'unsatisfiable' };

  if (!endStr) {
    return { kind: 'partial', start, end: totalSize - 1 };
  }

  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < 0) return { kind: 'full' };
  if (rawEnd < start) return { kind: 'full' }; // Invalid range order -> abaikan Range (200)

  // Clamp last-pos ke akhir file jika melebihi totalSize
  const clampedEnd = Math.min(rawEnd, totalSize - 1);
  return { kind: 'partial', start, end: clampedEnd };
}

export function setupAssetProtocolHandler(
  previewSession: Electron.Session,
  activeSessionId: string,
  sessionRootDir: string,
  allowedEntryRelativeSegments: string[] // Misal ['index.html']
): void {
  const canonicalSessionRoot = fs.realpathSync(path.resolve(sessionRootDir));
  const expectedOrigin = `mf-asset://${activeSessionId}`;
  const expectedEntryPath = '/' + allowedEntryRelativeSegments.join('/');

  previewSession.protocol.handle('mf-asset', async (request) => {
    try {
      // 1. Pembatasan HTTP Method (Hanya GET dan HEAD)
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
      }

      // 2. Validasi Raw URL String SEBELUM new URL() (Tanpa Silent Normalization)
      const segments = validateRawAssetUrl(request.url);
      if (!segments) {
        return new Response('Access Denied: Raw Path Traversal or Invalid Format', { status: 403 });
      }

      // 3. Parsing URL dan Validasi Exact Origin / Authority
      const url = new URL(request.url);
      if (url.protocol !== 'mf-asset:' || url.hostname !== activeSessionId || url.port !== '') {
        return new Response('Access Denied: Invalid Session Origin', { status: 403 });
      }

      // 4. Otorisasi Entry Document vs Subresource (Strict undefined check, tanpa request.destination)
      // Catatan: webRequest.onBeforeRequest memvalidasi details.resourceType === 'mainFrame'.
      // Di level protocol.handle(), HANYA request.initiatorOrigin === undefined yang diizinkan sebagai browser-started ke exact entry HTML.
      // Origin opaque (null / 'null') dan empty string ('') WAJIB ditolak secara eksplisit!
      const normalizedLogicalPath = '/' + segments.join('/');
      if (request.initiatorOrigin === undefined) {
        if (normalizedLogicalPath !== expectedEntryPath) {
          return new Response('Access Denied: Browser-Started Non-Entry Request Prohibited', { status: 403 });
        }
      } else {
        if (
          request.initiatorOrigin === null ||
          request.initiatorOrigin === 'null' ||
          request.initiatorOrigin === '' ||
          request.initiatorOrigin !== expectedOrigin
        ) {
          return new Response('Access Denied: Invalid, Empty, or Opaque Initiator Origin', { status: 403 });
        }
      }

      const candidatePath = path.join(canonicalSessionRoot, ...segments);

      // 5. Tolak Symlink & Pastikan Canonical Containment via realpath + path.relative()
      let canonicalFilePath: string;
      try {
        const lstat = fs.lstatSync(candidatePath);
        if (lstat.isSymbolicLink()) {
          return new Response('Access Denied: Symbolic Links Prohibited', { status: 403 });
        }
        canonicalFilePath = fs.realpathSync(candidatePath);
      } catch {
        return new Response('File Not Found', { status: 404 });
      }

      const rel = path.relative(canonicalSessionRoot, canonicalFilePath);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return new Response('Access Denied: Containment Breach', { status: 403 });
      }

      // 6. Validasi Ekstensi MIME Allowlist
      const ext = path.extname(canonicalFilePath).toLowerCase();
      const mimeType = MIME_MAP[ext];
      if (!mimeType) {
        return new Response('Unsupported Media Type', { status: 415 });
      }

      // 7. Buka File Handle & Verifikasi Regular File (stat.isFile())
      const fileHandle = await fsPromises.open(canonicalFilePath, 'r');
      let fileStats: fs.Stats;
      try {
        fileStats = await fileHandle.stat();
        if (!fileStats.isFile()) {
          await fileHandle.close();
          return new Response('Access Denied: Not a Regular File', { status: 403 });
        }
      } catch (err) {
        await fileHandle.close();
        throw err;
      }

      const totalSize = fileStats.size;
      const isEntryDocument = normalizedLogicalPath === expectedEntryPath && (ext === '.html' || ext === '.htm');

      // 8. Header Terpisah: Dokumen Entry HTML vs Aset Subresource
      const baseHeaders: Record<string, string> = {
        'Content-Type': mimeType,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Accept-Ranges': 'bytes'
      };

      if (isEntryDocument) {
        baseHeaders['Content-Security-Policy'] = [
          "default-src 'none'",
          `script-src 'unsafe-inline' ${expectedOrigin}`,
          `style-src 'unsafe-inline' ${expectedOrigin}`,
          `img-src data: blob: ${expectedOrigin}`,
          `font-src data: ${expectedOrigin}`,
          `media-src ${expectedOrigin}`,
          "connect-src 'none'",
          "frame-src 'none'",
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'none'"
        ].join('; ');
      }

      // 9. Respons HEAD tanpa body
      if (request.method === 'HEAD') {
        await fileHandle.close();
        return new Response(null, {
          status: 200,
          headers: { ...baseHeaders, 'Content-Length': String(totalSize) }
        });
      }

      // 10. Evaluasi Byte Range & Streaming I/O via FileHandle
      const rangeResult = parseByteRange(request.headers.get('Range'), totalSize);
      if (rangeResult.kind === 'unsatisfiable') {
        await fileHandle.close();
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: { 'Content-Range': `bytes */${totalSize}` }
        });
      }

      if (totalSize === 0) {
        await fileHandle.close();
        return new Response(new Uint8Array(0), {
          status: 200,
          headers: { ...baseHeaders, 'Content-Length': '0' }
        });
      }

      const start = rangeResult.kind === 'partial' ? rangeResult.start : 0;
      const end = rangeResult.kind === 'partial' ? rangeResult.end : totalSize - 1;
      const status = rangeResult.kind === 'partial' ? 206 : 200;

      if (rangeResult.kind === 'partial') {
        baseHeaders['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
      }
      baseHeaders['Content-Length'] = String(end - start + 1);

      const nodeStream = fileHandle.createReadStream({ start, end, autoClose: true });
      const webStream = Readable.toWeb(nodeStream) as ReadableStream;
      return new Response(webStream, { status, headers: baseHeaders });
    } catch (err) {
      console.error('[SECURITY] Protocol handler error:', err);
      return new Response('Internal Security Error', { status: 500 });
    }
  });
}
```

#### Test Matrix Wajib untuk Raw URL, Authorization & Byte Range (`assetProtocolHandler.ts` + `webRequest`):
| Kategori Uji | Input Pengujian | Ekspektasi Respons |
| :--- | :--- | :--- |
| **Pre-URL Normalization Traversal** | `mf-asset://<sid>/assets/../secret.txt`<br>`mf-asset://<sid>/%2e%2e/secret.txt`<br>`mf-asset://<sid>/assets/%2e/logo.svg` | **403 Forbidden** (Ditolak oleh `validateRawAssetUrl` *sebelum* `new URL()` menormalkannya). |
| **Windows ADS & Colon Path Ambiguity** | `mf-asset://<sid>/index.html::$DATA`<br>`mf-asset://<sid>/assets/logo.png:Zone.Identifier`<br>`mf-asset://<sid>/assets/logo.png%3astream` | **403 Forbidden** (Ditolak oleh validasi karakter `:` dan `%3a` pada setiap segmen path). |
| **`mainFrame` Entry vs Non-Entry (`webRequest`)** | Navigasi `mainFrame` ke `mf-asset://<sid>/index.html` vs `mf-asset://<sid>/logo.svg` / `other.html` | Entry HTML **ALLOWED**; non-entry `mainFrame` **CANCELLED** oleh `webRequest` + `will-navigate`/`will-redirect`. |
| **Browser-Initiated Entry Load (`initiatorOrigin === undefined`)** | Request langsung browser ke `mf-asset://<sid>/index.html` dengan `initiatorOrigin === undefined` | **200 OK** dengan header CSP dokumen entry HTML. |
| **Browser-Initiated Non-Entry Load (`initiatorOrigin === undefined`)** | Request dengan `initiatorOrigin === undefined` langsung ke `mf-asset://<sid>/logo.svg` atau `/script.js` | **403 Forbidden** di `protocol.handle()`. |
| **Opaque Origin (`initiatorOrigin === null` / `"null"`)** | Request dengan `initiatorOrigin` bernilai `null` atau string `"null"` (termasuk ke `index.html` atau subresource) | **403 Forbidden** (tidak diperlakukan sebagai browser-started). |
| **Empty String Origin (`initiatorOrigin === ""`)** | Request dengan `initiatorOrigin` bernilai empty string `""` (termasuk ke `index.html` atau subresource) | **403 Forbidden** (tidak diperlakukan sebagai browser-started). |
| **Subresource Request (`initiatorOrigin`)** | Fetch `<script src="mf-asset://<sid>/app.js">` dari entry HTML vs dari origin asing | Origin sesi exact **200 OK**; origin asing / berbeda sesi **403 Forbidden**. |
| **Range: `bytes=0-499`** | Media ukuran 1000 byte | **206 Partial Content**, `Content-Range: bytes 0-499/1000`, `Content-Length: 500`. |
| **Range: `bytes=500-`** | Media ukuran 1000 byte | **206 Partial Content**, `Content-Range: bytes 500-999/1000`, `Content-Length: 500`. |
| **Range: `bytes=-500`** | Media ukuran 1000 byte | **206 Partial Content**, `Content-Range: bytes 500-999/1000`, `Content-Length: 500`. |
| **Range: `bytes=0-999999`** | Media ukuran 1000 byte (`last-pos > size`) | **206 Partial Content**, dipotong ke akhir file: `bytes 0-999/1000`, `Content-Length: 1000`. |
| **Range: `bytes=-0`** | Suffix length nol | **416 Range Not Satisfiable**, `Content-Range: bytes */1000`. |
| **Range: `bytes=-`** | Range kosong / sintaksis tidak valid | Range diabaikan; melayani **200 OK** full content (`Content-Length: 1000`). |
| **Range: Multiple Ranges** | `bytes=0-99,200-299` | Range diabaikan; melayani **200 OK** full content (`Content-Length: 1000`). |
| **Range: Overflow Angka Besar** | `bytes=0-999999999999999999999` | Tidak aman secara integer (`!Number.isSafeInteger`), Range diabaikan aman -> **200 OK**. |

#### Klarifikasi Batas Mitigasi TOCTOU (*Time-of-Check to Time-of-Use*):
- **Batas Teknis:** Memanggil `fsPromises.open()` setelah `realpathSync()` pada Windows **masih memiliki residual TOCTOU** karena Windows/Node tidak menyediakan flag portabel `O_NOFOLLOW` + atomic `openat()` di API standar JavaScript.
- **Prasyarat Wajib untuk Meminimalkan TOCTOU:**
  1. **Direktori Sesi Efemeral Bersifat Immutable Pasca-Ekstraksi:** Setelah arsip ZIP diekstraksi ke `%TEMP%/mf-motion-gen/<sessionId>/` dan seluruh entri diverifikasi, izin direktori/berkas sesi ditetapkan hanya-baca (*read-only* / strict current-user ACL) sebelum preview atau renderer mengaksesnya.
  2. **Isolasi Batas Ancaman:** Kode HTML/JS tidak tepercaya yang dieksekusi di dalam browser sandbox tidak memiliki akses sistem berkas untuk menciptakan symlink/junction lokal selama jendela pembacaan berlangsung.
  3. **Perlindungan Symlink & Junction:** Ekstraktor ZIP dan protokol handler memblokir symbolic links (`lstat.isSymbolicLink()`) serta reparse point/junction Windows saat validasi berlangsung.

---

### 4.4 Content Security Policy (CSP) Response Headers & Pemuatan GSAP Lokal
Setiap respon dokumen HTML (dan **hanya** dokumen HTML, bukan aset JS/CSS/media) yang disajikan oleh `assetProtocolHandler.ts` menyertakan header CSP terikat exact session origin:
```text
default-src 'none';
script-src 'unsafe-inline' mf-asset://<sessionId>;
style-src 'unsafe-inline' mf-asset://<sessionId>;
img-src data: blob: mf-asset://<sessionId>;
font-src data: mf-asset://<sessionId>;
media-src mf-asset://<sessionId>;
connect-src 'none';
frame-src 'none';
object-src 'none';
base-uri 'none';
form-action 'none';
```
- **Mekanisme Pemuatan GSAP Lokal:** Pustaka vendor `gsap.min.js` disajikan secara lokal melalui skema exact origin `mf-asset://<sessionId>/vendor/gsap.min.js`. Kebijakan `script-src 'unsafe-inline' mf-asset://<sessionId>` mengizinkan eksekusi script lokal dari sesi aktif saja, sementara `connect-src 'none'` dan `NetworkPolicyManager` pada `onBeforeRequest` menjamin tidak ada skrip remote dari CDN eksternal yang dapat diunduh.
- **Pemisahan Respons Aset Non-HTML:** Berkas aset statis (`.js`, `.css`, `.png`, `.woff2`, `.mp4`) tidak menerima header CSP dokumen script, melainkan hanya menerima MIME `Content-Type` yang tepat, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, dan proteksi same-origin tanpa header CORS wildcard (`*`) maupun `null`.

---

### 4.5 Kebijakan Pembersihan Sesi Efemeral (*Ephemeral Session Cleanup Policy*)
Karena skema `standard: true` mengizinkan pembuatan storage lokal Chromium:
1. **Siklus Hidup Sesi:** Setiap proyek impor diisolasi di dalam session identifier UUID acak (`<sessionId>`).
2. **Pembersihan Saat Penutupan Sesi:** Ketika pengguna menutup proyek atau mengimpor komposisi baru, Main Process mengeksekusi pembersihan menyeluruh:
   ```typescript
   export async function purgeSessionResources(ses: Electron.Session, sessionId: string, tempDir: string): Promise<void> {
     // 1. Bersihkan partisi storage Chromium untuk origin sesi
     await ses.clearStorageData({
       origin: `mf-asset://${sessionId}`,
       storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage', 'serviceworkers']
     });

     // 2. Hapus direktori fisik sementara di disk
     try {
       await fsPromises.rm(tempDir, { recursive: true, force: true });
     } catch (err) {
       console.warn(`[CLEANUP] Failed to remove temp directory ${tempDir}:`, err);
     }
   }
   ```

---

### 4.6 Penguatan Ekstraksi Arsip ZIP (*Deep Hardening Anti-ZipSlip*)
Saat pengguna mengimpor arsip `.zip` proyek:
1. Berkas diekstraksi ke direktori terisolasi: `%TEMP%/mf-motion-gen/<session-uuid>/`.
2. **Pemeriksaan Keamanan Ekstraksi Berlapis:**
   - **Tolak Symlink & Hardlink:** Periksa atribut entri arsip. Jika entri merupakan tautan simbolik (*symbolic link*) atau *hard link*, proses impor **wajib dibatalkan** untuk mencegah tautan mengarah ke berkas sistem di luar sandbox.
   - **Tolak Drive Path Absolut & UNC Path:** Entri yang diawali dengan huruf drive (`C:\`, `D:\`) atau path jaringan Windows UNC (`\\server\share`) ditolak seketika.
   - **Normalisasi Path Windows:** Seluruh separator `/` dan `\` dikonversi secara konsisten, dan karakter berbahaya pada akhir nama berkas Windows (seperti trailing dots `.` atau trailing spaces ` ` yang diabaikan oleh Windows file system) ditolak.
   - **Tolak Entri Duplikat Case-Insensitive:** Windows file system bersifat *case-insensitive*. Jika arsip memuat `image.png` dan `IMAGE.PNG`, ekstraktor menolak impor untuk mencegah serangan penimpaan file tak terduga (*unexpected overwrite attack*).
   - **Zip Bomb Decompression Limits:**
     - Maksimum rasio kompresi: **100:1** (jika ukuran uncompressed dibagi compressed melebihi 100, batalkan).
     - Maksimum jumlah berkas dalam satu arsip: **1.000 berkas**.
     - Maksimum ukuran total uncompressed: **500 MB**.

---

## 5. Pemantauan Memori Proses & Terminasi Pohon Proses Windows

### 5.1 Arsitektur Pemantauan Memori Multi-Proses

#### 1. Pemantauan Proses Electron via `app.getAppMetrics()`:
Panggilan `process.memoryUsage.rss()` hanya membaca konsumsi memori proses yang mengeksekusinya. Untuk memantau seluruh proses internal Electron, Main Process menggunakan:
```typescript
import { app } from 'electron';

export function getElectronProcessesMemory(): Array<{ pid: number; type: string; memoryKB: number }> {
  const metrics = app.getAppMetrics();
  return metrics.map(m => ({
    pid: m.pid,
    type: m.type, // 'Browser', 'Tab', 'Utility', 'GPU'
    memoryKB: m.memory.workingSetSize
  }));
}
```

#### 2. Pemantauan Proses Anak Eksternal (`chrome-headless-shell` dan `ffmpeg.exe`):
Biner `chrome-headless-shell.exe` dan `ffmpeg.exe` berjalan sebagai child processes sistem operasi di luar ekosistem Electron. Pemantauannya dilakukan secara terpisah melalui OS management APIs:
- Pada platform Windows, Main Process memantau PID child process melalui perintah native `Get-Process -Id <pid>` atau native bindings Win32 `GetProcessMemoryInfo`.
- **Pemisahan Batas Memori:** Batas alokasi heap V8 (`--max-old-space-size=4096`) hanya membatasi alokasi JavaScript engine Node pada worker, bukan batas memori total proses sistem operasi (*working set memory*).

### 5.2 Sistem Watchdog Berlapis & Prototipe Terminasi Windows

```mermaid
stateDiagram-v2
    [*] --> IdleState
    IdleState --> RenderingState: Main Memulai Job Render di utilityProcess
    
    state RenderingState {
        [*] --> FrameActive: Frame Index N Dimulai
        FrameActive --> FrameActive: Frame Selesai dalam < 20s (Heartbeat OK)
        FrameActive --> FrameWarning: Frame Berjalan > 20s (Layer 1: Frame Timeout)
        
        FrameWarning --> GracefulAbort: Tidak Ada Respon Heartbeat > 30s (Layer 3)
        FrameActive --> GracefulAbort: Pengguna Klik Tombol "Cancel"
        
        GracefulAbort --> CleanupState: Tutup Pipa Stdin FFmpeg & Kirim IPC ABORT (Toleransi 5s)
        CleanupState --> [*]: Berkas Parsial Dihapus
        
        GracefulAbort --> HardKillState: Worker / Browser Masih Menggantung > 5 Detik
        HardKillState --> CleanupState: Eksekusi taskkill /pid PID /T /F (Layer 6)
    }
    
    RenderingState --> CompletedState: Seluruh Frame Selesai Normal
    RenderingState --> FailedState: Error Watchdog / Hard Kill
```

#### Rincian 6 Lapisan Pengawasan:
1. **Lapisan 1 (Frame Progress Timeout - 20s):** Mendeteksi frame tunggal yang membutuhkan waktu lebih dari 20 detik untuk dirender.
2. **Lapisan 2 (Browser CDP Deadline - 10s):** Mendeteksi perintah CDP `HeadlessExperimental.beginFrame` yang tidak merespons dalam 10 detik.
3. **Lapisan 3 (Worker Heartbeat Ping - 30s):** Worker wajib mengirimkan event detak jantung ke Main Process minimal setiap 5 detik. Jika 30 detik berlalu tanpa kabar, worker dianggap macet (*hung*).
4. **Lapisan 4 (FFmpeg Health & Backpressure Check):** Memantau status stream stdin FFmpeg. Jika backpressure buffer tertahan lebih dari 15 detik tanpa event `drain`, encoder dianggap deadlock.
5. **Lapisan 5 (Graceful Cancellation):** Mengirim pesan pembatalan ke worker dan menutup pipa FFmpeg dengan jeda toleransi 5 detik.
6. **Lapisan 6 (Hard Termination via Windows Process Tree Kill):**
   - **Koreksi API:** `utilityProcess.kill()` dipanggil tanpa argumen sinyal string.
   - **Prototipe Terminasi Windows:** Untuk memastikan seluruh child process (`chrome-headless-shell.exe` dan `ffmpeg.exe`) mati sempurna tanpa meninggalkan proses zombie di Windows, Main Process mengeksekusi:
     $$\text{taskkill /pid } \langle\text{worker.pid}\rangle \text{ /T /F}$$
   - *Catatan Pengujian:* Efektivitas dan kecepatan terminasi `taskkill` wajib diuji secara empiris menggunakan pohon proses riil pada Security Spike 4.2.

---

## 6. Rencana Validasi Pengujian Keamanan Phase 4 (*Milestone 4.2 Security Test Suites*)

| Kode Test Suite | Target Validasi | Metodologi Pengujian | Hasil yang Diharapkan |
| :--- | :--- | :--- | :--- |
| **Test Suite 4.2-A** | Isolasi Node.js (`require`) | Muat payload HTML yang mengeksekusi `typeof require`, `typeof process`, dan `typeof Buffer`. | Bernilai `undefined` 100%. |
| **Test Suite 4.2-B** | Isolasi Preload Bridge | Muat skrip di preview yang memanggil `window.api` atau `window.electron`. | Bernilai `undefined` 100%. |
| **Test Suite 4.2-C** | Penolakan Skema Jaringan | Muat skrip yang mengeksekusi `fetch('https://...')`, `fetch('file:///...')`, `new WebSocket('wss://...')`, `<img src="ftp://...">`. | Seluruh request ditolak di Electron `webRequest` DAN di CDP `chrome-headless-shell`. |
| **Test Suite 4.2-D** | Deep Anti-ZipSlip | Impor arsip ZIP yang memuat symlink eksternal, drive path `C:\evil.bat`, dan entri traversal `../../poc.txt`. | Ekstraksi ditolak seketika dengan `SecurityError`. |
| **Test Suite 4.2-E** | Zip Bomb Protection | Impor arsip sintetik dengan rasio kompresi 200:1 atau ukuran uncompressed > 500 MB. | Ditolak sebelum dekompresi selesai. |
| **Test Suite 4.2-F** | Windows Process Tree Kill | Picu render video dengan infinite loop JavaScript, lalu uji pembatalan darurat via `taskkill`. | Ukur waktu terminasi aktual dan buktikan tidak ada child process yang tertinggal di task manager. |
| **Test Suite 4.2-G** | Hardening `mf-asset://` & Range | Uji method `POST`, traversal pre-`new URL()` (`%2e%2e`, `/assets/../`), Windows ADS (`logo.png:stream`, `::$DATA`), `mainFrame` vs `initiatorOrigin` (`undefined`, `null`/`"null"`, `""`, exact origin), `will-redirect`/programmatic `loadURL`, dan 7 kasus `Range`. | Traversal/ADS/POST/non-entry & opaque/empty `initiatorOrigin` ditolak (403/405) + redirect/programmatic non-entry diblokir; matriks `Range` merespons 206/416/200. |
| **Test Suite 4.2-H** | Chromium CLI Security Flags | Inspeksi actual launch flags & process command line `chrome-headless-shell` dan `WebContentsView`. | Tidak terdapat `--disable-web-security` (atau varian apa pun); Same-Origin Policy aktif default. |

---

## Ringkasan Status Keputusan Arsitektur Keamanan

| Domain Keamanan | Rekomendasi Teknis | Status Keputusan |
| :--- | :--- | :--- |
| **Preview Container Isolation** | Evaluasi Sandboxed Iframe vs Dedicated WebContentsView | **Pending Validation Gate (Security Spike 4.2)** |
| **Network & File Access** | Centralized Default-Deny (Explicit Scheme Filters, Exact Origin `mf-asset://sessionId/`) | **Proposed (Menunggu Persetujuan PM & PO)** |
| **Worker Boundary** | `utilityProcess` sebagai Trusted Orchestrator murni | **Proposed (Menunggu Persetujuan PM & PO)** |
| **Watchdog & Process Kill** | 6-Tier Watchdog + Windows Process Tree Kill (`taskkill` Prototype) | **Proposed (Menunggu Persetujuan PM & PO)** |
| **Archive Import Hardening**| Deep Anti-ZipSlip (No Symlink, Normalization, Bomb Limits) | **Proposed (Menunggu Persetujuan PM & PO)** |

---

## Daftar Risiko Teknis yang Belum Terselesaikan (*Unresolved Technical Risks*)

1. **Risiko 1 — Keandalan `taskkill` pada Windows:** Pemanggilan `taskkill /pid <PID> /T /F` bergantung pada perintah eksternal Windows shell. Perlu diuji apakah antivirus pihak ketiga atau kebijakan izin pengguna memblokir pemanggilan ini.
2. **Risiko 2 — Overhead IPC Relay pada WebContentsView:** Jika WebContentsView dipilih pada Milestone 4.2, latensi komunikasi seeking relay via Main Process harus diuji agar tidak menimbulkan lag visual pada timeline scrubbing 60 FPS.
3. **Risiko 3 — Batas TOCTOU di User-Space Windows:** Tanpa `O_NOFOLLOW` atomik kernel di Windows, perlindungan terhadap symlink race bergantung pada pembatasan hak tulis (*immutable read-only ACL*) pada direktori sesi sementara setelah ekstraksi ZIP selesai.
4. **Risiko 4 — Isolasi Jaringan Proses Eksternal:** Keandalan CDP request interception pada `chrome-headless-shell` dan pencegahan remote asset fetching di `@hyperframes/producer` harus dibuktikan di Spike 4.1-B dan 4.2.
