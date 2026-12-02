# MF MOTION GEN 2.0 — Queue Capacity Investigation & Dynamic Capacity Design

**Status:** Read-Only Architecture Investigation & Design (Belum Diimplementasikan)  
**Scope:** Stabilisasi Sprint 1–9 (RenderQueueManager & BatchRenderOrchestrator)  
**Concurrency Policy:** Sequential Rendering (`render concurrency = 1`, FIFO)

---

## 1. Executive Summary

Investigasi audit kode sumber dan benchmark eksperimental membandingkan kapasitas antrean `16`, `32`, `64`, dan `100` pada `RenderQueueManager` + `BatchRenderOrchestrator` menghasilkan kesimpulan utama sebagai berikut:

1. **Apakah batas tepat `16` wajib secara teknis? Tidak mutlak pada angka 16 — namun *bounded queue capacity* tetap wajib ada.**
   Karena rendering berjalan secara sekuensial (`concurrency = 1`), job yang masih berstatus `queued` **tidak** menyalakan Chromium headless, **tidak** menyalakan FFmpeg, dan **tidak** menyalin direktori `export-stage` ke `%TEMP%`. Namun, tanpa batas atas yang sehat pada `RenderQueueManager`, sistem berisiko mengalami pengusiran paksa (*premature eviction*) di `RenderLogStore` dan lonjakan serialisasi IPC/DOM `O(K^2)`.
2. **Temuan Kritis dari Audit & Benchmark (`DEFAULT_MAX_RETAINED_JOB_LOGS = 50`):**
   `RenderLogStore` membatasi retensi in-memory maksimal `50` job (`DEFAULT_MAX_RETAINED_JOB_LOGS = 50`). Ketika kapasitas antrean diuji pada **`64`** dan **`100`** dalam benchmark aktual, masing-masing **`14` dan `50` log job aktif/queued ter-evict seketika saat initial fill** bahkan sebelum job #1 selesai dirender!
3. **Menikkan kapasitas antrean > 16 tidak mempercepat waktu render selama `concurrency = 1`.**
   Sebaliknya, pada uji 100 job cepat di Node.js, menaikkan kapasitas `16 -> 100` menaikkan waktu *initial submit* dari `56.96 ms` menjadi `302.71 ms` (+431%), menaikkan total item snapshot yang diserialisasi dari `14,800` menjadi `22,451` (+51.7%), dan meningkatkan total durasi eksekusi dari `1,201.74 ms` menjadi `1,788.74 ms` (+48.8%) akibat overhead `getSnapshot().items` + broadcast IPC/DOM yang berulang.
4. **Rekomendasi Arsitektur Terbaik (Jika PO Memilih Dynamic Queue Capacity / Opsi B):**
   - **Startup Adaptive Tiered Capacity** dengan safe bounds **`[min = 16, default/fallback = 16, max = 48]`** berbasis Total RAM & Available Free RAM saat aplikasi mulai (`os.totalmem()` dan `os.freemem()`), dikombinasikan dengan **event coalescing saat initial batch fill** bila kapasitas > 16.
   - Angka batas atas `48` menjaga `active + queued < DEFAULT_MAX_RETAINED_JOB_LOGS (50)` secara struktural. Jika PO menginginkan batas atas `64`, wajib sekaligus menaikkan `RenderLogStore.maxRetainedJobs` (misal `>= max(50, capacity * 2)`).
   - **Runtime Adaptive tidak direkomendasikan** untuk antrean ber-concurrency 1 karena fluktuasi RAM oleh proses Chromium/FFmpeg akan memicu osilasi batas antrean tanpa keuntungan throughput apa pun.

---

## 2. Current Architecture Audit

Seluruh jalur yang terlibat telah diperiksa langsung pada implementasi aktual:

