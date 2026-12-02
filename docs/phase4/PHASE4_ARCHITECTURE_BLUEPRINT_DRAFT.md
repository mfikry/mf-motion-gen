# MF Motion Gen 2.0 — Application Architecture Blueprint
## Phase 4: System Architecture & Subsystem Specification (Final Polish Draft)

**Dokumen:** Cetak Biru Arsitektur Aplikasi (Architecture Blueprint Final Polish Draft)  
**Tahap:** Phase 4 — Architecture & Design  
**Tanggal:** 24 November 2026  
**Penulis:** Antigravity (Implementation Engineer & Technical Researcher)  
**Reviewer:** ChatGPT (Project Manager & Technical Architect)  
**Persetujuan & Keputusan:** Product Owner (User)  
**Status Dokumen:** REVISED DRAFT FOR PM & PO REVIEW (Pending Validation Gate)

---

## Bagian Khusus: PM Final Polish Corrections & Decision Status

Revisi ini menyelesaikan seluruh temuan residual akhir dari Project Manager (PM):
1. **Koreksi Presisi Metrik Benchmark Phase 3:**
   - Mengoreksi nilai metrik **Reference Visual PSNR Round 2: 13.09 dB** (diperbaiki dari 13.56 dB sesuai tabel resmi `POC_ROUND2_REPORT.md` baris 207).
   - Mengoreksi narasi seeking Round 2 agar tidak mengklaim seluruh 9 sampel lolos SSIM $\ge 0.99999$: rincian aktual Forward vs Backward Seek adalah **4 frame strict pixel-exact** (F0, F270, F285, F299: SSIM 1.000000, Inf dB), **2 frame near-exact** (F30: 0.999991, F60: 0.999994), dan **3 frame micro-deviation** (F90, F150, F240: SSIM 0.9997–0.9998).
   - Memperbaiki label Round 1 Alpha Integrity sesuai bukti aktual `POC_FINAL_REVIEW.md` (verifikasi distribusi true alpha channel `72.34% A=0`, `23.16% semi-transparan`, `4.50% solid`, tanpa mengklaim metrik SSIM/PSNR alpha plane yang tidak diukur).
   - Mempertahankan pelabelan terpisah tanpa ambang batas fiktif antara Round 1 (NEXUS 1080p) dan Round 2 (Breaking News 576p).
   - *Status: Proposed (Menunggu Persetujuan PM & PO).*
2. **Penyempurnaan GSAP Compatibility Bridge (Cakupan Proxy & Batas Observasi):**
   - Mengganti interceptor sederhana dengan arsitektur **Proxy Interceptor** pada `window.__timelines` untuk menangkap direct assignment (`window.__timelines = { main: tl }` dan `window.__timelines["main"] = tl`).
   - Memperjelas cakupan Proxy: hanya direct assignment melalui `window.__timelines` yang sudah dibungkus Proxy yang didukung, **bukan semua bentuk registrasi timeline**. Pola seperti variabel lokal closure/IIFE atau cached raw reference pre-proxy tidak tertangkap.
   - Menyediakan matriks 6 skenario uji registrasi termasuk **Case F (Uncaught Pattern)**.
   - *Status: Proposed (Menunggu Persetujuan PM & PO).*
3. **Penyesuaian Klaim Static Analyzer (High-Confidence Heuristic):**
   - Mengganti seluruh frasa "membuktikan kurva GSAP" menjadi **analisis heuristik berkeyakinan tinggi (*high-confidence heuristic*)** untuk subset authoring yang terdefinisi.
   - Menetapkan aturan tegas: **seluruh kondisi atau kurva yang ambigu WAJIB berstatus no-auto-fix** (hanya menampilkan peringatan diagnostik kepada editor).
   - *Status: Proposed (Menunggu Persetujuan PM & PO).*
4. **Re-evaluasi Preview Container Isolation:**
   - Membandingkan secara objektif Sandboxed Iframe (berbagi proses OS dengan UI) vs Dedicated `WebContentsView` (isolasi proses murni di level sistem operasi).
   - Menegaskan bahwa keputusan final menanti hasil **Security Spike 4.2**.
   - *Status: Pending Validation Gate (Security Spike 4.2).*

---

## 1. Ikhtisar Arsitektur Sistem

