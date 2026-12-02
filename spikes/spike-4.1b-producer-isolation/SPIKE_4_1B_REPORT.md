# Laporan Eksekusi Spike 4.1-B — HyperFrames Producer & External Process Isolation

**Tanggal:** 2026-11-26  
**Workspace Terisolasi:** [spikes/spike-4.1b-producer-isolation/](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation)  
**Target Environment:** Windows (`win32 x64`), Node `v22.23.5` (host), Electron `45.4.1` (worker Node `v24.22.3`), `chrome-headless-shell` `158.0.8127.36`, FFmpeg / FFprobe sistem  
**Versi Engine/Producer Diuji:** `@hyperframes/engine` + `@hyperframes/producer` `0.9.84` vs `0.9.93` (dipisah di [engines/v0.9.84/](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/engines/v0.9.84) dan [engines/v0.9.93/](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/engines/v0.9.93))  
**Baseline `poc/hyperframes-spike/`:** Read-only (tidak dimodifikasi).

---

## Ringkasan Keputusan (PM Decision Summary)

| Track | Status | Ringkasan Bukti Empiris |
|---|---|---|
| **4.1B-T1 (MOV ProRes 4444 & Alpha)** | **PARTIAL PASS** | MOV valid `prores` profile `4444`, `yuva444p12le` (`12-bit`), `98.792%` piksel match `<= 0.5/255` (`alphaSsim = 0.989`). **Caveat wajib:** Reference PNG Chromium ber-kedalaman `8-bit` (`bitDepth: 8`); anomali `0.62%` piksel (`maxNormError = 0.917`) terjadi pada glif teks akibat `@font-face Inter` auto-inject oleh Compiler Producer vs capture engine mentah. |
| **4.1B-T2 (Audio Mixing & A/V Sync)** | **PASS** | `0 ms` A/V offset pada seluruh marker (`1.0s / F30`, `3.0s / F90`, `5.0s / F150`) dan `0 ms` delta durasi (`7.000000s`, 210 frame) untuk MP4 (`h264+aac`) dan MOV (`prores+aac`) di `0.9.84` & `0.9.93`. |
| **4.1B-T3 (Cooperative Cancellation)** | **PARTIAL PASS** | `executeRenderJob(..., abortController.signal)` membatalkan bersih dengan `RenderCancelledError`, `0` orphan, dan worker tetap sehat pada fase `compile` (`4 ms`), `capture` (`1143 ms`), dan discrete `encode` (`workers: 2`, `3232 ms`). **Catatan `workers: 1`:** mode streaming-encode menyatukan pipe FFmpeg dalam `stageCode: "capture"` sehingga `stageCode: "encode"` terpisah tidak pernah terpicu pada `workers: 1`. |
| **4.1B-T4 (`utilityProcess` & Tree Cleanup)** | **PASS** | Electron `45.4.1` `utilityProcess` stabil di seluruh skenario: crash `process.abort()` (`code 134`), `taskkill /F` worker-only (`code 1`), JS event-loop hang + watchdog `5217 ms` -> `utilityProcess.kill()`, `taskkill /T /F` explicit tree kill (10 proses tree mati serentak), dan recovery job selesai `h264` valid dengan `0` orphan. |
| **4.1B-T5 (Failure Resilience & API)** | **PASS** | Parity penuh `0.9.84` vs `0.9.93`: `strict` melempar `RenderQualityError` (`media_load_failed`), `best-effort` menghasilkan `completed_with_warnings`, `maxRenderMs: 500` melempar `RenderTooSlowError` saat kalibrasi, dan `HOST_SIDE_PREFLIGHT_WATCHDOG` menutup celah tidak tersedianya `failClosedFontFetch` di public `executeRenderJob`. |

**Rekomendasi Akhir:** **LANJUT KE IMPLEMENTASI PRODUCTION ARCHITECTURE (dengan guardrail terukur & 1 caveat T1)** menggunakan `@hyperframes/engine@0.9.93` + `@hyperframes/producer@0.9.93` di dalam Electron `utilityProcess` + `HOST_SIDE_PREFLIGHT_WATCHDOG` + Windows process-tree / Job Object cleanup.

---

