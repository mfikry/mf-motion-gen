# LAPORAN AKHIR VALIDASI SPIKE 4.1-A
# HYPERFRAMES / RENDERER COMPATIBILITY — MF MOTION GEN 2.0

- **Tanggal Eksekusi:** 25 November 2026
- **Workspace Terisolasi:** `spikes/spike-4.1a-renderer/` (dengan `poc/hyperframes-spike/` dijaga **strictly read-only**)
- **Host Environment Terverifikasi:**
  - OS: `Microsoft Windows NT 10.0.26300.0` (Windows x64)
  - Node.js Host Spike: `v22.23.5` (`poc/hyperframes-spike/tools/node22/node.exe`)
  - FFmpeg / FFprobe: `ffmpeg version 7.0.2-essentials_build-www.gyan.dev`
  - Electron Target (Locked per ADR-001): **`45.4.1`** (Chromium **`156.0.8078.100`**, Node.js internal **`v24.22.3`**, V8 **`15.6.75.57-electron.c2a1644ee688c616`**)
  - Phase 3 Baseline Browser (`C0`): `chrome-headless-shell` **`win64-158.0.8127.36`**
  - Near-Version Control Browser (`C1`): `chrome-headless-shell` **`win64-156.0.8078.80`** *(dipilih karena `156.0.8078.100` tidak tersedia di Chrome for Testing; perbandingan `C1` vs Electron wajib dilabeli **Near-Version Comparison**)*
  - Engine & Producer Versions (Pinned + Lockfiles): **`0.9.84`** vs **`0.9.93`** (`@hyperframes/engine`, `@hyperframes/core`, `@hyperframes/producer`, `hyperframes`)

---

## 1. Pemisahan Tegas: Fakta Empiris vs Klaim Dokumentasi Upstream

| Aspek | Klaim Dokumentasi / Teori Upstream | Bukti Empiris Aktual pada Spike 4.1-A |
|---|---|---|
| **CDP `Target.createTarget({ enableBeginFrameControl: true })`** | Dokumentasi CDP menyebut `enableBeginFrameControl` hanya didukung pada **headless shell** (`chrome-headless-shell`). | **TERBUKTI:** Sukses pada `C0` (`158.0.8127.36`) dan `C1` (`156.0.8078.80`). **GAGAL** pada Electron `45.4.1` baik `E1` (`--headless=new`) maupun `E2` (`show: false`) dengan error **`-32000: Not supported`**. |
| **Domain CDP `HeadlessExperimental.beginFrame`** | Digunakan untuk stepping compositor deterministik di Linux headless-shell; `HeadlessExperimental.enable` berstatus *deprecated*. | **TERBUKTI:** Pada `C0` dan `C1`, `HeadlessExperimental.beginFrame` berhasil mengembalikan frame PNG (`hasDamage: true`). Pada Electron `45.4.1` (`E1` & `E2`), domain `HeadlessExperimental` **tidak ada**: baik `.enable` maupun `.beginFrame` mengembalikan **`-32601: 'HeadlessExperimental.beginFrame' wasn't found`**. |
| **Efek `--headless=new` pada Electron `45.4.1`** | Tidak dapat diasumsikan otomatis mengaktifkan kapabilitas headless CDP. | **TERBUKTI (`E1`):** Flag `--headless=new` diteruskan ke `gpu-process` child, tetapi **tidak** menghadirkan `Target.createTarget` maupun domain `HeadlessExperimental`. Selain itu, penambahan `--enable-begin-frame-control` tanpa dukungan `beginFrame` membuat compositor Electron membeku dan menyebabkan `Page.captureScreenshot` timeout (`15000ms`) di `E1` dan `E2`. |
| **Renderer `TimeTicks` (`virtualTimeTicksBase`)** | Kandidat `baseTicks` dari `Emulation.setVirtualTimePolicy` berada pada domain monotonic `base::TimeTicks` (ms). | **TERBUKTI pada `C0` & `C1`:** Pada `C0`, `virtualTimeTicksBase = 81674567.634` ms selaras dengan `--launch-time-ticks` renderer; `HeadlessExperimental.beginFrame` menerimanya tanpa error dan menghasilkan frame penuh. |
| **`@hyperframes/engine` Capture Mode di Windows** | `browserManager.js` mengaktifkan `"beginframe"` hanya jika `headlessShell && process.platform === "linux"`. | **TERBUKTI pada `0.9.84` & `0.9.93`:** Di Windows (`win32`), `@hyperframes/engine` **selalu** memilih `captureMode: "screenshot"` pada `C0` dan `C1` — baik untuk Round 1 maupun Round 2. |
| **Pixel Format MOV ProRes 4444 (`@hyperframes/producer`)** | Docstring `renderOrchestrator.d.ts:44` pada `0.9.93` menyebut MOV menggunakan `yuva444p10le`. | **TERBUKTI via `ffprobe`:** Di Windows pada kedua versi (`0.9.84` dan `0.9.93`) untuk Round 1 & Round 2, MOV ProRes 4444 aktual yang dihasilkan FFmpeg ber-pixel-format **`yuva444p12le`** (`profile: 4444`), bukan `10le`. |
| **`window.__hf` pada Raw HTML vs Runtime Injection** | Raw HTML komposisi AI tidak otomatis membawa `window.__hf`. | **TERBUKTI:** `breaking_news_localized.html` dan `ai_studio_lifetime_fixed.html` hanya mendaftarkan `window.__timelines["main"]` (`hasWindowHf: false` di `T1`, `T2`, `T3`). `window.__hf` baru tersedia sesudah injeksi runtime/bridge. |
| **Default `suppressEvents` pada `captureFrameToBuffer`** | Ekspektasi awal PRD/Blueprint menargetkan seek deterministik menekan callback (`suppressEvents: true`). | **TERBUKTI (`T6`):** Ketika memanggil `window.__hf.seek(t, { suppressEvents: true })`, `0` callback terpanggil. Namun pada `captureFrameToBuffer()` bawaan `@hyperframes/engine` (`0.9.84` & `0.9.93`), `frameCapture.js` memanggil `hf.seek(tt, { suppressEvents: false })` sehingga `.call()`, `onUpdate`, dan `onComplete` **tetap terpanggil** (`6` callback tercatat) dan mengubah DOM! |