MF Motion Gen 2.0 membagi tanggung jawab arsitektural menjadi **empat batas eksekusi (execution boundaries)** independen yang saling terisolasi:

```mermaid
flowchart TD
    subgraph UI_Boundary ["1. Studio UI Boundary (Renderer Process)"]
        UI["React Studio UI (Zustand Global Store)"]
        Scrubber["Timeline Scrubber & Playhead Controller"]
        AuditUI["Static Analyzer & Clip Diff Inspector"]
        ExportDialog["Export Settings Dialog"]
    end

    subgraph Host_Boundary ["2. Host Orchestration Boundary (Electron Main Process)"]
        Main["Main Controller & App Lifecycle"]
        IPCGate["Strict IPC Gatekeeper (Zod Schema Validation)"]
        Importer["HTML & Safe Archive Importer (Anti-ZipSlip)"]
        StaticAnalyzer["Smart Static Analyzer & Classifier"]
        AssetProtocol["Secure Asset Protocol (mf-asset://)"]
        JobOrchestrator["Job Queue & Watchdog Controller"]
    end

    subgraph Preview_Boundary ["3. Isolated Preview Boundary (WebContentsView / Sandboxed Iframe)"]
        PreviewContainer["Preview Container (sandbox: true, zero Node, no Preload)"]
        CompatAdapter["Runtime Compatibility Bridge (window.__timelines -> window.__hf)"]
        UntrustedHTML["Imported Motion Graphic Composition"]
    end

    subgraph Render_Boundary ["4. Isolated Render Boundary (UtilityProcess + Headless Browser)"]
        TrustedWorker["Render Worker Orchestrator (utilityProcess, Trusted Node)"]
        RendererAbs["MfMotionRenderer Abstraction Layer"]
        HFAdapter["HyperFrames Frame Adapter (Pinned Baseline v0.9.84)"]
        HeadlessShell["chrome-headless-shell / Headless Chromium (Skia GPU)"]
    end

    subgraph Export_Pipeline ["Output Video Encoding Pipeline"]
        DirectPipe["Direct Uncompressed Stdin Pipe (pipe:0)"]
        FFmpegBin["FFmpeg Standalone Binary (Gyan.dev Static Build)"]
        MasterOutput["Master Output (H.264 MP4 / ProRes 4444 MOV)"]
    end

    %% Koneksi dan Komunikasi
    UI <-->|contextBridge Typed IPC| IPCGate
    IPCGate <--> Main
    Main --> Importer
    Main --> StaticAnalyzer
    Main --> AssetProtocol
    Main --> JobOrchestrator

    UI -.->|postMessage / MessagePort Time Seek| PreviewContainer
    PreviewContainer --> CompatAdapter --> UntrustedHTML

    JobOrchestrator -->|Spawn & Watchdog Supervision| TrustedWorker
    TrustedWorker --> RendererAbs --> HFAdapter --> HeadlessShell
    HeadlessShell -->|Raw RGBA Stream| DirectPipe --> FFmpegBin --> MasterOutput

    TrustedWorker -.->|Heartbeat Ping & Frame Progress| JobOrchestrator
    JobOrchestrator -.->|Stream Progress Events| IPCGate -.-> UI
```

---

## 2. Re-Evaluasi Kontainer Preview Studio: Sandboxed Iframe vs Dedicated WebContentsView

Terdapat kebutuhan fundamental untuk mengisolasi konten HTML/JS tidak tepercaya sekaligus mempertahankan performa interaktif timeline scrubbing yang mulus.

