# Sprint 10A — Remaining Offline Regression Suite Verification Report

**Tanggal Eksekusi:** 2026-12-04  
**Scope:** Menjalankan seluruh 13 E2E regression suite Sprint 1–9 yang masih berstatus `NOT RUN` pasca-implementasi Worker Isolation (`worker-src 'none'`).  
**Baseline Runtime:** `electron@45.4.1`, `@hyperframes/engine@0.9.93`, `@hyperframes/producer@0.9.93`, `chrome-headless-shell@158.0.8127.36`.

---

## 1. Ringkasan Hasil

- **Hasil akhir seluruh 13 suite target (eksekusi terbaru):** **`13 / 13 PASS`** (`0 FAIL`, `0 NOT RUN`, `0 BLOCKED`).
- **Catatan transparansi eksekusi awal:** Pada percobaan pertama di rentang `11:30–11:50`, terdeteksi instansi `npm start` (`PID 8480 -> node scripts/start-electron.mjs PID 90980 -> electron.exe PID 14756 -> utility PID 62684`) berjalan bersamaan di host yang sama dengan mengunci `C:\Users\User\AppData\Roaming\Electron` (`Unable to move the cache: Access is denied. (0x5)`, `Gpu Cache Creation failed: -2`) dan meluncurkan >20 proses render `chrome-headless-shell.exe`/`ffmpeg.exe` 4K60. Hal itu memicu kegagalan awal pada 3 suite (`sprint3`, `sprint5`, `sprint6d`). Setelah burst render eksternal `PID 62684` selesai, ketiga suite tersebut dijalankan ulang dengan command standar tanpa mengubah kode/test/konfigurasi dan **ketiganya lulus (`exit code 0`)**.
- **Indikasi regresi akibat Worker Isolation (`worker-src 'none'`):** **Tidak ditemukan (`0` regresi fungsional).** Seluruh alur Preview `mf-asset://`, paste HTML, import folder/ZIP/`.mfproj`, static analyzer, parity Preview vs Export (MP4 & ProRes MOV), UI scaling 4K, dan batch queue 23/100 bekerja normal.

---

## 2. Matriks 13 Test Suite

| # | Test ID | Command Aktual (`package.json` / Runner) | Status Akhir | Exit Code | Durasi (±s) | Ringkasan Hasil & Catatan Run Awal | Log Ref |
|---|---|---|---|---:|---:|---|---|
| 1 | `sprint1` | `npm run test:e2e` (`sprint1`) | **`PASS`** | `0` | ~64 | 5/5 skenario lulus (`e2eSmokeRender`, fail-fast preflight, cancel, crash cleanup/recovery, watchdog); `finalResidualMediaProcesses: 0`. | `task-10323.log` |
| 2 | `sprint3` | `npm run test:e2e:sprint3` | **`PASS`** | `0` | ~50 | Re-run (`task-10417`) lulus 4/4 skenario (5 panel, unknown FPS guard, rational FPS seek, MP4+MOV ProRes). *(Run awal `task-10328` gagal saat burst CPU/cache `11:31–11:34`: `ERR_FAILED (-2)` & `'-' !== 'Working Copy'`).* | `task-10417.log` (`task-10328.log`) |
| 3 | `sprint5` | `npm run test:e2e:sprint5` | **`PASS`** | `0` | ~19 | Re-run (`task-10422`) lulus 2/2 skenario (analyzer, inspect, cancel/apply diff, seek, export 30 frames, no-auto-fix). *(Run awal `task-10334` gagal `WorkerWatchdogTimeoutError` 16151ms > 15000ms saat burst `PID 62684`).* | `task-10422.log` (`task-10334.log`) |
| 4 | `sprint6c` | `npm run test:e2e:sprint6c` | **`PASS`** | `0` | ~53 | 3/3 skenario lulus (memory telemetry, log inspector & export JSON, queue lifecycle & listener disposal). | `task-10368.log` |
| 5 | `sprint6d` | `npm run test:e2e:sprint6d` | **`PASS`** | `0` | ~93 | Re-run (`task-10427`) lulus penuh: `mp4Gate: PASS`, `proresGate: PASS`, `alphaPassed: true`, `backwardSeek: VISUAL_EQUIVALENT_NO_STATE_DRIFT`, deterministik bit-identical, `benchmark1080p30: 7858ms`, `benchmark4KStatus: SKIPPED_BY_DEFAULT`, `residualProcesses: 0`. *(Run awal `task-10373` terkena false-positive `residualAfter 22 !== 0` dari proses 4K60 eksternal `PID 62684`).* | `task-10427.log` (`task-10373.log`) |
| 6 | `sprint7` | `npm run test:e2e:sprint7` | **`PASS`** | `0` | ~61 | `SPRINT_7_PROJECT_PERSISTENCE_PASS` (Step 1–6 lulus). | `task-10381.log` |
| 7 | `outputdir` | `npm run test:e2e:outputdir` | **`PASS`** | `0` | ~30 | `OUTPUT_DIR_PICKER_E2E_ALL_10_PASSED`. | `task-10387.log` |
| 8 | `stabilization` | `npm run test:e2e:stabilization` | **`PASS`** | `0` | ~67 | 4K `3840x2160` preview scaling & export, render log lifecycle, worker watchdog & recovery lulus; `residualProcesses: 0`. | `task-10392.log` |
| 9 | `largefolder` | `npm run test:e2e:largefolder` | **`PASS`** | `0` | ~21 | `LARGE_FOLDER_E2E_VERIFIED` (`252` discovered, `9` ignored dir, `5` staged). | `task-10397.log` |
| 10 | `batch23` | `npm run test:e2e:batch23` | **`PASS`** | `0` | ~106 | `BATCH_23_E2E_VERIFIED` (`completed23: 23`, `batchCancelCancelledCount: 23`). | `task-10402.log` |
| 11 | `batch100` | `npm run test:e2e:batch100` | **`PASS`** | `0` | ~31 | `PROJECT_AND_BATCH_100_E2E_VERIFIED` (`100` limit, reject `101`, `batch100Completed: 100`). | `task-10407.log` |
| 12 | `dyncap` | `npm run test:e2e:dyncap` | **`PASS`** | `0` | ~27 | `DYNAMIC_QUEUE_CAPACITY_E2E_VERIFIED` (tier 16, 24, 32, 48). | `task-10412.log` |
| 13 | `dropdown` | `npm run test:e2e:dropdown` | **`PASS`** | `0` | ~30 | `DROPDOWN_OVERLAY_E2E_VERIFIED` (`allHitTestsPassed: true`). | `task-10363.log` |