---

## 2. Ringkasan Hasil Uji Track T1 – T6

### T1 — Raw CDP Positive Control (`C0`: `chrome-headless-shell` `158.0.8127.36`)
- **Evidence:** `spikes/spike-4.1a-renderer/artifacts/t1/t1_report.json`
- **Klasifikasi Status Eksplisit (Dipisah):**
  - **`CDP_CONTROL_PASS`:** OS loopback binding (`127.0.0.1`), seluruh deterministic launch flags, `Target.createTarget({ enableBeginFrameControl: true })`, child `sessionId`, `HeadlessExperimental.beginFrame`, `virtualTimeTicksBase`, Base64->PNG->RGBA decode, dan teardown `ECONNREFUSED` seluruhnya berhasil.
  - **`STRICT_REPEATABILITY_FAIL / PARTIAL`:** `report.passed` pada `t1_report.json` bernilai **`false`** (`allDeterminismBitExact: false`) karena meskipun `F0` dan `F30` 100% bit-exact (`PSNR Inf`), `F150` (`99.9049%`, `72.3553 dB`) dan `F270` (`99.8538%`, `71.5176 dB`) tidak mencapai bit-exact.
  - **Procedural Deviation:** Track `T2–T6` tetap dieksekusi meskipun gerbang ketat `report.passed` di `T1` bernilai `false`, karena sub-komponen CDP `BeginFrameControl` (`CDP_CONTROL_PASS`) telah terbukti beroperasi dan micro-deviation sub-pixel `F150`/`F270` sesuai dengan temuan baseline Round 2.
- **OS & Security Binding Check:**
  - TCP bind terverifikasi strictly loopback: `LocalAddress = 127.0.0.1` (`strictlyLoopback: true`), 0 listener `0.0.0.0` / `::`.
  - Command line aktual memuat seluruh flag deterministik (`--remote-debugging-address=127.0.0.1`, `--deterministic-mode`, `--enable-begin-frame-control`, `--run-all-compositor-stages-before-draw`, dst.).
  - Setelah teardown, endpoint menghasilkan `ECONNREFUSED`.
- **CDP & Raw HTML Timeline Check:**
  - `Target.createTarget({ enableBeginFrameControl: true })`: **PASS**
  - `Target.attachToTarget({ flatten: true })`: **PASS** (child `sessionId` aktif)
  - Raw HTML Preflight (`window.__timelines.main.seek`): **PASS** (`duration = 10`, `hasWindowHf = false`)
  - `virtualTimeTicksBase`: `81674567.634` ms — diterima valid oleh `HeadlessExperimental.beginFrame`.
- **Canonical RGBA Determinism (Base64 -> PNG -> RGBA `1920×1080`):**
  - `F0` (`fwd` vs `bwd`): **100.0000% byte-exact**, `SHA-256` identik, `PSNR: Inf`.
  - `F30` (`fwd` vs `bwd`): **100.0000% byte-exact**, `SHA-256` identik, `PSNR: Inf`.
  - `F150` (`fwd` vs `repeat`): **99.9049%** exact, `PSNR: 72.3553 dB` (micro-deviation sub-pixel pada news ticker).
  - `F270` (`fwd` vs `rand`): **99.8538%** exact, `PSNR: 71.5176 dB` (micro-deviation sub-pixel pada news ticker).

### T2 — Raw CDP Near-Version Control (`C1`: `156.0.8078.80`) & Electron `45.4.1` (`E1`, `E2`)
- **Evidence:** `spikes/spike-4.1a-renderer/artifacts/t2/t2_summary.json` & masing-masing `report.json`.
- **Control `C1` (`chrome-headless-shell` `156.0.8078.80`):**
  - Strictly loopback (`127.0.0.1`), `Target.createTarget` (`enableBeginFrameControl: true`) **PASS**, `HeadlessExperimental.beginFrame` **PASS**, `virtualTimeTicksBase = 81843200.375` ms **PASS**, `ECONNREFUSED` pasca teardown.
  - **Paritas `C1` (`156.0.8078.80`) vs `C0` (`158.0.8127.36`) pada semua 9 sampel Round 2:** **`SSIM = 1.0`, `PSNR = Inf` (100% Bit-Exact Identik!)**.
- **Electron `45.4.1` `E1` (`--headless=new`) & `E2` (`show: false`):**
  - Strictly loopback (`127.0.0.1`), OS `Win32_Process.CommandLine` terverifikasi menerima flags.
  - Catatan keamanan OS inspection: Renderer child process Electron memiliki argumen bawaan `--enable-sandbox` tetapi juga `--allow-file-access-from-files` karena `BrowserWindow` diload dalam konteks app path lokal default pada harness CDP minimal.
  - **`Target.createTarget({ enableBeginFrameControl: true })`:** **GAGAL** (`-32000: Not supported`) pada `E1` dan `E2`.
  - **`HeadlessExperimental.enable` & `.beginFrame`:** **GAGAL** (`-32601: wasn't found`) pada `E1` dan `E2`.
  - **`Page.captureScreenshot` saat `--enable-begin-frame-control` terpasang:** **TIMEOUT (`15000ms`)** pada `E1` dan `E2` karena compositor membeku menunggu `BeginFrame` yang tidak bisa dikirim lewat CDP Electron.