### 2.1 Komparasi Arsitektural Objektif
| Aspek Evaluasi | Opsi 1: Sandboxed `<iframe>` di Renderer | Opsi 2: Dedicated `WebContentsView` (Electron 30+) |
| :--- | :--- | :--- |
| **Isolasi Proses OS (*Process Isolation*)** | **TIDAK ADA ISOLASI PROSES:** Iframe dieksekusi di dalam *OS process* yang sama dengan Studio UI. Jika terjadi exploit memory corruption di Chromium, attacker berada di proses UI. | **ISOLASI PROSES PENUH:** Berjalan di dalam proses renderer Chromium terpisah di level OS dengan sandbox sistem operasi aktif. Kerusakan di preview tidak menyentuh proses UI. |
| **Keamanan Kontekstual (*Context Security*)** | Sangat baik di level browser web: atribut `sandbox="allow-scripts"` (tanpa `allow-same-origin`) mencegah akses ke DOM UI, storage lokal, atau navigasi luar. | Sangat baik di level platform: Memiliki `WebPreferences` mandiri (`nodeIntegration: false`, `contextIsolation: true`, zero preload). |
| **Komunikasi & Latensi Seeking** | **Sangat Cepat (Sub-millisecond):** Menggunakan `window.postMessage` langsung dari React UI ke window iframe. Mampu melayani timeline scrubbing 60 FPS tanpa jeda. | **Memerlukan Relay IPC:** Menggunakan IPC Main-ke-WebContents atau `MessagePort`. Berisiko mengalami overhead latensi relay saat playhead digeser cepat. |
| **Positioning & Layout DOM** | **Sangat Fleksibel:** Merupakan elemen DOM standar React. Mengikuti layout CSS Grid/Flexbox, zoom canvas, dan pan secara mulus. | **Manual / Koordinat Absolut:** Memerlukan sinkronisasi koordinat piksel manual via C++ layout API (`view.setBounds({ x, y, width, height })`). Rentan glitch visual saat panel di-resize cepat. |
| **Manajemen Siklus Hidup (*Lifecycle*)** | Terikat langsung pada lifecycle komponen React Viewport. Hancur otomatis saat tab/komposisi berganti. | Wajib dikelola secara manual oleh Main Process (`addChildView` / `removeChildView`). Berisiko memory leak jika tidak dihancurkan secara eksplisit. |

### 2.2 Rencana Validasi (*Security Spike 4.2*)
- **Status:** **Pending Validation Gate (Security Spike 4.2).**
- Keputusan final wadah preview ditentukan berdasarkan bukti empiris responsivitas scrubbing dan stabilitas layout `WebContentsView` pada prototipe Milestone 4.2.

---

## 3. Worker & Security Boundary Architecture

### 3.1 Penegasan Peran `utilityProcess`
Electron `utilityProcess` secara internal berjalan **dengan integrasi Node.js aktif** (`nodeIntegration: true`).
- **Aturan Batasan Mutlak:**
  1. `utilityProcess` **HANYA bertindak sebagai Trusted Render Orchestrator**.
  2. `utilityProcess` **DILARANG KERAS mengeksekusi konten HTML/JS impor secara in-process**.
  3. Tanggung jawab `utilityProcess` adalah: memanggil biner browser headless (`chrome-headless-shell`), membuka koneksi Chrome DevTools Protocol (CDP), menyuntikkan skrip adapter GSAP, menangkap frame RGBA via CDP `HeadlessExperimental.beginFrame`, dan mengalirkannya ke stdin `ffmpeg.exe`.

### 3.2 Sistem Watchdog Berlapis & Terminasi Pohon Proses Windows
Sistem pengawasan dirancang dinamis dengan **6 lapisan supervisi**:

```mermaid
flowchart TD
    JobStart["Render Job Dimulai di utilityProcess"] --> LoopFrame["Loop Render Frame N"]
    LoopFrame --> Layer1["Lapisan 1: Frame Progress Timeout (20s)"]
    Layer1 --> Layer2["Lapisan 2: CDP Response Deadline (10s)"]
    Layer2 --> Layer3["Lapisan 3: Worker Heartbeat Ping (30s)"]
    Layer3 --> Layer4["Lapisan 4: FFmpeg Health & Backpressure Check"]

    Layer1 & Layer2 & Layer3 & Layer4 -->|Normal| NextFrame["Tulis Buffer ke Stdin & Lanjut ke Frame N+1"]
    NextFrame --> LoopFrame

    Layer1 & Layer2 & Layer3 & Layer4 -->|Timeout / Stalled| TriggerWatchdog["WATCHDOG DETECTS ANOMALY"]
    UserCancel["Pengguna Klik 'Cancel Render'"] --> TriggerWatchdog

    TriggerWatchdog --> Layer5["Lapisan 5: Graceful Cancellation"]
    Layer5 --> ClosePipe["Tutup Stdin FFmpeg & Kirim IPC ABORT"]
    ClosePipe --> WaitGrace{"Tunggu Toleransi 5 Detik"}
    
    WaitGrace -->|Proses Berhenti Rapi| CleanPartial["Hapus Berkas Video Parsial"]
    WaitGrace -->|Proses Masih Menggantung| Layer6["Lapisan 6: Hard Termination (Windows Process Tree Kill)"]
    
    Layer6 --> ExecTaskkill["Eksekusi: taskkill /pid PID /T /F\n(Membunuh utilityProcess, browser, dan ffmpeg)"]
    ExecTaskkill --> CleanPartial
    CleanPartial --> ReportUI["Kirim Laporan Error / Pembatalan ke UI"]
```