| Komponen | Lokasi File Aktual | Peran & Batasan Saat Ini |
| --- | --- | --- |
| Queue Manager | `src/main/render/renderQueueManager.ts` | `DEFAULT_MAX_RENDER_QUEUE_CAPACITY = 16`, `MAX_ALLOWED_RENDER_QUEUE_CAPACITY = 100`, `MAX_QUEUE_HISTORY_ITEMS = 50`. Mengeksekusi FIFO `concurrentWorkers <= 1`. |
| Batch Orchestrator | `src/main/render/batchRenderOrchestrator.ts` | Menyimpan buffer `pendingSubmissions` (`waiting_submission`), mengisi `RenderQueueManager` bertahap via `drainAvailableSlots()` sesuai `maxQueueCapacity - (active + queued)`. |
| Shared Contracts | `src/shared/renderContracts.ts` | Mendefinisikan `RenderQueueSnapshot.maxCapacity` & `BatchRenderStateSnapshot.maxQueueCapacity`. *(Catatan audit: file `src/main/render/renderContracts.ts` tidak ada di repo; kontrak berada di `src/shared/renderContracts.ts`.)* |
| Main IPC & Lifecycle | `src/main/ipc/studioIpcHandler.ts` | Membuat `RenderQueueManager` & `BatchRenderOrchestrator`; menyinkronkan `onQueueChanged`, `onJobCompleted`, `onBatchChanged` -> `workspaceManager.syncQueueSnapshot` + `emitWorkspaceUpdated()`. |
| Render Worker Host | `src/main/render/renderWorkerHost.ts` & `src/worker/adapters/hyperFramesProducerAdapter.ts` | Hanya mem-spawn `utilityProcess`, `chrome-headless-shell`, `ffmpeg`, dan menyalin file ke `export-stage` untuk **`1` job aktif** pada satu waktu. |
| Render Log Store | `src/main/logging/renderLogStore.ts` | `DEFAULT_MAX_RETAINED_JOB_LOGS = 50`, `DEFAULT_MAX_LOG_ENTRIES_PER_JOB = 200`, `DEFAULT_MAX_STDERR_CHARS = 4000`. |
| Runtime Telemetry | `src/main/telemetry/runtimeTelemetryService.ts` | Memantau proses Electron via `app.getAppMetrics()` (`workingSetSize`, `peakWorkingSetSize`, `privateBytes`, `percentCPUUsage`). Saat ini **belum** membaca RAM sistem global (`os.totalmem`/`os.freemem`). |
| Renderer UI & Strings | `src/renderer/studioApp.ts`, `src/renderer/index.html`, `src/shared/uiStrings.ts` | `studioApp.ts` sudah dinamis memakai `snapshot.maxCapacity` & `batchState.maxQueueCapacity`. `index.html` masih memuat teks statis awal `0/16`, `uiStrings.ts` memakai default parameter `cap = 16`. |
| Unit & E2E Tests | `tests/unit/renderQueueManager.test.mjs`, `batchRenderOrchestrator.test.mjs`, `multiCompositionWorkspace.test.mjs`, `tests/e2e/batch23CompositionsVerification.mjs`, `projectAndBatch100Verification.mjs` | E2E `batch23` dan `batch100` melakukan assert eksplisit `<= 16` / `=== 16`. Unit test `multiCompositionWorkspace.test.mjs` menggunakan stub `maxCapacity: 16`. |

### Daftar Titik yang Mengasumsikan Kapasitas Tetap 16
1. `src/main/render/renderQueueManager.ts:19` — `DEFAULT_MAX_RENDER_QUEUE_CAPACITY = 16` (dipakai langsung di `studioIpcHandler.ts` saat menginstansiasi `new RenderQueueManager`).
2. `src/renderer/index.html:773` & `795` — teks HTML awal sebelum IPC hydrate: `"Antrean Aktif: 0/16 slot"` dan `"Antrean Aktif (0/16)"`.
3. `src/shared/uiStrings.ts:480` — default parameter `cap = 16` pada `countsLine(...)`.
4. `tests/unit/batchRenderOrchestrator.test.mjs:114` — `opts.maxQueueCapacity ?? 16`.
5. `tests/e2e/batch23CompositionsVerification.mjs:138, 160` & `tests/e2e/projectAndBatch100Verification.mjs:276, 300` — assertion `occupied <= 16` dan `peakQueueDepth === 16`.

---

## 3. Fungsi Aktual Queue Capacity 16