### T3 — Electron `45.4.1` Offscreen Rendering (`T3-A` `paint`+`invalidate` vs `T3-B` `capturePage`)
- **Evidence:** `spikes/spike-4.1a-renderer/artifacts/t3/t3_summary.json`
- **Temuan Kritis Layout Window OSR di Windows:** Tanpa `frame: false, resizable: false, enableLargerThanScreen: true`, Windows desktop work-area memangkas tinggi OSR offscreen dari `1080` ke `1032` (`1,981,440` px). Setelah opsi tersebut ditambahkan + `setContentSize(1920, 1080)`, seluruh render OSR berjalan pada **`1920×1080` (`2,073,600` px)**.
- **Round 2 Breaking News (`1920×1080`, 9 steps, pembanding referensi `C1`):**
  - **`T3-A` (`paint` + `webContents.invalidate()`, strict serial lock):**
    - `frameDropCount = 0`, `duplicateAcrossDistinctTimestampCount = 0`, `matchedExpectedCount = 9 / 9`, `unmatchedOrphanCount = 0`.
    - **Anomali asinkroni OSR yang terdeteksi:** **`staleOrMultiPaintInWindowCount = 8`** (terdapat 2+ event `paint` dalam satu jendela seek) dan **`orphanPaintEventsOutsideWindowCount = 18`** (event `paint` susulan masuk sesudah jendela seek ditutup). Tanpa state-machine korelasi + *inter-seek barrier*, event tersebut rentan salah dikaitkan ke seek lain.
    - Determinisme OSR `T3-A`: `F0` **100% byte-exact (`Inf`)**, `F30` `99.9998%` (`PSNR 110.05 dB`), `F150` `99.7165%` (`66.09 dB`), `F270` `99.5805%` (`64.00 dB`).
  - **`T3-B` (`webContents.capturePage()`):**
    - Determinisme: `F0` **100% byte-exact**, `F30` `99.9998%` (`110.05 dB`), `F150` `99.7156%` (`66.09 dB`), `F270` `99.5804%` (`64.00 dB`).
    - Paritas vs `C1` (`156.0.8078.80`): **SSIM `0.9869 – 0.9889`**, **PSNR `39.03 – 45.83 dB`**.
- **Round 1 NEXUS (`1920×1080`, 6 steps):**
  - `T3-A`: `frameDropCount = 0`, `duplicateAcrossDistinctTimestampCount = 0`, `staleOrMultiPaintInWindowCount = 5`, `orphanPaintEventsOutsideWindowCount = 12`.
  - Determinisme `T3-A` & `T3-B` (`F0`, `F120` forward vs backward): **100.0000% byte-exact (`2,073,600 / 2,073,600`, SHA-256 identik, `PSNR: Inf`)**.
  - *(Catatan historis uji coba awal 1032p)*: Sebelum barrier & dimensi dikunci penuh, `T3-A` sempat menangkap **1 duplicate frame (`F30` mengembalikan bitmap `F0`)** sedangkan `T3-B` `capturePage()` akurat — membuktikan risiko stale buffer pada OSR `paint` dibanding `capturePage()` / `chrome-headless-shell`.

### T4 — Perbandingan `@hyperframes/engine` (`0.9.84` vs `0.9.93`) & Browser (`C0` vs `C1`)
- **Evidence:** `spikes/spike-4.1a-renderer/artifacts/t4/t4_summary.json`

#### Axis A — Engine-Version Comparison (`0.9.84` vs `0.9.93` pada Browser Tetap `C0` `158.0.8127.36`)
| Metrik / Benchmark | `0.9.84` (`C0`) | `0.9.93` (`C0`) | Perbedaan Cross-Engine |
|---|---|---|---|
| **Round 1 NEXUS — Isolated (7 sampel)** | `screenshot` mode, `init 481 ms`, `cap 6.61 s`, `RSS 206.4 MB`, bwd `3/3` bit-exact | `screenshot` mode, `init 326 ms`, `cap 5.75 s`, `RSS 206.0 MB`, bwd `3/3` bit-exact | **100% Bit-Exact Identik** (`minSsim: 1`, `avgSsim: 1`) |
| **Round 1 NEXUS — Full-Stack MP4** | `22.68 s`, `5,068,494 B`, `h264 High yuv420p`, `240` fr | `19.66 s`, `5,068,494 B`, `h264 High yuv420p`, `240` fr | Ukuran & stream identik |
| **Round 1 NEXUS — Full-Stack MOV ProRes 4444** | `60.17 s`, `419,397,389 B`, `prores 4444`, **`yuva444p12le`** | `68.21 s`, `419,397,389 B`, `prores 4444`, **`yuva444p12le`** | **Metrik paritas & stream sebanding** (`Renderer-vs-MOV 0.9973 / 40.15 dB`, `MOV-vs-MP4 0.9393`, `Iso-vs-MP4 0.9377`). **Belum diuji frame-to-frame bit-exact antar-versi video** |
| **Round 2 Breaking News — Isolated (9 sampel)** | `screenshot` mode, `init 330 ms`, `cap 8.97 s`, `RSS 224.5 MB`, bwd `F0/F299` bit-exact, `F150` `0.999716` (`45.56 dB`) | `screenshot` mode, `init 289 ms`, `cap 8.48 s`, `RSS 224.6 MB`, bwd `F0/F299` bit-exact, `F150` `0.999716` (`45.56 dB`) | **100% Bit-Exact Identik** (`minSsim: 1`, `avgSsim: 1`) |
| **Round 2 Breaking News — Full-Stack MP4** | `31.22 s`, `6,802,027 B`, `h264 High yuv420p`, `300` fr | `32.72 s`, `6,801,614 B`, `h264 High yuv420p`, `300` fr | **Metrik paritas & stream sebanding** (`Renderer-vs-MOV 0.9670`, `MOV-vs-MP4 0.9766`, `Iso-vs-MP4 0.9456`, `vsRef576p 0.5203 / 13.05 dB`). **Belum diuji bit-exact antar-versi MP4** |
| **Round 2 Breaking News — Full-Stack MOV ProRes 4444** | `94.96 s`, `553,142,532 B`, `prores 4444`, **`yuva444p12le`** | `97.28 s`, `553,142,543 B`, `prores 4444`, **`yuva444p12le`** | **Metrik paritas & stream sebanding**; selisih ukuran kontainer 11 bytes (`553,142,532` vs `553,142,543`). **Belum membuktikan output video bit-exact antar-versi** |

