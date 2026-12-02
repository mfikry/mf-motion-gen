# RENCANA EKSEKUSI SPIKE 4.1-B (REVISED)
# HYPERFRAMES PRODUCER & EXTERNAL PROCESS ISOLATION — MF MOTION GEN 2.0

- **Status:** **REVISED DRAFT FOR FINAL PM APPROVAL — EXECUTION NOT APPROVED YET**
- **Workspace Target (Rencana):** `spikes/spike-4.1b-producer-isolation/` (`poc/hyperframes-spike/` tetap **strictly read-only**)
- **Prasyarat dari Spike 4.1-A:**
  - Arsitektur Hybrid (`Opsi A`, diterima PM): Electron `45.4.1` (Node internal `v24.22.3`) sebagai host desktop + preview, dengan `chrome-headless-shell` terbundel di balik `@hyperframes/engine` / `@hyperframes/producer` untuk export.
  - `@hyperframes/producer@0.9.84` vs `0.9.93` belum dikunci produksi sebelum evaluasi ADR-005 (Producer vs Custom FFmpeg), pixel-level alpha precision, audio sync, `AbortSignal`, Windows `utilityProcess` tree cleanup, dan API failure resilience divalidasi.
- **Pemisahan Gate Keamanan:** Seluruh pengujian keamanan preview (`mf-asset://`, bypass `--allow-file-access-from-files`, CSP, XSS/DOM isolation, egress denial) tetap terpisah pada **Security Spike 4.2**.

---

## 1. Tujuan & Metodologi

### Tujuan
Memvalidasi secara empiris kelayakan **`@hyperframes/producer`** (`0.9.84` vs `0.9.93`) dan isolasi proses out-of-process menggunakan **Electron `45.4.1` `utilityProcess` + `MessagePort`** (Node internal `v24.22.3`, tanpa `node.exe` eksternal) untuk pipeline export video produksi (MP4 H.264, MOV ProRes 4444 alpha, audio mixing, cancellation, crash/hang recovery, dan failure handling).

### Konstanta Kontrol & Environment
- **Browser Engine Fixed:** `chrome-headless-shell` **`win64-158.0.8127.36`** untuk perbandingan murni `@hyperframes/producer` `0.9.84` vs `0.9.93`.
- **Host Process:** Minimal Electron `45.4.1` host (`ELECTRON_RUN_AS_NODE` dibersihkan sebelum `spawn`) yang menjalankan worker via `utilityProcess.fork(...)` + `MessageChannelMain`.
- **Pinned Lockfiles:** Memasang `0.9.84` dan `0.9.93` pada direktori engine terisolasi beserta `package-lock.json` exact di dalam `spikes/spike-4.1b-producer-isolation/`.

---

## 2. Test Matrix Spike 4.1-B (Revisi Lengkap)