Menjawab pertanyaan investigasi #1–#5 di PO mandate:

1. **Apa fungsi aktual batas 16 saat ini?**
   - Mencegah antrean internal (`activeEntry + pendingQueue`) membesar tanpa batas akibat klik berulang (`+ Queue`) atau batch langsung sebelum era `BatchRenderOrchestrator`.
   - Membatasi ukuran payload `RenderQueueSnapshot.items` pada setiap IPC `studio:eventQueueUpdated` dan rebuild DOM `#listRenderQueue` di renderer.
   - Secara tidak langsung menjaga jumlah job `queued + active` tetap jauh di bawah `DEFAULT_MAX_RETAINED_JOB_LOGS = 50` pada `RenderLogStore`.
2. **Apa yang terjadi jika kapasitas dinaikkan menjadi 32, 64, 100, atau lebih?**
   - **Pada `32`:** masih berada di bawah batas retensi `RenderLogStore = 50` (selama riwayat terminal < 18), konsumsi heap hanya naik ~3 MB untuk metadata, namun jumlah item yang diserialisasi saat `enqueue` awal naik ~19% (`14,800 -> 17,656`).
   - **Pada `64` dan `100`:** `DEFAULT_MAX_RETAINED_JOB_LOGS = 50` **terlampaui**. Job ke-51 dan seterusnya mengusir log job #1..#(K-50) padahal job tersebut masih `queued`/`rendering`! Selain itu, UI `#listRenderQueue` dan `eventQueueUpdated` membangun hingga `100 + 50 = 150` objek kartu pada setiap event.
3. **Apakah `BatchRenderOrchestrator` sudah cukup sebagai mekanisme backpressure utama?**
   - **Ya untuk pengelompokan batch besar (17..100+ komposisi).** `BatchRenderOrchestrator` menahan sisa job di `pendingSubmissions` (`waiting_submission`) sambil menjaga `RenderQueueManager` tetap ramping dan responsif.
   - Namun `BatchRenderOrchestrator` **tidak menggantikan** kebutuhan *upper bound* di `RenderQueueManager`, karena user masih bisa memanggil `+ Queue` secara individual dan `RenderQueueManager` tetap menjadi penjaga batas memori/log/UI.

---

## 4. Resource Consumption Analysis

### A. Pemisahan Resource yang Relevan vs Tidak Relevan
| Kategori Resource | Relevan untuk Queue Capacity? | Relevan untuk Render Concurrency? | Keterangan Implementasi Aktual |
| --- | --- | --- | --- |
| **V8 Heap / Metadata per Queued Job** | **Ya (Kecil: ~35–85 KB/job)** | Tidak dominan | Menyimpan `InternalQueueEntry`, `RenderJobRequest` (termasuk snapshot `initialAssetMetrics`), `Promise`, dan `RenderLogStore` (`job_created` + `job_enqueued`). |
| **IPC & DOM Rebuild Bandwidth (`O(K^2)` saat initial burst)** | **Ya (Signifikan saat K besar tanpa coalescing)** | Tidak | Setiap `enqueue()` memicu `onQueueChanged` + `emitBatchChanged` + `emitWorkspaceUpdated` + rebuild `#listRenderQueue`. |
| **Log Store Retention Ceiling (`50`)** | **Ya (Kritis)** | Tidak | `DEFAULT_MAX_RETAINED_JOB_LOGS = 50` meng-evict entry tertua walaupun masih `"queued"` jika antrean > 50! |
| **Available & Total Physical RAM (`os.freemem`, `os.totalmem`)** | **Ya (Moderat, batas pengaman)** | Ya (Sangat tinggi) | Dipakai untuk memastikan host punya ruang aman (Chromium + Electron + metadata) pada mesin ber-RAM 4–8 GB vs >= 16–32 GB. |
| **CPU Core Count (`os.cpus().length`)** | **Tidak** | Ya (Untuk concurrency >= 2 di masa depan) | Menambah antrean metadata FIFO tidak memakai CPU core paralel ketika `render concurrency = 1`. |
| **Disk `%TEMP%\export-stage`, GPU/VRAM, Chromium/FFmpeg RSS** | **Tidak** | **Ya (Kritis saat active)** | Worker hanya melakukan staging & spawn Chromium/FFmpeg untuk `1` job aktif pada satu waktu. |