*Klarifikasi Lingkup Klaim T4:*
- **Isolated frame capture (`captureFrameToBuffer` PNG):** **100% bit-exact** antara `0.9.84` dan `0.9.93` pada seluruh sampel teruji (7 sampel Round 1 dan 9 sampel Round 2).
- **Full-stack (`MP4` H.264 & `MOV` ProRes 4444):** Metrik paritas terhadap frame isolated dan karakteristik stream `ffprobe` **sebanding** antara `0.9.84` dan `0.9.93`, namun skrip belum melakukan perbandingan piksel langsung antar-frame video `0.9.84` vs frame video `0.9.93` sehingga **tidak diklaim bit-exact pada level full-stack video**.

#### Axis B — Browser-Version Comparison (`C0` `158.0.8127.36` vs `C1` `156.0.8078.80` Near-Version pada Engine Tetap)
- **Round 1 NEXUS:**
  - Fixed `0.9.84`: `C0` vs `C1` -> **100% bit-exact (`7/7`, `SSIM 1.0`)**.
  - Fixed `0.9.93`: `C0` vs `C1` -> **100% bit-exact (`7/7`, `SSIM 1.0`)**.
- **Round 2 Breaking News:**
  - Fixed `0.9.93`: `C0` vs `C1` -> **100% bit-exact (`9/9`, `SSIM 1.0`)**.
  - Fixed `0.9.84`: `C0` vs `C1` -> `8/9` bit-exact, `F240` `99.9954%` exact pixels (`PSNR 94.34 dB`, `SSIM 1.0`).

### T5 — Kontrak Prototype Adapter Bridge (Case A–F di Electron `45.4.1`)
- **Evidence:** `spikes/spike-4.1a-renderer/artifacts/t5/t5_report.json`
- **Case A (`window.__timelines = { main: tl }`):** **PASS** — `window.__hf.duration = 4`, `seek(2.0) -> 2`, CSS `matrix(1, 0, 0, 1, 300, 0)`.
- **Case B (`window.__timelines = {}; window.__timelines["main"] = tl`):** **PASS** — `duration = 6`, `seek(3.0) -> 3`, CSS `matrix(1, 0, 0, 1, 225, 0)`.
- **Case C (Post-registration mutation):** **PASS** — `beforeMut = 2`, sesudah tambah tween `duration = 7`, `seek(5.5) -> 5.5`, CSS `matrix(1, 0, 0, 1, 200, 136.5)`.
- **Case D (Late registration after `load` untuk `__timelines` & `window.timeline`):** **`PARTIAL PASS — KNOWN ISSUE PROTOTYPE`** — Proxy & setter menangkap registrasi asinkron pasca-`load` (`__timelines` `dur=5`, `seek(2.5)->2.5`; `window.timeline` standalone `dur=7`, `seek(3.5)->3.5`), namun pemeriksaan sinkron saat `window.onload` sempat memancarkan warning prematur sebelum callback asinkron mendaftar.
- **Case E (Registrasi ambigu tanpa `"main"`):** **PASS (Rejection/Warning Sesuai Kontrak)** — `duration = 0`, `seek(1.0)` menolak dengan `NO_ACTIVE_SEEKABLE_TIMELINE`, warning eksplisit `[WARNING: UNSUPPORTED / AMBIGUOUS TIMELINE / CALLBACK DEPENDENCY] keys=intro without 'main'`.
- **Case F1 (Cached reference ke objek asli `window.__timelines` pre-Proxy, lalu mutasi via old reference):** **TERBUKTI BATAS `Proxy` TRAP** — mutasi melalui `window.__cachedOriginalTimelinesRef["main"] = tl` **tidak memicu `Proxy.set` trap (`proxySetTrapFired: false`, `trapEvents: []`, `hasInterceptedSetEvent: false`)**. Intersepsi event registrasi terlewati seluruhnya. *(Karena `Proxy` membungkus objek backing yang sama, bacaan langsung `proxiedTimelines.main` di waktu `seek()`/`duration()` masih membaca properti pada objek backing (`backingReadDuration: 4`, `backingReadSeekRes: 2`), sedangkan mekanisme apa pun yang bergantung pada event `set`-trap atau jika objek `window.__timelines` sudah diganti tidak akan menangkap mutasi tersebut.)*
- **Case F2 (True hidden IIFE closure tanpa paparan ke global):** **TERBUKTI TIDAK TERTANGKAP** — timeline privat di dalam `(function() { const privateTl = ... })()` tidak pernah terekspos; `dur = 0`, `seekErr = NO_ACTIVE_SEEKABLE_TIMELINE`, `hasActiveTimeline = false`, dan bridge memancarkan warning unsupported saat `load`.
- **Case F3 (`window.timeline` `configurable: false`):** **TERBUKTI ISOLASI AMAN** — descriptor preflight mendeteksi `configurable: false`, mencatat `[WARNING: UNSUPPORTED / NON-CONFIGURABLE TIMELINE PROPERTY]` tanpa crash, dan registrasi melalui `window.__timelines["main"]` tetap berjalan normal (`durAfterValidMain = 3`, `seekAfterValidMain = 1.5`, `trapEvents = [{ via: "proxy_set", prop: "main" }]`).

### T6 — Lifecycle `.clip` (5 Titik Batas) & Matriks `suppressEvents` (`0.9.84` vs `0.9.93`)
- **Evidence:** `spikes/spike-4.1a-renderer/artifacts/t6/t6_report.json`
- **5 Titik Batas `.clip` (`data-start="1" data-duration="2"`, identik di `0.9.84` & `0.9.93`):**
  - `0.9667s` (sebelum start): `isConnected: true`, `visibility: hidden !important`, piksel `[16, 24, 40]` (bg)
  - `1.0000s` (tepat start): `isConnected: true`, `visibility: visible`, piksel `[0, 229, 255]` (tampil)
  - `2.0000s` (di dalam jendela): `isConnected: true`, `visibility: visible`, piksel `[0, 229, 255]` (tampil)
  - `3.0000s` (tepat di batas akhir): `isConnected: true`, `visibility: hidden !important`, piksel `[16, 24, 40]` (tersembunyi — jendela aktif adalah interval half-open **`[start, start + duration)`**)
  - `3.0333s` (setelah berakhir): `isConnected: true`, `visibility: hidden !important`, piksel `[16, 24, 40]` (tersembunyi)
