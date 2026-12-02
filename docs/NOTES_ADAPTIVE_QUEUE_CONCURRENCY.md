# Catatan Teknis: Kebijakan Kapasitas Antrean & Concurrency Adaptif (Sprint 1–9)

## 1. Pemisahan Tiga Konsep Utama

1. **Queue Capacity (`DEFAULT_MAX_RENDER_QUEUE_CAPACITY = 16`):**
   - Menentukan batas jumlah pekerjaan (`active + pending`) yang ditahan bersamaan di `RenderQueueManager`.
   - Tujuannya menjaga komitmen memori, direktori stage sementara (`export-stage`), dan siklus IPC/log tetap terikat.
   - **Bukan** batas jumlah komposisi dalam sebuah project (`MAX_COMPOSITIONS_PER_PROJECT = 100`) maupun batas batch yang dapat diproses pengguna.

2. **Render Concurrency (`1` worker aktif pada satu waktu):**
   - `RenderQueueManager` mengeksekusi pekerjaan secara sekuensial FIFO (`concurrentWorkers <= 1`) demi menjaga determinisme waktu frame, penggunaan RAM/CPU Chromium headless + FFmpeg encode yang stabil pada sistem Windows desktop, serta isolasi kegagalan per job.
   - Menaikkan *queue capacity* saja (> 16) tidak mempercepat encoding ketika *render concurrency* tetap `1`.

3. **Batch Orchestration (`BatchRenderOrchestrator`):**
   - Mengelola hingga `100`+ komposisi dengan menahan daftar sisa pekerjaan di buffer Main Process (`waiting_submission`), lalu secara otomatis mengirimkannya bertahap ke `RenderQueueManager` tepat ketika kapasitas slot `< 16` terbuka.

## 2. Evaluasi Kemungkinan Adaptive Concurrency di Masa Mendatang

Adaptive concurrency (`worker >= 2` secara paralel untuk komposisi independen) berpotensi mempercepat batch multi-komposisi berdurasi panjang pada workstation multi-core dengan RAM besar, tetapi memiliki risiko nyata pada Sprint 1–9:
- Setiap worker paralel membuka proses terpisah berisi Chromium headless + FFmpeg muxer/encoder (~300–700 MB RSS per worker + puncak GPU/VRAM WebGL untuk Three.js/PixiJS).
- Contention I/O disk pada `%TEMP%\mf-motion-gen\export-stage` dan CPU throttling dapat memicu frame drop atau watchdog timeout (`hangTimeoutMs` / `captureStallTimeoutMs`) jika tidak dibatasi secara ketat oleh profil hardware.

### Syarat Sebelum Mengimplementasikan Adaptive Concurrency (Di Luar Scope Sprint 1–9)
1. Penambahan profiler hardware & telemetri tervalidasi (`cpuCores`, `freeSystemMemoryMB`, puncak RSS worker aktual, dan deteksi GPU/WebGL adapter).
2. Kebijakan batas aman opt-in berbasis profil (mis. `maxWorkers = min(2, floor(freeMemMB / 2048), floor(cpuCores / 4))`), dengan fallback otomatis ke `1` jika terjadi OOM/watchdog pressure.
3. Benchmark perbandingan `concurrency=1` vs `concurrency=2` terhadap kualitas visual/parity dan stabilitas termal pada fixture DOM, WebGL Three.js, PixiJS, serta 4K60 sebelum diaktifkan untuk produksi.

**Keputusan Sprint 1–9:** Tetapkan `DEFAULT_MAX_RENDER_QUEUE_CAPACITY = 16`, pertahankan `render concurrency = 1`, dan gunakan `BatchRenderOrchestrator` untuk batch hingga 100 komposisi.