### 4.1B-T1 — Producer MOV ProRes 4444 & Pixel-Level Alpha Precision (High Bit-Depth)
- **Target & Fixture:** [transparent_alpha_test.html](file:///f:/PROJECT/MF%20Motion%20Gen/poc/hyperframes-spike/compositions/transparent_alpha_test.html) *(di-copy ke staging dir 4.1-B)*, durasi `4.0s`, `120` frame, `1920×1080 @ 30fps`, `format: "mov"`, `proresProfile: "4444"`, pada `0.9.84` vs `0.9.93` (`C0`).
- **Prosedur Uji Presisi Tinggi (Tanpa Down-Conversion ke 8-bit Sebelum Pengukuran Utama):**
  1. Tangkap **Reference RGBA Alpha Plane** langsung dari PNG mentah 8-bit/channel milik `@hyperframes/engine` `captureFrameToBuffer(..., format: "png")` pada sampel `F30` (`1.0s`), `F60` (`2.0s`), dan `F75` (`2.5s`), lalu normalisasi integer 8-bit (`0..255`) ke domain kontinu `[0.0, 1.0]`: `alphaRefNorm[x, y] = A_ref[x, y] / 255.0`.
  2. Ekstrak **MOV Alpha Plane** dari `output.mov` (`yuva444p12le` / `yuva444p10le`) dengan **mempertahankan presisi 10/12-bit penuh** menggunakan FFmpeg **`-pix_fmt rgba64le`** (buffer raw 16-bit unsigned little-endian per kanal, tanpa down-conversion ke 8-bit; sebagai audit silang dapat diekstrak pula raw native `yuva444p12le` / `yuva444p10le` via `-f rawvideo` untuk membaca integer native `0..4095` atau `0..1023`).
  3. Normalisasi nilai MOV hasil decode ke `[0.0, 1.0]`: `alphaMovNorm[x, y] = A_rgba64le[x, y] / 65535.0` (atau `A_raw12 / 4095.0` untuk 12-bit / `A_raw10 / 1023.0` untuk 10-bit).
  4. Hitung error per piksel pada domain ternormalisasi:
     - `errNorm[x, y] = Math.abs(alphaMovNorm[x, y] - alphaRefNorm[x, y])`
     - Laporkan `maxNormError`, `meanNormError`, `rmseNorm`, ekuivalen kesalahan dalam **12-bit LSB** (`errNorm * 4095`) dan **8-bit LSB** (`errNorm * 255`), Alpha Plane `PSNR` (berbasis MSE di `[0.0, 1.0]`), `SSIM`, serta `% piksel dengan errNorm <= 0.5 / 255`.
     - Tetap sertakan `ffprobe` (`pix_fmt`: `yuva444p12le` vs `yuva444p10le`) dan distribusi agregat `A=0` / semi-transparan / `A=255` dibanding Phase 3 (`72.34% / 23.16% / 4.50%`).

### 4.1B-T2 — Audio Mixing & Empirical A/V Onset Synchronization
- **Fixture Audio Impulse + Visual Marker (Durasi Penuh + Tail Aman):**
  - Komposisi sintetik lokal berdurasi penuh **`7.0000 detik` (`210` frame @ `30 FPS`, `1920×1080`)** dengan track audio WAV lokal berdurasi sama **`7.0000 detik` (`336,000` sampel @ `48000 Hz`)**.
  - Menempatkan 3 **audio impulse / click** berdurasi `5 ms` (amplitudo `0.9` full-scale di atas silence `0.0`) tepat pada **`t = 1.0000s` (`F30`), `t = 3.0000s` (`F90`), dan `t = 5.0000s` (`F150`)**, disertai **tail aman `2.0000 detik` (`60` frame pasca-marker terakhir `5.0s -> 7.0s`)**.
  - **Visual flash marker** (blok `#FFFFFF` kontras tinggi di atas `#000000`) tepat pada frame `F30`, `F90`, dan `F150`.
  - Render baik ke `format: "mp4"` (`h264 + aac`) maupun `format: "mov"` (`prores 4444 + aac`).
- **Metode Deteksi Onset Audio Pasca-Decode:**
  1. Decode stream audio hasil render menjadi uncompressed 32-bit float PCM (`ffmpeg -i output.<ext> -vn -f f32le -ac 1 -ar 48000 -`).
  2. Baca array sampel `s[n]` (`n = 0 .. N-1`), lalu dalam jendela `[t_expected - 0.25s, t_expected + 0.25s]` cari indeks **onset pertama** `n_onset` yang melampaui ambang batas (`|s[n]| >= 0.25` di atas floor `< 1e-3`), dan catat juga indeks puncak (`argmax |s[n]|`). Hitung **`t_audio_k = n_onset / 48000`** (`t_peak_k = n_peak / 48000`).
  3. Identifikasi indeks frame flash putih pada stream video hasil decode -> `t_video_k = F_flash / 30`.
  4. Hitung offset aktual **`avOffsetMs = Math.abs(t_audio_k - t_video_k) * 1000`** serta selisih durasi total (`|durVideo - durAudio| * 1000`).
- **Acceptance Threshold (Tetap Sesuai Kesepakatan):**
  - **`avOffsetMs <= 16.67 ms`** (`<= 0.5 frame` @ `30 FPS`) pada seluruh 3 titik impulse (`1s`, `3s`, `5s`).
  - **`|durVideo - durAudio| <= 33.33 ms`** (`<= 1 frame`).
  - Stream audio utuh hingga akhir tail `7.0s` via `ffprobe`.

### 4.1B-T3 — `AbortSignal` Cancellation & Zero-Orphan Cleanup
- **Public API Contract Producer (`abortSignal` adalah argumen ke-5 dan argumen terakhir kontrak publik Producer):**
  ```ts
  // Sumber: @hyperframes/producer (renderOrchestrator.d.ts)
  // Argumen publik ke-5 adalah abortSignal?: AbortSignal sebagai argumen terakhir kontrak publik MF Motion Gen.
  await executeRenderJob(
    job,
    projectDir,
    outputPath,
    (progress) => {
      port.postMessage({ type: "progress", jobId, progress });
    },
    abortController.signal
  );
  ```
- **Internal Worker / Wrapper MF Motion Gen (`utilityProcess`, Terpisah dari API Producer):**
  ```ts
  // Wrapper internal worker MF Motion Gen — mengatur AbortController, active state guard (assertWorkerJobActive), & MessagePort
  const activeJobs = new Map<string, { controller: AbortController; cancelled: boolean }>();

  function assertWorkerJobActive(jobId: string) {
    const entry = activeJobs.get(jobId);
    if (!entry || entry.cancelled || entry.controller.signal.aborted) {
      throw new Error("WORKER_JOB_INACTIVE_OR_ABORTED");
    }
  }

  port.on("message", async ({ data }) => {
    if (data.type === "cancel") {
      const entry = activeJobs.get(data.jobId);
      if (entry) {
        entry.cancelled = true;
        entry.controller.abort(new Error("USER_CANCELLED"));
      }
      return;
    }
    if (data.type === "start") {
      const controller = new AbortController();
      activeJobs.set(data.jobId, { controller, cancelled: false });
      try {
        assertWorkerJobActive(data.jobId);
        await executeRenderJob(
          job,
          data.stageDir,
          data.outputPath,
          (progress) => {
            assertWorkerJobActive(data.jobId); // kontrol internal MF Motion Gen
            port.postMessage({ type: "progress", jobId: data.jobId, progress });
          },
          controller.signal // argumen ke-5 dan terakhir API publik Producer
        );
        port.postMessage({ type: "done", jobId: data.jobId });
      } catch (err) {
        port.postMessage({ type: "error", jobId: data.jobId, name: err?.name, message: err?.message });
      } finally {
        activeJobs.delete(data.jobId);
      }
    }
  });
  ```
- **Titik Uji Pembatalan:**
  - (a) Fase `compile` / `start_browsers`
  - (b) Pertengahan fase `capture` (~30–50% `framesRendered`)
  - (c) Fase `encode` / `assemble` FFmpeg
- **Verifikasi Evidence:** Tipe error tertangkap (`RenderCancelledError`), waktu respons abort-to-exit (`ms`), pembersihan `.hf-transaction` / folder scratch, serta OS process check (`Win32_Process`) membuktikan **0 proses yatim (`chrome-headless-shell.exe` & `ffmpeg.exe`)**.

### 4.1B-T4 — Electron `utilityProcess` Isolation, Failure Modes & Windows Process-Tree Cleanup
Keempat skenario dipisahkan dan diuji secara mandiri di bawah Electron `45.4.1` `utilityProcess`:

| Skenario Uji | Mekanisme Pemicu (Sesuai Windows) | Yang Diukur & Dibuktikan |
|---|---|---|
| **1. Normal Cancellation** | Main -> `MessagePort` `"cancel"` -> `AbortController.abort()` | Terminasi kooperatif bersih (`RenderCancelledError`), 0 orphan `chrome`/`ffmpeg`, `utilityProcess` tetap sehat atau siap job baru. |
| **2. Worker Crash** | Paksa di dalam worker: **(2a)** uncaught fatal throw / `process.abort()`, dan **(2b)** terminasi paksa proses worker saja (`taskkill /PID <workerPid> /F` *tanpa `/T`*) saat `chrome-headless-shell` / `ffmpeg` sedang aktif. | Catat event `exit` pada `utilityProcess` di Main Process, apakah Main Process tetap stabil, dan apakah child `chrome-headless-shell.exe` / `ffmpeg.exe` tertinggal menjadi orphan ketika worker mati mendadak! |
| **3. Worker Hang** | Simulasi hang event loop sinkron di worker (`while(true){}` selama render aktif) sehingga `MessagePort` `"cancel"` **tidak bisa diproses** oleh worker JS thread. | Main Process watchdog mendeteksi hang -> memanggil `child.kill()` (`utilityProcess.kill()`). |
| **4. Forced Termination (`utilityProcess.kill()`) vs Windows Tree Cleanup** | Bandingkan langsung: **(4a)** `utilityProcess.kill()` saja, vs **(4b)** `utilityProcess.kill()` + **explicit Windows process-tree cleanup** (`taskkill /PID <workerPid> /T /F` atau pelacakan PID descendant). | **Jangan mengasumsikan `utilityProcess.kill()` otomatis membunuh descendant.** Buktikan secara empiris dengan `Win32_Process` apakah `chrome-headless-shell.exe` & `ffmpeg.exe` masih hidup pasca-`utilityProcess.kill()`, validasi tree cleanup, dan buktikan **Recovery Job** (mengirim render job baru setelah crash/kill hingga sukses `complete` & MP4 valid). |

### 4.1B-T5 — Failure Resilience & Exact API Verification (`0.9.84` vs `0.9.93`)
Berdasarkan audit aktual terhadap file `.d.ts` dan bundle `dist/index.js` pada `0.9.84` dan `0.9.93`:
- **Public API Terkonfirmasi Tersedia di Kedua Versi:**
  - `CaptureFailure`, `classifyCaptureFailure`, `isFatalCaptureFailure` (`@hyperframes/engine/dist/index.d.ts:44`)
  - `RenderConfig.maxRenderMs?: number`, `RenderConfig.strictness?: "strict" | "best-effort"`, `RenderCancelledError`, `RenderQualityError` (`@hyperframes/producer/dist/services/renderOrchestrator.d.ts` & `index.d.ts`)
- **Temuan API Gap (`failClosedFontFetch`):**
  - `failClosedFontFetch` **TIDAK** diekspos pada public `RenderConfig` untuk in-process `executeRenderJob()` (hanya ada di `CompileForRenderOptions` internal `htmlCompiler.d.ts:208` dan pipeline `distributed` `plan()`). Dalam `executeRenderJob`, `runCompileStage` memanggil `compileForRenderInWorker` **tanpa** meneruskan `failClosedFontFetch` (`false` by default).
- **Sub-Tes T5 yang Disesuaikan:**
  1. **Missing Asset (`<img>` / `<video>` lokal 404):** Uji `executeRenderJob` dengan `strictness: "strict"` vs `"best-effort"`; catat `job.outcome`, `job.warnings`, `RenderQualityError`, dan klasifikasi via `classifyCaptureFailure`.
  2. **Font Failure Offline:**
     - **(a) Internal / Compile Path:** Uji `compileForRender(..., { failClosedFontFetch: true })` (jika di-import internal/distributed) vs behavior default `executeRenderJob` (`failClosedFontFetch` fallback ke sistem font).
     - **(b) Host-Side Preflight / Watchdog Gate *(diberi label eksplisit sebagai kontrol host-side)*:** Karena public in-process `executeRenderJob` tidak mengekspos `failClosedFontFetch`, uji prototype preflight check host sebelum render untuk mendeteksi URL `@font-face`/font hilang saat mode offline.
  3. **Timeout Budget (`maxRenderMs` vs Host-Side Watchdog):** Uji `RenderConfig.maxRenderMs` yang terlampaui (apakah melempar error bersih & menutup Chrome/FFmpeg) serta fallback **Host-Side Watchdog** pada Main Process jika event loop/renderer macet melewati batas waktu.

---

## 3. Deliverables Spike 4.1-B & Batasan

- **Output Rencana:** `spikes/spike-4.1b-producer-isolation/SPIKE_4_1B_EXECUTION_PLAN` disetujui -> dibuat `SPIKE_4_1B_REPORT.md` + raw JSON + `ffprobe` + alpha plane diff + PCM A/V offset evidence + OS process-tree logs.
- **Keputusan ADR yang Didukung:** Evaluasi akhir ADR-004 (production pin `0.9.84` vs `0.9.93`), ADR-005 (`@hyperframes/producer` vs Custom FFmpeg), dan model orkestrasi `utilityProcess` + tree cleanup.
- **Batasan Saat Ini:** **Belum ada setup atau eksekusi untuk Spike 4.1-B.** Menunggu **Final PM Approval** terlebih dahulu.