- **Matriks `suppressEvents` (`.call()`, `onUpdate`, `onComplete` pada `forward`, `backward`, `random`, identik di `0.9.84` & `0.9.93`):**
  - `suppressEvents: true`: **`onUpdate = 0`, `call_mid = 0`, `onComplete = 0`** pada seluruh pola (`forward`, `backward`, `random`); DOM tetap bersih (`RESET`, `data-called = null`).
  - `suppressEvents: false`: Seluruh callback aktif (`forward`: 4 `onUpdate`, 1 `call_mid`, 1 `onComplete`, DOM=`COMPLETED`; `backward`: 3 `onUpdate`, 1 `call_mid`, 0 `onComplete`; `random`: 5 `onUpdate`, 4 `call_mid`, 1 `onComplete`).
  - **Temuan Kritis Default Engine `captureFrameToBuffer()`:** Engine secara default memanggil `hf.seek(tt, { suppressEvents: false })` — pada urutan `1.5s -> 4.0s -> 0.5s`, tercatat **6 callback tereksekusi** (`call_mid` 2x, `onUpdate` 3x, `onComplete` 1x) dan DOM tertinggal pada state `COMPLETED` & `data-called="mid"` meski timeline terakhir disetel ke `0.5s`!

---

## 3. Keterbatasan Teknis & Rekomendasi Keputusan ADR

1. **Keputusan Arsitektur Render Process (ADR-006 / Hybrid vs Single Electron):**
   - **TIDAK LAYAK** mengandalkan Electron `45.4.1` main/browser renderer sebagai pengganti langsung `chrome-headless-shell` untuk CDP `HeadlessExperimental.beginFrame`, karena Electron `45.4.1` tidak menyediakan `Target.createTarget` maupun domain `HeadlessExperimental`.
   - **Mode OSR Electron (`T3`)** mampu mencapai SSIM `0.9869–0.9889` (`T3-B` `capturePage()`), namun jalur event `paint` (`T3-A`) rentan memancarkan multi-paint dan orphan paint sehingga membutuhkan sinkronisasi ketat atau fallback ke `capturePage()`, serta memerlukan `frame: false, resizable: false, enableLargerThanScreen: true` agar tidak dipotong work-area Windows (`1032px`).
   - **Rekomendasi ADR-006:** Pertahankan **Opsi A (Hybrid: Electron `45.4.1` untuk UI & Preview Studio terisolasi + pinned `chrome-headless-shell` terbundel di balik `@hyperframes/engine` untuk Render Export)** atau evaluasi `capturePage()` OSR hanya sebagai opsi preview/snapshot — bukan mengklaim CDP `beginFrame` di dalam Electron binary. Selain itu, verifikasi kembali flag renderer Electron saat implementasi produksi agar `--allow-file-access-from-files` tidak aktif pada webview/BrowserWindow untrusted (gunakan custom `mf-asset://` protocol handler terisolasi sesuai ADR Keamanan).
2. **Keputusan Versi HyperFrames (`0.9.84` vs `0.9.93`):**
   - Antara `0.9.84` dan `0.9.93`, output **Isolated frame capture (`captureFrameToBuffer` PNG)** pada Round 1 dan Round 2 **100% bit-exact identik** pada browser yang sama (`C0`), metrik full-stack & karakteristik stream sebanding (belum diuji perbandingan piksel langsung antar-output video), perilaku `.clip` dan `suppressEvents` identik, serta `0.9.93` menunjukkan inisialisasi sesi sedikit lebih cepat (`326ms` vs `481ms` di R1; `289ms` vs `330ms` di R2).
   - **Rekomendasi:** Upgrade target kandidat ke **`0.9.93`** di balik internal adapter `MfMotionRenderer` layak diteruskan ke **Spike 4.1-B** sebelum production pin dikunci, dengan tetap memakai lockfile exact serta mencatat bahwa pada Windows keduanya menggunakan `captureMode: "screenshot"` dan menghasilkan ProRes 4444 `yuva444p12le`.
3. **Kontrak Adapter & Callback Authoring:**
   - Karena `@hyperframes/engine` `captureFrameToBuffer()` memakai `suppressEvents: false` secara default, aturan authoring wajib melarang mutasi DOM non-idempoten via `.call()`, `onUpdate`, atau `onComplete` pada komposisi seekable, sementara Static Analyzer harus menandai pola callback + Case E/F (IIFE/non-configurable) sebagai unsupported/no-auto-fix.
   - Pada Case D (registrasi asinkron setelah `load`), disarankan memisahkan fase readiness check dengan grace window atau event handshake agar warning prematur pada sinkron `load` tidak memicu false-positive warning ketika komposisi mendaftarkan timeline tepat setelah `load`.

---

## 4. Bukti Paket & Kompatibilitas Upgrade ADR-004 (`@hyperframes/engine@0.9.84` vs `0.9.93`)

*(Catatan Status: Berdasarkan keputusan PM, `@hyperframes/engine@0.9.93` diterima sebagai kandidat upgrade; production pin **belum disetujui** sampai bukti berikut beserta audit lanjutan Spike 4.1-B ditinjau.)*

### 4.1 Registry Metadata (`npm view --json`)
- **`@hyperframes/engine@0.9.93`:**
  - `version`: `"0.9.93"`
  - `dist.tarball`: `https://registry.npmjs.org/@hyperframes/engine/-/engine-0.9.93.tgz`
  - `dist.integrity`: `sha512-40nC34juARO5hoGmlltPiS6blpRUfSsYOaLpwN5Yr3VYkzOLtQrNobZgGOIMJKa7BHgmF7LIBrEfxm2s9ByZSg==`
- **`@hyperframes/producer@0.9.93`:**
  - `version`: `"0.9.93"`
  - `dist.tarball`: `https://registry.npmjs.org/@hyperframes/producer/-/producer-0.9.93.tgz`
  - `dist.integrity`: `sha512-QXsd23NEE2+mNAtOAnqmqg7bcfqh5f85mB872oIbi1Ondtkf/pnAl1vib32anLhwTvvaGVnKbZHbu8NUO9Fm3A==`