#### Rincian 6 Lapisan Pengawasan:
1. **Lapisan 1 — Frame Progress Timeout (20 Detik):** Jika proses rendering sebuah frame tunggal melebihi 20 detik, sistem menandai indikasi animasi macet (*hanging shader* atau *infinite loop*).
2. **Lapisan 2 — CDP Response Deadline (10 Detik):** Jika perintah `HeadlessExperimental.beginFrame` tidak merespons dalam 10 detik, koneksi CDP dianggap tidak responsif.
3. **Lapisan 3 — Worker Heartbeat Ping (30 Detik):** Main Process memantau sinyal detak jantung worker setiap 5 detik. Jika worker tidak mengirim kabar dalam 30 detik, watchdog dipicu.
4. **Lapisan 4 — FFmpeg Process Health & Pipe Backpressure:** Memantau kapasitas buffer pipa stdin `pipe:0`. Jika stream tertahan dan tidak mengalirkan event `drain` dalam 15 detik, proses encoder dianggap deadlock.
5. **Lapisan 5 — Graceful Cancellation:** Menutup stream stdin FFmpeg secara tertib dan mengirim pesan pembatalan ke worker dengan toleransi 5 detik.
6. **Lapisan 6 — Hard Termination (Windows Process Tree Kill):**
   - **Koreksi API Electron:** `utilityProcess.kill()` dipanggil tanpa argumen sinyal string.
   - **Solusi Terminasi Windows:** Main Process mengeksekusi `taskkill /pid <PID> /T /F` untuk membunuh seluruh hierarki proses secara bersih.
7. **Klarifikasi Batas Memori:** Argumen `--max-old-space-size=4096` pada worker adalah **kuota heap V8 Node**, bukan batas total RAM fisik sistem atau proses tree. Pemantauan memori proses dilakukan terpisah.

---

## 4. Arsitektur Kompatibilitas HTML / GSAP Authoring

### 4.1 Prinsip Desain: Kepatuhan Empiris
Berdasarkan bukti empiris Phase 3:
1. Komposisi Gemini AI Studio mendaftarkan master timeline pada `window.__timelines["main"]` dalam keadaan `paused: true`.
2. Elemen persisten (seperti globe SVG dan continuous ticker) **tidak memerlukan atribut `class="clip"`**.
3. HyperFrames upstream mendefinisikan protokol seeking resmi via objek global `window.__hf` (kontrak dasar: `duration` numerik detik dan fungsi `seek(t)`).

### 4.2 Desain Compatibility Adapter (`GeminiToHyperFramesAdapter`)
Adapter disuntikkan ke dokumen sebelum rendering dimulai:
```typescript
export interface IMotionSeekContract {
  duration: number; // getter dalam satuan detik
  seek(timeInSeconds: number): void;
  media?: HTMLElement[]; // integrasi opsional untuk elemen media lokal
}
```