## 1. Track 4.1B-T1 — Producer MOV ProRes 4444 & Pixel-Level Alpha Precision

- **Script:** [t1-t2-alpha-audio.mjs](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/t1-t2-alpha-audio.mjs)
- **Raw Evidence:** [t1_alpha_report.json](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/artifacts/t1/t1_alpha_report.json)

### Hasil Pengukuran (`0.9.84` & `0.9.93` Identik Secara Numerik)
- **Container Output (`ffprobe`):** `codec_name: "prores"`, `profile: "4444"`, `pix_fmt: "yuva444p12le"`, `bits_per_raw_sample: "12"`, `nb_frames: "120"`, `duration: "4.000000"`.
- **Waktu Render:** `16866 ms` (`0.9.84`) vs `16098 ms` (`0.9.93`).
- **Bit Depth Reference PNG (IHDR Byte 24):** `bitDepth: 8`, `colorType: 6` (RGBA 8-bit).
  > **Batasan Klaim T1 (Sesuai Arahan PM):** Reference PNG dari Chromium bernilai 8-bit/channel (`0..255`). Pengukuran ini membuktikan kesesuaian MOV `yuva444p12le` terhadap **reference 8-bit**, **bukan** fidelitas asli 10/12-bit melampaui sumber 8-bit.
- **Metrik Decoding `rgba64le` & Native `yuva444p12le` (F30, F60, F75):**
  - `withinHalf8BitQuantPct`: **98.792%** piksel cocok dalam `<= 0.5/255` LSB 8-bit.
  - `eq8BitLsbMean`: **0.5193** (`F30`), **0.5687** (`F60`), **0.5438** (`F75`).
  - `alphaPsnrDb`: **31.168 dB** (`F30`), **30.367 dB** (`F60`), **30.753 dB** (`F75`).
  - `alphaSsim`: **0.98926** (`F30`), **0.98920** (`F60`), **0.98923** (`F75`).
  - **Validasi Spot Pixel F30 (`0.9.93`):**
    - Latar transparan `(10, 10)`: `refA = 0/255 (0.000)` vs `movA = 0.0000`
    - Kotak opaque `(300, 300)`: `refA = 255/255 (1.000)` vs `movA = 0.9998`
    - Kotak semi-transparan 50% × `opacity: 0.8` `(1500, 220)`: `refA = 102/255 (0.400)` vs `movA = 0.4006`
    - SVG reticle `(960, 540)`: `refA = 64/255 (0.251)` vs `movA = 0.2512`
    - Gradient ramp non-teks `(1500, 800)`: `refA = 220/255 (0.863)` vs `movA = 0.8631`
- **Root Cause `maxNormError = 0.917418` (`0.62%` piksel / `12,858` piksel pada `x: 241..1708, y: 300..823`):**
  Log eksekusi menunjukkan fase `compile` di `executeRenderJob()` mengunduh & menginjeksi `@font-face` **Google Fonts "Inter"** (`Fetched 11 font face(s) for "Inter"`), sedangkan `createCaptureSession` referensi mentah tidak menjalankan `compileForRender` sehingga memakai font fallback sistem. Pergeseran glif teks itulah sumber `0.62%` deviasi terisolasi, bukan kerusakan alpha compositing.

---

## 2. Track 4.1B-T2 — Audio Mixing & Frame-Accurate A/V Sync

- **Script:** [t1-t2-alpha-audio.mjs](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/t1-t2-alpha-audio.mjs)
- **Raw Evidence:** [t2_audio_report.json](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/artifacts/t2/t2_audio_report.json)
- **Fixture:** WAV PCM 48kHz stereo berdurasi **7.0s** (impuls 5ms pada `1.0s`, `3.0s`, `5.0s` + tail hening `5.0s..7.0s`), dipasangkan dengan flash visual `#ffffff` 1-frame pada `F30`, `F90`, `F150` (`30 fps`).

### Hasil Pengukuran (`0.9.84` & `0.9.93`, MP4 & MOV)