### 4.2 Exact Dependency Versions & Integrity dari Lockfiles
1. **`spikes/spike-4.1a-renderer/package-lock.json`:**
   - `electron`: **`45.4.1`** (`sha512-DjsJ/eQhovkjf1vYFFyh5GB8NMx+L5bdYaonvGOlWselg3DQ0fwIF0N/+2hrPsoS4whmmNswh21ym/8dgt1y5Q==`)
   - `pngjs`: **`7.0.0`** (`sha512-LKWqWJRhstyYo9pGvgor/ivk2w94eSjE3RGVuzLGlr3NmD8bf7RcYGze1mNdEHRP6TRP6rMuDHk5t44hnTRyow==`)
2. **`spikes/spike-4.1a-renderer/engines/v0.9.84/package-lock.json`:**
   - `@hyperframes/core`: `0.9.84` (`sha512-jkV3ulIJh7d+yJ66Eswbh3QLUAm3/i31kkxPv3oMUYAuCa3moexmcaZ8AALSVQ3ti9Wl+/vAeW+MdGGgLXL1/A==`)
   - `@hyperframes/engine`: `0.9.84` (`sha512-Gjpox2lp2l46NST5+PfE3EL6qA+rUGhJP3AY50T64dgOHr7fHrJ/h/wECtp9Cn+T8spC1fxn0EalGLcj5zJ5lg==`)
   - `@hyperframes/lint`: `0.9.84` (`sha512-ae3UxeGcINgD0NSasKE9nCH8JVp3V3lopTDIvwuv0lp80ZQxIcQFtn727PHATqiQKjZciuFbXOAjGManGJvsIQ==`)
   - `@hyperframes/parsers`: `0.9.84` (`sha512-OAtxtF2iakwyeTombD9X/lPxmghN1iPLeYdNXJqY6s57k/KX5WAhwykOYwlqHQIkf7TT/XHF6TvssHyBp5ZlDw==`)
   - `@hyperframes/producer`: `0.9.84` (`sha512-FOsKyWKHjQ99mvFQCsPromAiEv1ZBz7wG8PM+z8fgBryS9ZCVGoEDE5GvEqEBjHHbNQ7NIGJ2p79h6Erk9uvkg==`)
   - `@hyperframes/studio-server`: `0.9.84` (`sha512-lmYxbLYnWh78aSoICx0garR/QXYsWILAcxRo585tEFGnIUR006BG68kHjovG1phZ+TbsMtO3qP33h3uFn8smag==`)
   - `hyperframes`: `0.9.84` (`sha512-1LhXcM3q6+NKz2sndi0fkI1RjkhbcDDe0YL8iH3Dsl8v6MTztqIMxwUew0NyRgYgoduHQ81UXuMhXxRj2KoVtQ==`)
   - Shared transitive browser stack: `puppeteer@25.13.0` (`@puppeteer/browsers@3.2.4`, nested `puppeteer-core@25.13.0`, `webdriver-bidi-protocol@1.0.1`), `puppeteer-core@25.18.1` (`devtools-protocol@0.0.1717327`).
3. **`spikes/spike-4.1a-renderer/engines/v0.9.93/package-lock.json`:**
   - `@hyperframes/core`: `0.9.93` (`sha512-mHvUJQ59sdsbYRnIFjLSXBGwF27F1w+UbGaVIbc7RaUo0C2fteoSAdUWbw14hPITL6LS/dftZPGdbrkccGUhUg==`)
   - `@hyperframes/engine`: `0.9.93` (`sha512-40nC34juARO5hoGmlltPiS6blpRUfSsYOaLpwN5Yr3VYkzOLtQrNobZgGOIMJKa7BHgmF7LIBrEfxm2s9ByZSg==`) *(match identik dengan `npm view dist.integrity`)*
   - `@hyperframes/lint`: `0.9.93` (`sha512-vdXEbEbpKrwLRAgiUOj4rz48PhnMaNLzSyE0IAwx7uhusGjrb4LWo9YrDT5bgQ6IXBBOfVJzj1u/AQikljs8LA==`)
   - `@hyperframes/parsers`: `0.9.93` (`sha512-kNA4uwCht7/GvhqXEs1NOWwrSFKTPkUGoxqBYFjFLGJX8/JPzgQL8aby1KsA5GLnB+EtdxMuT/f4NU27PtDqyg==`)
   - `@hyperframes/producer`: `0.9.93` (`sha512-QXsd23NEE2+mNAtOAnqmqg7bcfqh5f85mB872oIbi1Ondtkf/pnAl1vib32anLhwTvvaGVnKbZHbu8NUO9Fm3A==`)
   - `@hyperframes/studio-server`: `0.9.93` (`sha512-59Jti4IFejdTKPsv4UngPeQhIneZ4BzVh/gPQpQ1H2AuXg+82u7G8SFs1e8bJA2qkfnAdxUvVLgsL8nsCoxTnw==`)
   - `hyperframes`: `0.9.93` (`sha512-N5zti6lc7sQKylkERIy7lo6PiQhCnQ+h/kBHc5ADIdoK4WbqWbkZfw8W79HDCNDz2LSAB/DygGlV7FwFzWe44A==`)
   - Shared transitive browser stack: identik dengan `0.9.84` (`puppeteer@25.13.0`, `puppeteer-core@25.18.1`, `devtools-protocol@0.0.1717327`, `@puppeteer/browsers@3.2.4`).

### 4.3 Dependency Tree & Kompatibilitas Public API (`0.9.84` -> `0.9.93`)
- **`npm ls @hyperframes/engine --depth=1`** pada kedua versi menunjukkan pohon identik (`@hyperframes/engine` direct + deduped via `@hyperframes/producer`). *(Catatan install: karena `npm install --ignore-scripts` dijalankan untuk menjaga isolasi tanpa postinstall download Chrome redundan, `npm ls --depth=0` menandai dua optional native/wasm platform packages `@emnapi/runtime@1.11.3` & `@img/sharp-wasm32@0.35.5` sebagai `extraneous`.)*
- **Diff `dist/index.d.ts` (`@hyperframes/engine` `0.9.84` vs `0.9.93`):**
  - **0 symbol dihapus / diubah signature-nya** (`createCaptureSession`, `initializeSession`, `captureFrameToBuffer`, `closeCaptureSession`, `resolveConfig`, `getCapturePerfSummary`, `acquireBrowser`, `createFileServer`, `HF_READY_DIAGNOSTIC_EXPR` seluruhnya kompatibel 100%).
  - **Hanya 2 export aditif ditambahkan di `0.9.93`:** `isStructurallyIncompletePngError` (dari `./utils/ffprobe.js`) dan `onTrackedChildProcess` (dari `./utils/processTracker.js`).