---

## 5. Benchmark Results & Follow-up Plan

### A. Hasil Benchmark yang Benar-Benar Dijalankan (Empiris)
*Lingkungan uji aktual:* Mesin PO (`win32 x64`, Total Physical RAM `13.9 GB`, Free RAM saat pengujian `3.7 GB`, `12` logical CPUs). Skrip benchmark dijalankan di luar repo terhadap modul terkompilasi aktual (`dist/main/render/renderQueueManager.js`, `dist/main/render/batchRenderOrchestrator.js`, `dist/main/logging/renderLogStore.js`) dengan stub runner `1 ms` untuk 100 job agar mengisolasi murni overhead queue/orchestrator/log/serialisasi:

| Queue Capacity (`K`) | Initial Submit Time (ms) | Total Wall Time 100 Jobs (ms) | Queue Items Serialized (`getSnapshot`) | Total JSON Queue Payload | Total Batch Payload | Peak Heap Delta | Active/Queued Logs Evicted Saat Initial Fill |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **16** | `56.96 ms` | `1,201.74 ms` | `14,800` items | `10.85 MB` | `8.56 MB` | `+4.98 MB` | **`0` (Aman)** |
| **32** | `100.75 ms` | `1,282.63 ms` | `17,656` items | `12.26 MB` | `8.52 MB` | `+8.26 MB` | **`0` (Aman)** |
| **64** | `198.88 ms` | `1,585.85 ms` | `21,155` items | `13.85 MB` | `8.46 MB` | `+8.17 MB` | **`14` logs hilang!** |
| **100** | `302.71 ms` | `1,788.74 ms` | `22,451` items | `14.41 MB` | `8.42 MB` | `+8.52 MB` | **`50` logs hilang!** |

### B. Estimasi Berdasarkan Inspeksi Kode (Belum Diukur dengan Electron Renderer DOM)
- Dalam aplikasi Electron lengkap (`studioIpcHandler.ts` + `studioApp.ts`), setiap event `onQueueChanged` turut memicu `workspaceManager.syncQueueSnapshot()`, `emitWorkspaceUpdated()`, dan rebuild DOM `#listCompositions` + `#listRenderQueue` (`renderQueueItemsList()`).
- Tanpa coalescing pada `drainAvailableSlots()`, menaikkan kapasitas ke `K = 100` akan memicu `100` kali `renderQueueItemsList()` berturut-turut saat klik `Masukkan Semua ke Queue` (berpotensi membuat UI stutter `~0.5–1.5 detik` di proyek 100 komposisi), sedangkan `K = 16..32` menjaga burst tetap sangat ringan.

### C. Benchmark Plan Tambahan (Sebelum Implementasi Penuh di Electron)
Jika PO menyetujui implementasi:
1. Benchmark Electron nyata (UI `BrowserWindow` + `studioIpcHandler` + `studioApp`) untuk batch 100 komposisi pada kapasitas `16`, `24`, `32`, dan `48` (dengan dan tanpa batch coalescing) untuk mengukur `frameDropMs` pada UI renderer dan total waktu klik -> ready.
2. Pengujian simulasi low-memory (`freeRamGB < 2 GB`) menggunakan injector metric untuk memverifikasi fallback ke `16`.

---

## 6. Perbandingan Static vs Startup Adaptive vs Runtime Adaptive