---

## 3. Root Cause Kegagalan Awal & Temuan Infrastruktur Test
Observasi proses OS (`Get-CimInstance Win32_Process`, `task-10343`) membuktikan:
1. **`scripts/run-electron-e2e.mjs` tidak mengisolasi `userData`:** seluruh run E2E memakai `C:\Users\User\AppData\Roaming\Electron` default, berbenturan lock dengan instansi `npm start` (`PID 14756`) yang aktif sejak `11:30:20` (`Unable to move the cache: Access is denied. (0x5)` & `Gpu Cache Creation failed: -2`).
2. **Kontensi CPU/GPU berat oleh render eksternal `PID 62684` (utility worker `PID 14756`):** saat burst >20 `chrome-headless-shell.exe` + `ffmpeg.exe` berlangsung (`11:31–11:44` & `11:48–11:50`):
   - `sprint3` (`task-10328`) terhambat ~3 menit saat start dan gagal `studio:loadPastedHtml` (`ERR_FAILED (-2)`) -> UI menampilkan `'-'` saat `sleep(450)` berakhir.
   - `sprint5` (`task-10334`) terhambat ~3,5 menit lalu `RenderWorker` melewati batas `15000ms` heartbeat (`16151ms` di `worker_ready`).
   - `sprint6d` (`task-10373`) menyelesaikan parity dan benchmark 1080p30, namun `residualAfter` (`line 985-1000`) menyapu seluruh `chrome-headless-shell.exe`/`ffmpeg.exe` di OS yang tidak ada di `baselineProcs`, sehingga 22 child milik `ParentProcessId: 62684` (job 4K60 eksternal `--window-size=3840,2160`) tercatat sebagai leak palsu.

---

## 4. Gap yang Masih Tersisa & Rekomendasi ke PO
1. **`sprint6d` 4K30/4K60 throughput benchmark:** pada command default (`npm run test:e2e:sprint6d`), `benchmark4KStatus` adalah `SKIPPED_BY_DEFAULT` (opt-in `MF_RUN_4K_BENCHMARK=1`; video 4K sendiri teruji di `stabilization`).
2. **Rekomendasi `§25 #3.d`:** Seluruh 13 suite offline tambahan telah dieksekusi dan **`PASS`** (melengkapi `100/100` unit test + `e2e04`, `sprint2`, `sprint4`, `sprint8`, `sprint9`, & `candidateDPreviewHardening`). **`§25 #3.d` layak direkomendasikan naik dari `PARTIALLY VERIFIED` menjadi `PASS`** oleh PO *(dengan catatan eksplisit bahwa benchmark 4K30/4K60 bersifat opt-in `SKIPPED_BY_DEFAULT`)*.
3. **Verdict Keseluruhan:** Tetap **`CONDITIONAL PASS`** (tidak dinaikkan sepihak; menunggu review & sign-off PO serta penilaian terpisah atas `ISO-RED-01..03` `INCONCLUSIVE`).
4. **Rekomendasi Perbaikan Test Harness (untuk task terpisah bila diotorisasi PO):**
   - Isolasi `app.setPath("userData", ...)` per-run di `src/main/index.ts` (saat `MF_E2E_SCRIPT` aktif) atau via argumen di `scripts/run-electron-e2e.mjs`.
   - Scope-filter pengecekan proses residual di `sprint6WorkstreamDParityAndBenchmark.mjs` agar memeriksa pohon proses/tag staging uji, bukan seluruh proses `ffmpeg`/`chrome-headless-shell` eksternal di OS.