---

## 5. Addendum Wajib Audit PM

### Addendum 1 — T1 Repeatability Classification
Pada **Track T1 (`C0`: `chrome-headless-shell` `158.0.8127.36`)**, tiga dimensi evaluasi wajib dipisahkan tegas:
1. **Repeatability (Intra-Browser Same-Session Seeking):**
   - `F0` (`fwd` vs `bwd`) dan `F30` (`fwd` vs `bwd`): **100.0000% pixel-exact** (`SHA-256` RGBA identik, `PSNR Inf`).
   - `F150` (`fwd` vs `repeat` pasca-`F299`): **TIDAK pixel-exact** — `99.9049%` piksel identik (`2,071,627 / 2,073,600`), `maxChannelDiff: 15`, `meanRgbDiff: 0.0009`, `PSNR: 72.3553 dB`.
   - `F270` (`fwd` vs `rand` pasca-`F30`): **TIDAK pixel-exact** — `99.8538%` piksel identik (`2,070,568 / 2,073,600`), `maxChannelDiff: 16`, `meanRgbDiff: 0.0013`, `PSNR: 71.5176 dB`.
   - *Kesimpulan Repeatability:* `T1` membuktikan repeatability **tingkat toleransi mikro (~71.5–72.4 dB PSNR)** pada komposisi teks bergerak sub-piksel (*scrolling ticker* Round 2), **bukan** bit-exact pada seluruh frame pasca-seek mundur/acak.
2. **Cross-Browser Parity (`C1` `156.0.8078.80` vs `C0` `158.0.8127.36` di T2):** Seluruh 9 sampel identik urutan langkahnya mencapai **`SSIM 1.0`, `PSNR Inf`** (*cross-browser near-version parity* antara build `156` dan `158` = 100% bit-exact saat urutan eksekusi sama).
3. **Visual Tolerance Gate:** Deviasi `F150` dan `F270` (`withinLe5Pct >= 99.995%`, `gt50Pixels = 0`) berada dalam kategori **Micro-deviation terukur** (`POC_ROUND2_REPORT.md`) dan jauh di bawah ambang persepsi visual.

### Addendum 2 — T4 Baseline Reconciliation terhadap Phase 3
Perbedaan metrik `Renderer-vs-MOV` antara T4 dan laporan Phase 3 **wajib dilabeli sebagai hasil pengukuran dengan metodologi / pasangan baseline berbeda**, **BUKAN** sebagai peningkatan kualitas renderer maupun regresi:

| Benchmark | Laporan Phase 3 Baseline | Pengukuran T4 Spike 4.1-A | Akar Perbedaan Metodologi |
|---|---|---|---|
| **Round 1 NEXUS** | `0.9879` (`36.75 dB`) di [POC_FINAL_REVIEW.md](file:///f:/PROJECT/MF%20Motion%20Gen/poc/hyperframes-spike/POC_FINAL_REVIEW.md#L149) | **`0.9973`** (`40.15 dB`) pada `0.9.84` & `0.9.93` | Phase 3 membandingkan **Standalone Puppeteer `page.screenshot()`** (`--no-sandbox`, GPU default, manual `seekMethodB` via `file://` pada [test_visual_fidelity_and_parity.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/poc/hyperframes-spike/tests/test_visual_fidelity_and_parity.mjs#L120-L168)) terhadap MOV CLI. T4 membandingkan **`@hyperframes/engine` `captureFrameToBuffer()` PNG** (`useDrawElement: false`, SwiftShader `screenshot` mode pada HTTP) terhadap MOV dari **pipeline capture engine yang sama** (`executeRenderJob`), sehingga menihilkan variansi antar-proses preview vs render. |
| **Round 2 Breaking News** | `0.9319` (`25.19 dB`) di [POC_ROUND2_REPORT.md](file:///f:/PROJECT/MF%20Motion%20Gen/poc/hyperframes-spike/reports/POC_ROUND2_REPORT.md#L156) | **`0.9670`** (`28.73 dB`) pada `0.9.84` & `0.9.93` | Phase 3 membandingkan **Standalone Puppeteer `page.screenshot()`** (`--disable-gpu` tanpa `--disable-gpu-compositing`, manual `tl.seek` + `__applyClipLifetimes` pada [test_round2_suite.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/poc/hyperframes-spike/tests/round2/test_round2_suite.mjs#L133-L173)) terhadap MOV CLI. T4 memakai `captureFrameToBuffer()` internal engine (`browserGpuMode: auto` -> software compositing + compile HTTP runtime) terhadap MOV engine yang identik. *Dengan demikian angka `0.9973` / `0.9670` mengukur murni kompresi intraframe ProRes 4444 (`yuva444p12le`) + transformasi warna YUV->RGB, bukan komparasi apple-to-apple terhadap Preview GUI Phase 3.* |

### Addendum 3 — T5 Case D (Known Issue Prototype)
- Status **Case D (`Late assignment setelah load`)** dicatat secara resmi sebagai **`PARTIAL PASS — KNOWN ISSUE PROTOTYPE`** (bukan sepenuhnya clean pass).
- **Temuan:** Listener `window.addEventListener("load", ...)` pada prototype menjalankan pemeriksaan sinkron di microtask/tick `0` sesudah `load` dan **terlanjur memancarkan** warning `[WARNING: UNSUPPORTED / AMBIGUOUS TIMELINE / CALLBACK DEPENDENCY] No timeline registered on load...` sebelum callback asinkron komposisi (`setTimeout(..., 50ms)`) mendaftarkan `window.__timelines["main"]` dan `window.timeline`. Walaupun `window.__hf.duration` & `window.__hf.seek(t)` kemudian bekerja sesudah registrasi masuk, warning prematur ini akan memicu false-positive warning pada komposisi real-world yang melakukan inisialisasi asinkron pasca-`load` kecuali fase readiness check menunggu settlement window / handshake registrasi.

### Addendum 4 — T6 Callback Policy (`captureFrameToBuffer()` Default `suppressEvents: false`)
- **Fakta Terukur:** `@hyperframes/engine@0.9.84` dan `0.9.93` memanggil `hf.seek(tt, { suppressEvents: false })` pada jalur capture frame utama (`captureFrameToBuffer()`). Akibatnya, `.call()`, `onUpdate`, dan `onComplete` tetap dieksekusi selama render, dan pada seek acak/mundur callback tetap berjalan dan dapat mengakumulasi state DOM yang tidak rewind.
- **Kebijakan Callback Terdiferensiasi (Tidak Melarang Semua Callback):**
  1. **Idempotent / Pure State-Derivation Callbacks (`ALLOWED WITH GUARDRAILS`):** Callback yang murni menghitung nilai dari `tl.time()` atau menulis teks/atribut secara idempoten (overwrite penuh berdasarkan waktu/progress saat ini tanpa akumulasi `+=` atau counter, misal `updateReadout(tl.progress())`) **tetap diizinkan** ketika komposisi membutuhkannya agar text readout/progress sinkron dengan seek.
  2. **Non-Idempotent / Side-Effect Callbacks (`UNSUPPORTED FOR DETERMINISTIC SEEK — WARNING + NO AUTO-FIX`):** Callback `.call()`, `onUpdate`, atau `onComplete` yang melakukan mutasi kumulatif (`count++`, `classList.add` satu arah tanpa reset pada seek mundur, `appendChild`, `audio.play()`, atau `COMPLETED` latch persisten seperti yang terbukti di T6) **rusak** saat backward/random seek maupun out-of-order distributed chunks. Static Analyzer wajib menandainya sebagai `CALLBACK DEPENDENCY` (tanpa auto-fix).
  3. **Dampak Deterministik & Preview-vs-Export Parity:** Karena Preview studio (`window.__hf.seek`) juga harus menghasilkan state visual yang sama dengan `captureFrameToBuffer()` (`suppressEvents: false`), adapter internal Preview dan Export wajib memakai mode `suppressEvents` yang konsisten dan mendokumentasikan kepada author untuk menghindari state latch berbasis callback.

### Addendum 5 — Electron File-Access Flag (`--allow-file-access-from-files`) Security Finding
- **Fakta Empiris (`T2` `E1` & `E2`):** Meski skrip harness [cdp-app.cjs](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/electron-apps/cdp-app.cjs) tidak pernah memanggil `app.commandLine.appendSwitch("allow-file-access-from-files")` dan CLI launcher tidak menyertakannya, `osInspection.childProcesses` membuktikan Electron `45.4.1` **secara internal menyuntikkan `--allow-file-access-from-files`** ke argumen child process `--type=renderer` (bersamaan dengan `--enable-sandbox` dan `--app-path=...`), bahkan ketika `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false` aktif.
- **Asal Flag & Implikasi Keamanan:** Di Chromium/Electron, `--allow-file-access-from-files` merupakan perilaku injeksi internal Electron Main/ContentBrowserClient untuk kompatibilitas standar aplikasi berbasis `file://`. Namun jika dokumen HTML untrusted sampai termuat di origin `file://` atau berhasil menavigasi/melakukan `fetch`/`XHR`/module import ke `file://`, flag ini memperluas risiko pembacaan berkas lokal lintas folder.
- **Tindak Lanjut Wajib pada Security Spike 4.2:**
  1. Verifikasi bahwa preview production **100% dimuat via custom origin `mf-asset://`** (bukan `file://`).
  2. Uji eksplisit pada preview renderer (`WebContentsView`/`BrowserWindow` dengan `mf-asset://` + `will-navigate`/`will-redirect`/`webRequest` default-deny) bahwa seluruh percobaan `fetch("file:///...")`, `XMLHttpRequest`, `<iframe src="file:///...">`, dan dynamic `import("file:///...")` **gagal/diblokir keras** walaupun renderer process Electron secara internal membawa flag `--allow-file-access-from-files`.
  3. Investigasi apakah `protocol.registerSchemesAsPrivileged` / isolasi session terpisah (`persist:`/`in-memory partition`) + pemblokiran scheme `file` dapat diverifikasi tanpa melonggarkan boundary keamanan.

---

## 6. Lampiran Bukti Mentah (Audit Artifacts)

- Laporan Utama: [SPIKE_4_1A_REPORT.md](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/SPIKE_4_1A_REPORT.md)
- Lockfiles & Package Pinning:
  - [package-lock.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/package-lock.json) (`electron@45.4.1`, `pngjs@7.0.0`)
  - [v0.9.84/package-lock.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/engines/v0.9.84/package-lock.json)
  - [v0.9.93/package-lock.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/engines/v0.9.93/package-lock.json)
- Raw JSON Outputs T1–T6:
  - T1: [t1_report.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/artifacts/t1/t1_report.json)
  - T2: [t2_summary.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/artifacts/t2/t2_summary.json), [c1/report.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/artifacts/t2/c1_near_version_156_0_8078_80/report.json), [e1/report.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/artifacts/t2/e1_electron_45_4_1_headless_new/report.json), [e2/report.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/artifacts/t2/e2_electron_45_4_1_standard/report.json)
  - T3: [t3_summary.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/artifacts/t3/t3_summary.json), [round1/t3_report.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/artifacts/t3/round1_nexus/t3_report.json), [round2/t3_report.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/artifacts/t3/round2_breaking_news/t3_report.json)
  - T4: [t4_summary.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/artifacts/t4/t4_summary.json) + `worker_report.json` di tiap subdirektori run
  - T5: [t5_report.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/artifacts/t5/t5_report.json)
  - T6: [t6_report.json](file:///f:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1a-renderer/artifacts/t6/t6_report.json)