| Kriteria | Static Bounded (`16` atau `32`) | Startup Adaptive (Direkomendasikan untuk Opsi B) | Runtime Adaptive |
| --- | --- | --- | --- |
| **Determinisme UI & UAT** | Sangat tinggi (selalu sama) | Tinggi (tetap konstan sepanjang sesi) | Rendah (kapasitas berubah-ubah di tengah sesi) |
| **Kompleksitas State** | Paling sederhana | Rendah (dihitung sekali saat app startup) | Tinggi (perlu hysteresis, cooldown, soft-cap handling saat antrean sudah terisi > newCap) |
| **Stabilitas Terhadap Spike Chromium** | Kebal | Kebal terhadap lonjakan sesaat saat render | Rentan berosilasi akibat `os.freemem()` turun saat worker Chromium/FFmpeg berjalan |
| **Keuntungan Kecepatan Render (`concurrency=1`)** | Sama | Sama | Sama (tidak mempercepat encode) |
| **Penyesuaian Spesifikasi PC** | Tidak | Ya (PC 8 GB vs 16 GB vs 32+ GB mendapat buffer antrean proporsional) | Ya, tetapi manfaat semu karena item `queued` tidak memakan VRAM/CPU |

**Rekomendasi Arsitektur:** **Startup Adaptive** sudah sepenuhnya mencukupi bila PO menginginkan Dynamic Queue Capacity (Opsi B). **Runtime Adaptive tidak direkomendasikan** untuk `render concurrency = 1`.  
*(Catatan penanganan jika di masa depan Runtime Adaptive tetap diminta saat multi-worker concurrency aktif: perubahan turun harus bersifat `soft cap` — job aktif dan job yang sudah masuk `pendingQueue` dibiarkan mengalir FIFO sampai slot turun di bawah kapasitas baru, sementara `BatchRenderOrchestrator` hanya menahan `pendingSubmissions` baru sampai `active + queued < newCap`.)*

---

## 7. Rekomendasi Formula Dynamic Capacity (Startup Adaptive)

Formula hanya memakai metrik yang terbukti relevan terhadap memori host (`os.totalmem()` dan `os.freemem()` — tersedia lintas Windows, macOS, dan Linux tanpa modul native tambahan), dan **sengaja tidak** menggunakan `os.cpus().length` karena `render concurrency = 1`:

```ts
export interface QueueCapacityInputs {
  totalPhysicalMemBytes: number;
  freePhysicalMemBytes: number;
}

export interface ComputedQueueCapacity {
  capacity: number;
  source: "startup_adaptive" | "fallback_default";
  reason: string;
}
```

Aturan penentuan berjenjang (*deterministic tiered clamp*):
1. Validasi metric: jika `!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes) || freeBytes < 0`, kembalikan `{ capacity: 16, source: "fallback_default", reason: "os_memory_unavailable" }`.
2. Konversi: `totalGB = totalBytes / (1024 ** 3)`, `freeGB = freeBytes / (1024 ** 3)`.
3. Tekanan memori tinggi saat startup (`freeGB < 2.0` atau `totalGB < 8.0`): kembalikan `16`.
4. PC menengah (`8.0 <= totalGB < 16.0`):
   - Jika `freeGB >= 4.0`: **`24`** (aman, atau `32` bila `freeGB >= 6.0`).
   - Jika `2.0 <= freeGB < 4.0` (contoh mesin uji PO saat ini: `13.9 GB` total, `3.7 GB` free): **`24`** (aman tanpa menekan RAM bebas).
5. PC tinggi (`16.0 <= totalGB < 32.0` dan `freeGB >= 4.0`): **`32`**.
6. Workstation (`totalGB >= 32.0` dan `freeGB >= 8.0`): **`48`**.

---

## 8. Safe Bounds dan Fallback Strategy

| Batas | Nilai Usulan | Alasan Teknis |
| --- | ---: | --- |
| **Minimum Capacity** | **`16`** | Sudah teruji stabil di seluruh Sprint 1–9 dan menjaga buffer tetap memadai bahkan di mesin 4–8 GB RAM. |
| **Default / Fallback Capacity** | **`16`** | Nilai konservatif jika API metric OS gagal, nilai tidak valid (`NaN`, `<= 0`), atau host dalam tekanan memori (`free < 2 GB`). |
| **Maximum Safe Capacity** | **`48`** | Tetap berada di bawah `DEFAULT_MAX_RETAINED_JOB_LOGS = 50` dengan menyisakan margin untuk job berjalan/selesai tanpa pernah menyebabkan *premature log eviction*! *(Bisa dinaikkan ke `64` hanya jika `DEFAULT_MAX_RETAINED_JOB_LOGS` ikut dinaikkan.)* |
| **Lock Saat Queue Aktif** | **Immutable per app session (Startup)** | Menghindari race condition atau kebingungan perubahan kapasitas di tengah eksekusi batch. |