| Engine | Format | Codec V / A | Total Duration | `durDeltaMs` (`<=33.33ms`) | `1s / F30` Offset | `3s / F90` Offset | `5s / F150` Offset |
|---|---|---|---|---|---|---|---|
| `0.9.84` | `mp4` | `h264` / `aac` `48kHz` | `7.000000s` (`210f`) | `0 ms` | `0 ms` (`audioPeak 1.000021s`, luma `255` @ F30) | `0 ms` (`3.000021s` @ F90) | `0 ms` (`5.000021s` @ F150) |
| `0.9.84` | `mov` | `prores` / `aac` `48kHz` | `7.000000s` (`210f`) | `0 ms` | `0 ms` (`audioPeak 1.000021s`, luma `255` @ F30) | `0 ms` (`3.000021s` @ F90) | `0 ms` (`5.000021s` @ F150) |
| `0.9.93` | `mp4` | `h264` / `aac` `48kHz` | `7.000000s` (`210f`) | `0 ms` | `0 ms` (`audioPeak 1.000021s`, luma `255` @ F30) | `0 ms` (`3.000021s` @ F90) | `0 ms` (`5.000021s` @ F150) |
| `0.9.93` | `mov` | `prores` / `aac` `48kHz` | `7.000000s` (`210f`) | `0 ms` | `0 ms` (`audioPeak 1.000021s`, luma `255` @ F30) | `0 ms` (`3.000021s` @ F90) | `0 ms` (`5.000021s` @ F150) |

Semua output melewati ambang batas (`avOffsetMs <= 16.67 ms` dan `durDeltaMs <= 33.33 ms`) tanpa drift ataupun AAC framing shift.

---

## 3. Track 4.1B-T3 — Cooperative Cancellation (`AbortSignal`)

- **Harness:** [electron-host/worker.mjs](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/electron-host/worker.mjs), [electron-host/main.cjs](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/electron-host/main.cjs), [t3-t4-isolation.mjs](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/t3-t4-isolation.mjs), [t3c-only-encode.mjs](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/t3c-only-encode.mjs)
- **Raw Evidence:** [t3_cancel_report.json](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/artifacts/t3/t3_cancel_report.json)
- **Kontrak API Teruji:** `executeRenderJob(job, stageDir, outputPath, progressCb, controller.signal)` (`abortSignal` sebagai argumen ke-5; guard internal worker `assertWorkerJobActive(jobId)` di wrapper worker).

| Titik Pembatalan | Stage Terpicu | Hasil Error / Status | `abortToExitMs` | `orphansAfterCancel` | `.hf-transaction` / Output | Worker Sehat Pasca-Cancel |
|---|---|---|---|---|---|---|
| **(a) Awal Pipeline** | `compile` | `RenderCancelledError` (`reason: "aborted"`, `jobStatus: "cancelled"`) | `4 ms` | `0` | `false` / `false` | `true` (`ping` -> `pong`) |
| **(b) Pertengahan Capture** (`>= 60f`) | `capture` | `RenderCancelledError` (`reason: "aborted"`, `jobStatus: "cancelled"`) | `1143 ms` (7 child PIDs terpantau) | `0` | `false` / `false` | `true` |
| **(c-1) Streaming Encode (`workers: 1`, 300f MOV)** | *Timed out @ 90s* | Streaming encode menjalankan `ffmpeg.exe -f image2pipe` **di dalam** `stageCode: "capture"`, sehingga `stageCode: "encode"` terpisah tidak pernah dipancarkan sebelum 90s | N/A | `7` aktif saat timeout -> **0** setelah tree cleanup | `false` / `false` | `true` |
| **(c-2) Discrete Encode (`workers: 2`, 120f MOV)** | `encode` (`120/120f`) | `RenderCancelledError` (`reason: "aborted"`, `jobStatus: "cancelled"`) | `3232 ms` (12 child PIDs terpantau) | `0` | `false` / `false` | `true` |

---

## 4. Track 4.1B-T4 — Electron `45.4.1` `utilityProcess` Isolation & Windows Process-Tree Cleanup

- **Raw Evidence:** [t4_isolation_report.json](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/artifacts/t4/t4_isolation_report.json)