#### Cakupan Deteksi Proxy, Batas Observasi & Matriks Kasus Uji:
1. **Cakupan Proxy & Setter Interceptor (`window.__timelines` dan `window.timeline`):** Menggunakan `Proxy` untuk mencegat **direct assignment melalui `window.__timelines`** (`window.__timelines = { main: tl }` dan `window.__timelines["main"] = tl`) serta `Object.defineProperty` setter pada `window.timeline` dengan **descriptor preflight (`configurable !== false`) dan `try/catch`**. Jika `window.timeline` bersifat non-configurable, sistem mencatat unsupported warning tanpa menghentikan keseluruhan bridge (`window.__timelines` tetap aktif). Mekanisme ini **tidak menangkap seluruh bentuk registrasi timeline**—misalnya variabel timeline lokal di dalam IIFE/module scope atau mutasi lewat *cached raw reference* pre-Proxy.
2. **6 Kasus Uji Registrasi (*Registration Test Cases*):**
   - **Case A (Whole Object Assignment):** `window.__timelines = { main: tl }` $\rightarrow$ tertangkap via setter root.
   - **Case B (Nested Main Assignment):** `window.__timelines = {}; window.__timelines["main"] = tl` $\rightarrow$ tertangkap via Proxy `set` trap.
   - **Case C (Existing Object Mutation):** Tween ditambahkan setelah instance timeline terdaftar via `window.__timelines.main` $\rightarrow$ durasi dinamis diperbarui via getter `duration`.
   - **Case D (Late Registration After Load):** `window.__timelines["main"] = tl` atau `window.timeline = tl` dibuat saat `window.onload` atau setelah `load` (asinkron) $\rightarrow$ tertangkap via Proxy trap / setter interceptor tanpa error.
   - **Case E (Ambiguous Registration):** Timeline tidak bernama `"main"` atau tidak memiliki fungsi `.seek()` $\rightarrow$ memicu status `[WARNING: UNSUPPORTED / AMBIGUOUS TIMELINE / CALLBACK DEPENDENCY]`.
   - **Case F (Uncaught / Non-Configurable Patterns):** Timeline lokal tertutup, mutasi cached raw reference pre-proxy, atau `window.timeline` non-configurable $\rightarrow$ preflight + `try/catch` mencatat `[WARNING: UNSUPPORTED / NON-CONFIGURABLE TIMELINE PROPERTY]` tanpa menghentikan bridge; pola tertutup tetap tidak tertangkap dan memicu unsupported warning saat `load`.
3. **Perilaku `suppressEvents = true`:**
   - Default seeking deterministik mematikan callback GSAP (`onUpdate`, `onComplete`, `call()`).
   - Jika komposisi bergantung pada callback non-idempoten untuk memperbarui DOM, status peringatan ditampilkan dan auto-fix dinonaktifkan.
4. **Semantik Elemen `.clip`:**
   - Draf arsitektur ini **tidak memanipulasi visibilitas `.clip` secara manual**. Seluruh elemen persisten dibiarkan tampil alami sesuai tata letak DOM aslinya hingga validasi siklus hidup selesai diuji pada Milestone 4.1.

---

## 5. Kriteria Kualitas Render Bertingkat (*Tiered Quality Acceptance Criteria*)

Kriteria kualitas dipisahkan berdasarkan bukti empiris aktual Phase 3 untuk masing-masing benchmark secara terpisah:

### 5.1 Baseline Empiris Round 1 — NEXUS Benchmark (1080p30, 240 Frame, Durasi 8.00 Detik)
Evaluasi diuji pada 7 frame sampel representatif ($F_0, F_{30}, F_{120}, F_{186}, F_{210}, F_{233}, F_{239}$) berdasarkan laporan resmi `POC_FINAL_REVIEW.md`:

| Metrik Evaluasi | Pasangan Sumber & Output | Rata-Rata SSIM | Rata-Rata PSNR | Rentang Nilai Teruji | Interpretasi & Status Kualitas |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **[A] Renderer Parity** | **Chromium Preview Frame (GUI)** vs **ProRes 4444 Mezzanine Master** | **0.9879** | **36.75 dB** | SSIM: 0.9858 – 0.9949<br>PSNR: 33.14 – 53.40 dB | **PASS:** Paritas visual sangat tinggi. 98.89% piksel berada dalam toleransi sub-piksel $\Delta \le 5$. |
| **[B] Encoder Impact** | **ProRes 4444 Mezzanine Master** vs **H.264 MP4 Export (CRF 16)** | **0.9126** | **38.18 dB** | SSIM: 0.9076 – 0.9369<br>PSNR: 36.90 – 44.68 dB | **PASS:** Penurunan nilai SSIM wajar akibat chroma subsampling YUV420p pada teks halus 1080p. |
| **[C] End-to-End Drift**| **Chromium Preview Frame (GUI)** vs **H.264 MP4 Export** | **0.9044** | **34.06 dB** | SSIM: 0.8981 – 0.9355<br>PSNR: 31.83 – 44.48 dB | **PENDING PO ACCEPTANCE:** Nilai gabungan renderer dan kompresi encoder. Visual identik tanpa komposisi drift. |
| **Alpha Integrity** | **Chromium Source** vs **ProRes 4444 (`yuva444p12le`) Alpha Channel** | — *(Distribusi True Alpha Terukur)* | — | `72.34%` transparan (`A=0`), `23.16%` semi-transparan, `4.50%` solid pada `verified_prores4444.mov` | **PASS:** Keberadaan kanal true alpha terverifikasi di `POC_FINAL_REVIEW.md` (mathematically lossless per spesifikasi `prores_ks`). |