---

## 9. Dampak Terhadap BatchRenderOrchestrator

1. **`BatchRenderOrchestrator` secara arsitektur sudah siap dinamis:** `drainAvailableSlots()` membaca `this.queueManager.maxQueueCapacity` secara dinamis, **bukan** konstanta `16`.
2. **Yang perlu diperhalus jika kapasitas >= 24/32/48:**
   - **Batch IPC Coalescing saat Initial Fill (`drainAvailableSlots`):** Saat memasukkan 24–48 item sekaligus ke `RenderQueueManager`, tunda pemancaran `onBatchChanged` / `emitWorkspaceUpdated` hingga satu siklus `drainAvailableSlots()` selesai agar tidak memancarkan 32–48 event redundant dalam 100 ms.
   - **Koordinasi `RenderLogStore`:** Pastikan `logStore.maxRetainedJobs >= Math.max(50, resolvedQueueCapacity + 32)` (atau `>= 100` bila ingin menyimpan seluruh 100 log batch dalam satu proyek!).

---

## 10. Dampak Terhadap UI dan IPC

### Rekomendasi UX (Bagian 7 Mandat)
- **Untuk pengguna utama (`Render Progress`):** Tetap tampilkan progres keseluruhan batch sebagai pusat perhatian utama:
  `Total: 100 · Completed: 17 · Rendering: 1 · Queued: 24 · Menunggu dimasukkan: 58 · Failed: 0 · Cancelled: 0`
  Jangan membuat user mengira kapasitas slot queue (`16`, `24`, `32`, atau `48`) adalah batas maksimal komposisi yang bisa di-render.
- **Untuk panel `Antrean Aktif (Render Queue)`:** Cukup tampilkan indikator kapasitas dinamis aktual dari `snapshot.maxCapacity` (mis. `Antrean Aktif (24/24 slot · Adaptif RAM)`) secara ringkas tanpa membanjiri UI utama dengan angka teknis CPU/RAM mentah.
- **Perbaikan minor yang perlu dilakukan saat implementasi nanti:**
  - `src/renderer/index.html:773, 795`: ganti teks awal statis `0/16` menjadi `0/-` atau nilai snapshot pertama setelah IPC `getRenderQueueSnapshot()` tiba.
  - `src/shared/renderContracts.ts`: opsional tambahkan `capacityPolicy?: { mode: "static" | "startup_adaptive"; reason?: string }` di `RenderQueueSnapshot`.

---

## 11. Risiko dan Mitigasi

| Risiko | Dampak | Mitigasi |
| --- | --- | --- |
| Kapasitas dinaikkan > 50 tanpa menaikkan `DEFAULT_MAX_RETAINED_JOB_LOGS` | **Tinggi:** log job yang masih antre terhapus di `RenderLogStore` sebelum dirender (terbukti di benchmark 64 & 100) | Kunci `MAX_ADAPTIVE_QUEUE_CAPACITY = 48` **atau** skalakan `maxRetainedJobs >= max(50, capacity * 2)`. |
| Burst event IPC saat `startBatch()` mengisi 32–48 slot sekaligus | **Sedang:** lag UI sesaat karena rebuild DOM 100 item berulang kali | Tambahkan coalescing emission di `BatchRenderOrchestrator.drainAvailableSlots()`. |
| User menyangka `Antrean Aktif: 24/24` berarti batch maksimal 24 | **Sedang:** kebingungan UX | Pisahkan tampilan utama `Total: N komposisi` dan tampilkan teks jelas `Menunggu dimasukkan: M`. |
| Hardcoded `<= 16` di E2E lama (`batch23`, `batch100`) | **Rendah (Test Failure saat implementasi)** | Perbarui assertion E2E untuk membaca `queueSnapshot.maxCapacity` dinamis, bukan literal `16` (kecuali test khusus fallback `16`). |

---

## 12. Proposed Implementation Plan (BELUM DIKERJAKAN — Menunggu Persetujuan PO)