| Skenario | Kondisi Eksekusi & Mekanisme | Exit Worker | Main Alive | Descendants Terpantau (`chrome` / `ffmpeg`) | Orphan Segera Pasca-Event (`Win32_Process`) | Catatan Empiris |
|---|---|---|---|---|---|---|
| **1. Normal Cancellation** | Main -> `MessagePort` `"cancel"` -> `AbortSignal` | Worker tetap hidup | `true` | 7 PIDs (T3b) / 12 PIDs (T3c) | `0` | Worker dapat langsung dipakai job berikutnya. |
| **2a. Worker Crash (`process.abort()`)** | Native abort saat frame >= 4 di `capture` | `code: 134` | `true` | 7 PIDs (`15540, ...`) | `0` | Broken pipe `--remote-debugging-pipe` membuat `chrome-headless-shell` ikut exit saat worker abort. |
| **2b. Force Kill Worker Only (`taskkill /F` tanpa `/T`)** | `taskkill /PID 22088 /F` saat aktif `capture` | `code: 1` | `true` | 7 PIDs (`20748, ...`) | `0` | Sama seperti 2a: pipe terputus men-trigger exit child dalam `<800 ms`. |
| **3. Worker Hang (`while(true){}`)** | Event loop terkunci @ frame 6; Main kirim `"cancel"` + `ping` timeout (`5217 ms`) -> `utilityProcess.kill()` | `code: 0` | `true` | 7 PIDs (`13476, ...`) | `0` | Watchdog Main Process sukses mendeteksi hang & membunuh worker. |
| **4a. `utilityProcess.kill()` Saja** | `child.kill()` saat aktif `capture` (`PID 19756`) | `code: 0` | `true` | 7 PIDs (`11988, ...`) | `0` | Child berbasis pipe ikut mati setelah parent mati. |
| **4b. `utilityProcess.kill()` + Explicit Tree Cleanup (`taskkill /T /F`)** | `taskkill /PID 11808 /T /F` + sweep tracked descendant + `child.kill()` | `code: 1` | `true` | 7 PIDs + 2 sub-parent | `0` | **`taskkill /T /F` mematikan serentak 10 proses** (worker + 2 direct child + 7 grandchild) dalam satu panggilan (`status: 0`). |
| **Recovery Job (Pasca Crash/Kill)** | Spawn worker baru (`PID 13140`), render MP4 2s | `complete` | `true` | Clean exit | `0` | Output valid `h264`, `duration: 2s`, `nb_frames: 60`, `66607` bytes, `wallMs: 7677 ms`. |