---

### 5.2 Baseline Empiris Round 2 — Breaking News Benchmark (576p@30fps, 300 Frame, Durasi 10.00 Detik)
Evaluasi diuji pada 9 frame sampel representatif ($F_0, F_{30}, F_{60}, F_{90}, F_{150}, F_{240}, F_{270}, F_{285}, F_{299}$) berdasarkan laporan resmi `POC_ROUND2_REPORT.md`:

| Metrik Evaluasi | Pasangan Sumber & Output | Rata-Rata SSIM | Rata-Rata PSNR | Karakteristik Deviasi & Temuan | Status Evaluasi |
| :--- | :--- | :---: | :---: | :--- | :--- |
| **Deterministic Seek** | **Forward Seek** vs **Backward / Random Seek** | Rentang **0.9997 – 1.0000** | Rentang **45.55 dB – Inf dB** | **4 strict pixel-exact** (F0, F270, F285, F299: Forward vs Backward SSIM 1.000000, Inf dB), **2 near-exact** (F30: 0.999991, F60: 0.999994), dan **3 micro-deviation** (F90, F150, F240: SSIM 0.9997–0.9998 akibat pembulatan sub-piksel Skia pada news ticker). | **PASS** *(Tidak seluruh 9 sampel lolos $\ge 0.99999$)* |
| **Renderer Parity** | **Chromium Preview Frame (GUI)** vs **ProRes 4444 Mezzanine Master** | **0.9319** | **25.19 dB** | 94.57% piksel dalam toleransi $\Delta \le 5$. Deviasi terkonsentrasi pada pergeseran 1px border putih skew CSS (`border: 3.5px solid #ffffff`, `skewX(-11deg)`). | **PASS WITH CAVEAT** |
| **Encoder Parity** | **ProRes 4444 Mezzanine Master** vs **H.264 MP4 Export** | **0.9789** | **41.36 dB** | 98.35% piksel dalam toleransi $\Delta \le 5$. Kompresi sangat stabil dan visual jernih. | **PASS** |
| **Reference Visual** | **H.264 MP4 Export** vs **Video Referensi Gemini AI Studio 576p** | **0.5830** | **13.09 dB** | Koreografi dan timing identik; selisih skor disebabkan oleh black fade-in detik 0 pada referensi dan perbedaan resolusi (576p vs 1080p). Rata-rata PSNR terverifikasi **13.09 dB**. | **PENDING PO ACCEPTANCE** |

---

## 6. Smart Static Analyzer & Scoped Auto-Fix Architecture

Untuk mencegah kerusakan animasi yang disengaja, **Static Analyzer dilarang keras memperpanjang durasi seluruh elemen clip secara membabi buta (*no blind auto-extend*)**.

### 6.1 Analisis Heuristik Berkeyakinan Tinggi (*Heuristic / High-Confidence Analysis*)
Static Analyzer tidak mengklaim mampu membuktikan kurva GSAP secara matematis mutlak. Analisis dijalankan menggunakan pendekatan **heuristik berkeyakinan tinggi (*high-confidence heuristic*)** pada subset authoring yang terdefinisi:
1. **Persistent Visual Element:** Elemen kontainer, latar belakang, bingkai stasiun, kanvas utama, atau teks berjalan yang tidak memiliki atribut transien. *Tindakan: Pertahankan durasi penuh, jangan ubah.*
2. **Transient Effect:** Elemen seperti kilatan cahaya (*lens flare*), ledakan partikel, atau badge sesaat yang sengaja berdurasi pendek (`data-duration="0.3"`). *Tindakan: Pertahankan durasi aslinya.*
3. **Timeline-Controlled Element:** Elemen dengan durasi clip pendek (`data-duration="0.5"`), namun kurva tween GSAP secara jelas mempertahankan visibilitas (`opacity > 0`, `visibility != 'hidden'`) hingga akhir durasi. *Tindakan: Tandai sebagai kandidat tinjauan auto-fix.*
4. **Media Element:** Elemen `<audio>` atau `<video>`. *Tindakan: Verifikasi ketersediaan berkas media lokal.*
5. **Unsupported / Ambiguous Element:** Elemen dengan script inline non-standar, timer dinding (`setInterval`), event listener interaktif, atau kurva GSAP yang tidak dapat dianalisis dengan keyakinan tinggi. *Tindakan: Tampilkan peringatan diagnostik kepada pengguna.*