**Estimasi Effort:** Kecil–Menengah (**~0.5 – 1 hari kerja**, terfokus & risiko rendah bila memakai *Startup Adaptive `[16..48]`*).

1. Buat modul `src/main/render/queueCapacityPolicy.ts`:
   - `resolveStartupQueueCapacity(inputs?: QueueCapacityInputs): ComputedQueueCapacity` memakai `os.totalmem()` & `os.freemem()` dengan safe bounds `[16, 48]` dan fallback `16`.
2. Perbarui `src/main/ipc/studioIpcHandler.ts`:
   - Panggil `resolveStartupQueueCapacity()` saat inisialisasi `RenderQueueManager({ maxQueueCapacity: resolved.capacity, ... })`.
   - Set `logStore = new RenderLogStore({ maxRetainedJobs: Math.max(100, resolved.capacity * 2) })` (agar 100-comp batch tidak kehilangan log sama sekali).
3. Perhalus coalescing emission di `src/main/render/batchRenderOrchestrator.ts` saat initial drain mengisi > 1 slot sekaligus.
4. Perbarui teks placeholder statis `0/16` di `src/renderer/index.html` dan metadata opsional policy di `src/shared/renderContracts.ts`.
5. Tambahkan unit test & update E2E assertions agar memverifikasi kapasitas dinamis + fallback `16` + tidak ada log evicted.

---

## 13. Unit Test dan E2E Acceptance Criteria

1. **Unit Tests (`queueCapacityPolicy.test.mjs`):**
   - RAM `< 8 GB` atau `free < 2 GB` → `16`.
   - RAM `13.9 GB` / `3.7 GB free` → `24`.
   - RAM `16 GB` / `6 GB free` → `32`.
   - RAM `64 GB` / `20 GB free` → `48` (clamped pada max safe bound).
   - Input invalid (`NaN`, `-1`, `0`) → fallback aman `16` (`fallback_default`).
   - Tidak menggunakan `cpuCount` dalam perhitungan.
2. **Unit Tests (`batchRenderOrchestrator.test.mjs` & `renderLogStore.test.mjs`):**
   - Batch 100 berjalan tuntas untuk kapasitas `16`, `24`, `32`, dan `48`.
   - `activeCount + queuedCount <= resolvedCapacity` di seluruh event.
   - `Total = Completed + Rendering + Queued + Waiting + Failed + Cancelled` terpenuhi di setiap snapshot.
   - Zero eviction pada `RenderLogStore` untuk semua job aktif/queued/batch 100.
3. **Electron E2E (`batch23` & `batch100`):**
   - UI membaca `snapshot.maxCapacity` secara dinamis tanpa hardcoded `16`.
   - Batch 23 dan Batch 100 selesai 100% dengan status per komposisi akurat dan 0 orphan process.

---

## 14. Keputusan yang Masih Membutuhkan Persetujuan PO

Mohon konfirmasi PO atas 3 keputusan desain berikut sebelum tahap implementasi dimulai:

1. **Pilihan Kebijakan Kapasitas Antrean:**
   - **Opsi 1 (Direkomendasikan): Startup Adaptive `[min: 16, fallback: 16, max: 48]`** berbasis RAM fisik & RAM bebas saat startup, **atau**
   - **Opsi 2:** Tetap Static Bounded `16` (tanpa mengubah kode saat ini).
2. **Batas Retensi `RenderLogStore` (`DEFAULT_MAX_RETAINED_JOB_LOGS`):**
   - Saat ini `50`. Apakah PO menyetujui menaikkan `maxRetainedJobs` menjadi `>= 100` (misal `120`) pada sesi Studio agar seluruh 100 job batch tetap bisa diinspeksi log-nya setelah batch selesai?
3. **Visibilitas Angka Kapasitas di UI:**
   - Apakah label `Antrean Aktif (X/Y)` tetap ditampilkan untuk transparansi teknis di kartu `Antrean Aktif`, atau disederhanakan menjadi `Antrean Aktif (X dalam antrean)` agar pengguna awam tidak menanyakan angka `16`/`24`/`32`?