> **Implikasi Arsitektural:** Meskipun `--remote-debugging-pipe` pada Puppeteer membantu Chromium keluar ketika parent worker mati, **explicit Windows process-tree cleanup (`taskkill /T /F` / Windows Job Object `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) tetap wajib** karena proses FFmpeg non-streaming pada fase discrete `encode`/`assemble` (yang membaca file disk, bukan stdin pipe) maupun child process non-pipe berpotensi tetap hidup jika worker tewas mendadak di luar skenario pipe capture.

---

## 5. Track 4.1B-T5 — Failure Resilience & API Verification (`0.9.84` vs `0.9.93`)

- **Script:** [t5-failure-resilience.mjs](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/t5-failure-resilience.mjs)
- **Raw Evidence:** [t5_failure_report.json](file:///F:/PROJECT/MF%20Motion%20Gen/spikes/spike-4.1b-producer-isolation/artifacts/t5/t5_failure_report.json)

| Sub-Uji | `0.9.84` | `0.9.93` | Catatan Kritis |
|---|---|---|---|
| **API Exports (`CaptureFailure`, `classifyCaptureFailure`, `isFatalCaptureFailure`, `RenderCancelledError`, `RenderQualityError`)** | Semua `"function"` | Semua `"function"` | Kontrak API identik di kedua versi. |
| **Missing Local `<img>` (`strictness: "strict"`)** | `RenderQualityError` (`outcome: "failed"`, `warnings: [media_load_failed]`) | `RenderQualityError` (`outcome: "failed"`, `warnings: [media_load_failed]`) | **`RenderQualityError` dilempar setelah stage capture/encode selesai** (`jobFailedStage: "Encoding frame 60/60"`), bukan fail-fast sebelum capture. |
| **Missing Local `<img>` (`strictness: "best-effort"`)** | `completed_with_warnings`, MP4 tertulis | `completed_with_warnings`, MP4 tertulis | `warnings` tetap mencatat `media_load_failed`. |
| **Offline/Missing Font (`executeRenderJob` In-Process Default)** | `outcome: "completed"`, `warnings: []` | `outcome: "completed"`, `warnings: []` | Confirmed: public `RenderConfig` tidak mengekspos `failClosedFontFetch`; fallback diam-diam ke font sistem. |
| **Offline/Missing Font (`HOST_SIDE_PREFLIGHT_WATCHDOG` MF Motion Gen)** | `blockedBeforeRender: true` | `blockedBeforeRender: true` | Guard host-side wajib dijalankan sebelum render agar URL eksternal `@import`/`<link>` tidak lolos diam-diam. |
| **`maxRenderMs: 500` Budget Exceeded** | `RenderTooSlowError` @ `1436 ms` (`capture_calibration`) | `RenderTooSlowError` @ `3143 ms` (`capture_calibration`) | Producer otomatis menghitung ETA saat kalibrasi & gagal cepat sebelum menghabiskan waktu render penuh. |

---

## 6. Klasifikasi Blocker vs Non-Blocker / Known Limitations

1. **Blocker:** **TIDAK ADA BLOCKER ARSITEKTURAL.** Electron `utilityProcess` + `@hyperframes/producer@0.9.93` + `chrome-headless-shell@158.0.8127.36` layak lanjut ke implementasi Studio v2.
2. **Non-Blocker / Known Limitations (Wajib Dibawa ke Implementasi):**
   - **T1 Reference vs Compiled Font Behavior:** Reference Chromium capture mentah tanpa `compileForRender` tidak menginjeksi Google Fonts `Inter`, sedangkan Producer menginjeksi font saat kompilasi (`0.62%` deviasi glif teks). Preview dan export di aplikasi harus berbagi asset/font policy yang konsisten & offline-first.
   - **T1 Bit Depth Proof Ceiling:** Verifikasi alpha membuktikan fidelitas terhadap sumber 8-bit PNG (`withinHalf8BitQuantPct = 98.792%`), bukan >8-bit source fidelity.
   - **T3 Streaming vs Discrete Encode Stage:** Pada `workers: 1`, `ffmpeg` berjalan paralel dalam `stageCode: "capture"`, sehingga progress listener cancellation harus memicu `AbortSignal` tanpa bergantung pada transisi nama stage `"encode"`.
   - **T5 Missing Asset Fail-Slow & Silent Font Fallback:** `strictness: "strict"` memblokir *setelah* encode selesai, dan `executeRenderJob` tidak mengekspos `failClosedFontFetch`. MF Motion Gen **wajib** memasang `HOST_SIDE_PREFLIGHT_WATCHDOG` sebelum memanggil Producer.
   - **Windows Sandbox Note (Test Harness):** `electron.exe` dan `chrome-headless-shell.exe` membutuhkan privilege pembuatan child Chromium proses di luar job sandbox terbatas (`2147483651` saat dijalankan di terminal sandbox Agent, berjalan normal pada runtime Windows biasa).
   - **OS Process Check Akhir:** `RESIDUAL_COUNT=0` (nol proses `chrome-headless-shell.exe` / `ffmpeg.exe` tersisa).

---

## 7. Rekomendasi Next Step Tercepat

1. **Tutup Milestone Evaluasi & Lock Keputusan ADR-004 / ADR-005 / ADR-006:** Tetapkan `@hyperframes/engine@0.9.93` + `@hyperframes/producer@0.9.93` di balik internal adapter `MF Motion Gen` dengan `chrome-headless-shell@158.0.8127.36` dan Electron `45.4.1` `utilityProcess` + Windows Job Object / `taskkill /T /F` watchdog.
2. **Mulai Fase Implementasi Inti (M1 App Skeleton):** Bangun:
   - `Host-Side Preflight Validator` (aset lokal + offline font block + CSP/static check sebelum render),
   - `RenderWorkerHost` berbasis Electron `utilityProcess` + `MessageChannelMain` + heartbeat watchdog + tree killer,
   - `HyperFramesProducerAdapter` (membungkus `executeRenderJob` 5-argumen + `assertWorkerJobActive`).