### 6.2 Aturan Tegas: Kondisi Ambigu Wajib No-Auto-Fix
Auto-fix **HANYA DAPAT DIAKTIFKAN** jika kondisi berikut terpenuhi secara kumulatif:
1. Elemen bertipe `Timeline-Controlled Element` dengan tingkat keyakinan heuristik tinggi (*high-confidence*).
2. Nilai `data-start + data-duration < compositionDuration`.
3. Analisis heuristik berkeyakinan tinggi (*high-confidence heuristic*) menunjukkan visibilitas elemen dipertahankan hingga akhir durasi tanpa tween keluar.
4. **Kebijakan Kondisi Ambigu:** Jika terdeteksi callback bersarang, ekspresi matematika dinamis, atau pendaftaran timeline non-standar, sistem **WAJIB MENETAPKAN STATUS NO-AUTO-FIX** (perubahan otomatis dilarang; editor hanya diberi catatan peringatan).
5. **Wajib Menampilkan Preview Code Diff:** Sebelum perubahan diterapkan ke salinan kerja (*working copy*), antarmuka studio wajib menampilkan dialog perbandingan baris kode (*side-by-side diff*):
   ```diff
   - <div class="clip" data-start="0" data-duration="0.5" id="news-badge">
   + <div class="clip" data-start="0" data-duration="10.0" id="news-badge">
   ```
   Pengguna dapat memilih *"Terapkan Koreksi"* atau *"Abaikan"*. Berkas sumber asli tidak pernah dimodifikasi di disk.

---

## Ringkasan Status Keputusan Arsitektur Sistem

| Komponen Subsistem | Rekomendasi Teknis | Status Keputusan |
| :--- | :--- | :--- |
| **Preview Container Isolation** | Evaluasi Sandboxed Iframe vs Dedicated WebContentsView | **Pending Validation Gate (Security Spike 4.2)** |
| **Worker Execution Boundary** | `utilityProcess` sebagai Trusted Orchestrator murni | **Proposed (Menunggu Persetujuan PM & PO)** |
| **Watchdog Supervision** | 6-Tier Watchdog + Windows Process Tree Kill (`taskkill`) | **Proposed (Menunggu Persetujuan PM & PO)** |
| **GSAP Compatibility Bridge** | Base Contract `duration` & `seek(t)` dengan Proxy Late Trap | **Proposed (Menunggu Persetujuan PM & PO)** |
| **Quality Acceptance Criteria** | Tiered Empirically-Validated Baseline (Round 1 & Round 2 terpisah) | **Proposed (Menunggu Persetujuan PM & PO)** |
| **Static Analyzer & Auto-Fix** | Heuristic Classification + Ambiguous No-Auto-Fix Policy | **Proposed (Menunggu Persetujuan PM & PO)** |

---

## Daftar Risiko Teknis yang Belum Terselesaikan (*Unresolved Technical Risks*)

1. **Risiko 1 — Paritas Layout WebContentsView pada Jendela Dinamis:** WebContentsView memerlukan sinkronisasi manual koordinat piksel via `setBounds`, yang berisiko mengalami jeda atau glitch visual saat panel UI di-resize cepat.
2. **Risiko 2 — Efek CSS Skew pada Rasterisasi Skia GPU:** Ditemukan pada Round 2 bahwa kombinasi `skewX` dan border pecahan (`3.5px solid`) dapat memicu selisih rasterisasi 1 piksel antara preview GUI dan headless shell.
3. **Risiko 3 — Audio Drift pada Video Berdurasi Panjang:** Sinkronisasi audio mixing belum divalidasi secara empiris di Phase 3 dan memerlukan pengujian presisi di Milestone 4.1.
4. **Risiko 4 — Kompatibilitas Non-GSAP Authoring:** Komposisi yang menggunakan Canvas API langsung atau pustaka animasi selain GSAP memerlukan adapter khusus yang belum dirancang pada rilis ini.
