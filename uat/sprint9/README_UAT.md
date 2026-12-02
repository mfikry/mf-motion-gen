# MF Motion Gen 2.0 — Sprint 9 Manual UAT Kit

Panduan langkah demi langkah untuk Product Owner (PO) melakukan Manual UAT **Offline-First Hybrid Dependency Manager**.  
Semua file uji di folder `uat/sprint9/` sudah lengkap sesuai kontrak `dependencyScanner` dan `catalog-manifest.json` sehingga PO tidak perlu membuat HTML atau JavaScript secara manual.

---

## Persiapan Menjalankan Aplikasi

1. Pastikan proyek sudah ter-build terbaru:
   ```powershell
   npm run build
   ```
2. Jalankan aplikasi:
   ```powershell
   npm start
   ```
3. Perhatikan tiga bagian penting pada jendela **MF Motion Gen 2.0**:
   - **TopBar (Atas):** `Open HTML...`, `Import Folder...`, `Save`, `Save As...`, `Open Project...`, dan badge status proyek/source (`Project: ...`, `Source: ...`).
   - **LeftPanel (Kiri) → Card `Dependencies`:** menampilkan badge **Readiness** (`Render Ready`, `Preview Available — Export Not Verified`, `Unsupported for Export`, `Blocked`), **Status** (`Original File — Resolve Requires Promotion`, `Bundled Catalog Available`, dll.), daftar temuan dependency beserta tombol aksinya, dan **Code Diff Inspector** saat akan menerapkan perubahan.
   - **CenterPanel & RightPanel (Tengah & Kanan):** Viewport Preview, Timeline slider & tombol `Play`, serta `Export Inspector` → `Render Export`.

---

## Urutan Pengujian yang Paling Mudah (Untuk Pemula)

Disarankan menjalankan sesuai urutan berikut agar alurnya mengalir dari paling sederhana hingga skenario lengkap:

1. **Skenario 8** — `08-local-fetch/local-fetch.html` (cek local `fetch()` offline tanpa dependency eksternal)
2. **Skenario 1** — `01-anime-v3/anime-v3.2.2.html` (Bundled Catalog Anime.js v3 + auto-promote `original_file`)
3. **Skenario 2** — `02-anime-v4/anime-v4.5.0.html` (Bundled Catalog Anime.js v4 API berbeda)
4. **Skenario 6** — `06-lottie-light/lottie-light.html` (Lottie-light + local `./anim.json` + Parity Preview/Export)
5. **Skenario 7** — `07-gsap-deferred/gsap-deferred.html` (GSAP Deferred by Policy — tanpa auto-download)
6. **Skenario 4** — `04-pixijs-umd/pixijs-umd.html` (PixiJS v8 UMD + Strict-CSP companion + Parity Gate)
7. **Skenario 5** — `05-pixijs-esm/pixi-esm-cdn.html` & `05-pixijs-esm/local-unsupported/pixi-esm-local.html` (PixiJS ESM → `Unsupported for Export`)
8. **Skenario 3** — `03-threejs-gltfloader/threejs-gltfloader.html` (Three.js + On-Demand Curated `GLTFLoader` + file `.glb` + Parity Gate; **butuh koneksi internet saat klik `Approve & Download`**)
9. **Skenario 9 (Khusus)** — Roundtrip Save `.mfproj` → Tutup App → Buka Ulang Offline → Preview & Export.

---

## Detail Skenario Uji

---

### Skenario 1: Anime.js v3.2.2 (Bundled Catalog + Auto-Promote)

- **File yang harus dibuka:** `uat/sprint9/01-anime-v3/anime-v3.2.2.html`
- **Tujuan pengujian:** Memastikan CDN `animejs@3.2.2` terdeteksi dan di-resolve offline dari Bundled Catalog serta mempromosikan `original_file` ke `working_copy` tanpa menyentuh file HTML asli.
- **Langkah di aplikasi:**
  1. Di TopBar, klik **`Open HTML...`** lalu pilih `uat/sprint9/01-anime-v3/anime-v3.2.2.html`.
  2. Amati bahwa Preview belum tampil karena URL CDN masih diblokir (default-deny).
  3. Lihat panel **`Dependencies`** di kiri: amati banner biru *"Original HTML on disk will NOT be modified; resolving copies safely into an isolated working copy."*
  4. Klik tombol **`Resolve Offline (animejs@3.2.2)`**.
  5. Di panel **`Code Diff Inspector`**, periksa diff perubahan `<script src="./.mf-deps/animejs/3.2.2/lib/anime.min.js">`, lalu klik **`Confirm Apply (Working Copy)`**.
  6. Klik tombol **`Play`** atau geser timeline slider dari Frame `0` ke `59`.
  7. Di panel kanan **`Export Inspector`**, klik **`Render Export`**.
- **Tombol / menu yang ditekan:** `Open HTML...` → `Resolve Offline (animejs@3.2.2)` → `Confirm Apply (Working Copy)` → `Play` → `Render Export`.
- **Hasil yang seharusnya muncul:**
  - Kotak biru bertuliskan **`v3`** meluncur mulus dari kiri ke kanan sambil berputar `360°`.
  - Badge TopBar berubah dari `Source: Original File` menjadi `Source: Working Copy (Modified)`.
  - Badge Readiness menjadi **`Render Ready`** (hijau).
  - Lockfile muncul di kotak bawah Dependencies: `animejs@3.2.2 [bundled_catalog] · MIT`.
  - Export MP4 selesai dan animasi di file video identik dengan Preview.
- **Contoh PASS:** Kotak `v3` bergerak mulus saat timeline digeser dan saat video MP4 diputar; file asli `uat/sprint9/01-anime-v3/anime-v3.2.2.html` masih berisi URL `https://cdn.jsdelivr.net/...` (tidak berubah).
- **Contoh FAIL:** Muncul error `anime is not defined`, tombol `Resolve Offline` memilih versi `4.5.0`, atau file `anime-v3.2.2.html` asli ikut berubah.
- **Screenshot / bukti yang perlu disimpan:**
  1. Screenshot panel `Dependencies` sebelum resolve (`Bundled Catalog Available` + banner promotion).
  2. Screenshot Preview & badge **`Render Ready`** setelah apply.
  3. File hasil export MP4.

---

### Skenario 2: Anime.js v4.5.0 (Pemisahan API v3 vs v4)

- **File yang harus dibuka:** `uat/sprint9/02-anime-v4/anime-v4.5.0.html`
- **Tujuan pengujian:** Membuktikan `animejs@4.5.0` dipetakan ke bundle v4 (`createTimeline`), tidak disubstitusi diam-diam ke v3.
- **Langkah di aplikasi:**
  1. Klik **`Open HTML...`** → pilih `uat/sprint9/02-anime-v4/anime-v4.5.0.html`.
  2. Jika muncul prompt konfirmasi penggantian sesi sebelumnya, pilih **`Proceed without Saving`** (atau **`Save & Proceed`** bila ingin menyimpan yang lama).
  3. Di panel **`Dependencies`**, klik **`Resolve Offline (animejs@4.5.0)`**.
  4. Klik **`Confirm Apply (Working Copy)`**.
  5. Geser timeline / klik **`Play`**, lalu klik **`Render Export`**.
- **Tombol / menu yang ditekan:** `Open HTML...` → `Resolve Offline (animejs@4.5.0)` → `Confirm Apply (Working Copy)` → `Play` → `Render Export`.
- **Hasil yang seharusnya muncul:**
  - Diff menunjuk ke `./.mf-deps/animejs/4.5.0/dist/bundles/anime.umd.min.js`.
  - Lingkaran hijau bertuliskan **`v4`** meluncur dari kiri ke kanan sambil berputar `-360°`.
  - Badge Readiness: **`Render Ready`**.
- **Contoh PASS:** Lingkaran `v4` bergerak lancar di Preview dan MP4 export; lockfile tertulis `animejs@4.5.0`.
- **Contoh FAIL:** Error `window.anime.createTimeline is not a function` (artinya keliru resolve ke v3) atau canvas kosong.
- **Screenshot / bukti yang perlu disimpan:**
  1. Screenshot `Code Diff Inspector` yang menampilkan path `animejs/4.5.0/dist/bundles/anime.umd.min.js`.
  2. Screenshot Preview frame tengah & hasil export MP4.

---

### Skenario 3: Three.js 0.187.0 + GLTFLoader + `.glb` (On-Demand Consent & Parity Gate)

> **Catatan:** Pastikan PC terhubung ke internet **khusus saat langkah `Approve & Download` GLTFLoader** (kecuali sudah pernah ter-cache sebelumnya di `%LOCALAPPDATA%\MF Motion Gen\deps-cache`).

- **File yang harus dibuka:** `uat/sprint9/03-threejs-gltfloader/threejs-gltfloader.html`
- **Tujuan pengujian:** Menguji resolusi `<script type="importmap">`, explicit consent dialog untuk **Curated On-Demand Resolver** (`GLTFLoader@0.187.0`), pemuatan asset `.glb` (`triangle.glb`) secara lokal via `fetch()`, dan **WebGL Parity Gate** sebelum status `Render Ready`.
- **Langkah di aplikasi:**
  1. Klik **`Open HTML...`** → pilih `uat/sprint9/03-threejs-gltfloader/threejs-gltfloader.html`.
  2. Di panel **`Dependencies`**, terlihat dua temuan eksternal `three@0.187.0`:
     - Klik **`Resolve Offline (three@0.187.0)`** → lalu **`Confirm Apply (Working Copy)`** pada Code Diff.
     - Berikutnya, klik **`Download Curated (three@0.187.0)...`** untuk `GLTFLoader.js`.
  3. Perhatikan muncul kotak peringatan kuning **`Approve & Download`** (`ConsentBox`) yang mencantumkan nama paket, ukuran, jumlah file (`3 file(s)`), lisensi `MIT`, dan host (`cdn.jsdelivr.net / unpkg.com`). Klik **`Approve & Download`**.
  4. Klik **`Confirm Apply (Working Copy)`** saat diff importmap `three/addons/` tampil.
  5. Amati Preview WebGL: model segitiga cyan dari `./models/triangle.glb` tampil di layar! Geser timeline untuk melihat segitiga bergeser dan berputar.
  6. Periksa badge di kanan atas card `Dependencies`: status masih **`Preview Available — Export Not Verified`** (bukan Render Ready).
  7. Klik tombol **`Verify Export Parity`** di card `Dependencies`, tunggu beberapa detik sampai verifikasi Preview vs Export otomatis selesai.
  8. Setelah badge berubah menjadi **`Render Ready`**, klik **`Render Export`**.
- **Tombol / menu yang ditekan:** `Open HTML...` → `Resolve Offline (three@0.187.0)` → `Confirm Apply` → `Download Curated (three@0.187.0)...` → `Approve & Download` → `Confirm Apply` → `Verify Export Parity` → `Render Export`.
- **Hasil yang seharusnya muncul:**
  - Sebelum menekan `Approve & Download`, tidak ada unduhan berlangsung.
  - Setelah keduanya diterapkan, Preview WebGL menampilkan segitiga 3D cyan hasil parsing `GLTFLoader` dari `triangle.glb`.
  - Sebelum `Verify Export Parity`, status **`Preview Available — Export Not Verified`**.
  - Setelah `Verify Export Parity` lulus, status berubah **`Render Ready`**.
  - *Uji tambahan opsional:* ubah **`Quality Preset`** dari `Standard` ke `High` → status **`Render Ready`** harus otomatis turun kembali ke **`Preview Available — Export Not Verified`**.
- **Contoh PASS:** Segitiga GLB ter-render mulus di Preview dan MP4, status berubah `Render Ready` hanya setelah `Verify Export Parity` PASS.
- **Contoh FAIL:** Download berjalan tanpa dialog consent, tombol Resolve muncul untuk `OrbitControls`, `GLTFLoader` error MIME `.glb`, atau status langsung `Render Ready` sebelum parity diverifikasi.
- **Screenshot / bukti yang perlu disimpan:**
  1. Screenshot dialog Consent (`Approve & Download`).
  2. Screenshot saat status **`Preview Available — Export Not Verified`** dengan tombol `Verify Export Parity`.
  3. Screenshot Preview menampilkan segitiga cyan + badge **`Render Ready`**.

---

### Skenario 4: PixiJS v8.23.0 UMD (Strict CSP Companion & Parity Gate)

- **File yang harus dibuka:** `uat/sprint9/04-pixijs-umd/pixijs-umd.html`
- **Tujuan pengujian:** Memastikan PixiJS v8 UMD berjalan lancar di bawah CSP ketat (tanpa `'unsafe-eval'`) melalui injeksi otomatis companion `unsafe-eval.min.js`, dan mengikuti WebGL Parity Gate.
- **Langkah di aplikasi:**
  1. Klik **`Open HTML...`** → pilih `uat/sprint9/04-pixijs-umd/pixijs-umd.html`.
  2. Klik **`Resolve Offline (pixi.js@8.23.0)`** di panel `Dependencies`.
  3. Pada **`Code Diff Inspector`**, perhatikan bahwa di baris tambahan tidak hanya ada `./.mf-deps/pixi.js/8.23.0/dist/pixi.min.js`, tetapi juga otomatis disisipkan `<script src="./.mf-deps/pixi.js/8.23.0/dist/packages/unsafe-eval.min.js"></script>`.
  4. Klik **`Confirm Apply (Working Copy)`**.
  5. Pastikan kotak cyan muncul di Preview dan bergerak/berputar saat timeline digeser.
  6. Cek badge masih **`Preview Available — Export Not Verified`**, klik **`Verify Export Parity`**, lalu **`Render Export`**.
- **Tombol / menu yang ditekan:** `Open HTML...` → `Resolve Offline (pixi.js@8.23.0)` → `Confirm Apply (Working Copy)` → `Verify Export Parity` → `Render Export`.
- **Hasil yang seharusnya muncul:**
  - Tidak ada security violation / error CSP `'unsafe-eval'`.
  - Kotak cyan berotasi mulus dari kiri ke kanan di Preview dan Export MP4.
  - Status berubah menjadi **`Render Ready`** setelah `Verify Export Parity` selesai.
- **Contoh PASS:** PixiJS render sukses tanpa `'unsafe-eval'`, parity gate lulus, MP4 sesuai Preview.
- **Contoh FAIL:** Layar hitam kosong, error console `Current environment does not allow unsafe-eval`, atau status langsung `Render Ready` sebelum klik `Verify Export Parity`.
- **Screenshot / bukti yang perlu disimpan:**
  1. Screenshot Code Diff yang memperlihatkan `unsafe-eval.min.js`.
  2. Screenshot Preview & badge **`Render Ready`**.

---

### Skenario 5: PixiJS ESM Compatibility Guard (`Unsupported for Export`)

Skenario ini memiliki **2 file uji** untuk memastikan jalur ESM (`pixi.min.mjs`) tidak pernah dianggap siap ekspor:

#### Bagian 5A — PixiJS ESM dari CDN
- **File yang harus dibuka:** `uat/sprint9/05-pixijs-esm/pixi-esm-cdn.html`
- **Langkah di aplikasi:**
  1. Klik **`Open HTML...`** → pilih `uat/sprint9/05-pixijs-esm/pixi-esm-cdn.html`.
  2. Periksa panel **`Dependencies`**.
- **Hasil yang seharusnya muncul:**
  - **TIDAK ada** tombol `Resolve Offline`.
  - Muncul warning kompatibilitas (`CSP / Runtime Compatibility Warning` & pesan bahwa PixiJS ESM unsupported di Sprint 9 CSP ketat, gunakan UMD `pixi.min.js`).

#### Bagian 5B — PixiJS ESM Lokal (`pixi.min.mjs`)
- **File yang harus dibuka:** `uat/sprint9/05-pixijs-esm/local-unsupported/pixi-esm-local.html`
- **Langkah di aplikasi:**
  1. Klik **`Open HTML...`** → pilih `uat/sprint9/05-pixijs-esm/local-unsupported/pixi-esm-local.html`.
  2. Periksa badge Readiness di kanan atas panel **`Dependencies`**.
- **Tombol / menu yang ditekan:** `Open HTML...` (cukup inspeksi panel `Dependencies`).
- **Hasil yang seharusnya muncul:**
  - Badge Readiness berwarna merah bertuliskan **`Unsupported for Export`** (bukan `Render Ready`!).
  - Pesan keterangan menyebutkan PixiJS ESM (`pixi.min.mjs`) tidak didukung untuk strict-CSP export di Sprint 9; tombol **`Verify Export Parity`** tetap tersembunyi/tidak tersedia.
- **Contoh PASS:** Bagian 5A tidak menawarkan auto-resolve catalog; Bagian 5B menampilkan badge **`Unsupported for Export`** dan tidak bisa mendapat status `Render Ready`.
- **Contoh FAIL:** PixiJS ESM bisa di-resolve ke `.mjs` lalu memperoleh status `Render Ready`.
- **Screenshot / bukti yang perlu disimpan:** Screenshot panel `Dependencies` pada 5A dan badge **`Unsupported for Export`** pada 5B.

---

### Skenario 6: Lottie-light 5.13.0 + Local `./anim.json`

- **File yang harus dibuka:** `uat/sprint9/06-lottie-light/lottie-light.html`
- **Tujuan pengujian:** Memastikan `lottie-web@5.13.0` di-resolve ke `lottie_light.min.js` (zero `eval`), dan file animasi lokal `./anim.json` berhasil di-fetch di Preview maupun Export.
- **Langkah di aplikasi:**
  1. Klik **`Open HTML...`** → pilih `uat/sprint9/06-lottie-light/lottie-light.html`.
  2. Di panel **`Dependencies`**, klik **`Resolve Offline (lottie-web@5.13.0)`** → **`Confirm Apply (Working Copy)`**.
  3. Periksa Preview: kotak ungu Lottie terlihat di canvas, klik **`Play`** atau geser timeline untuk memastikan rotasi dan gerakan berjalan.
  4. Klik **`Render Export`**.
- **Tombol / menu yang ditekan:** `Open HTML...` → `Resolve Offline (lottie-web@5.13.0)` → `Confirm Apply (Working Copy)` → `Play` → `Render Export`.
- **Hasil yang seharusnya muncul:**
  - Pada panel `Dependencies`, status mencantumkan **`Local JSON Fetch Verified`**, lockfile mencantumkan `lottie-web@5.13.0` (`lottie_light.min.js`), dan **`Local Asset Tree`** mencantumkan `anim.json` sebagai `VERIFIED`.
  - Preview & video MP4 hasil export sama-sama menampilkan kotak ungu bergerak dari kiri ke kanan sambil berputar `360°`.
- **Contoh PASS:** Animasi SVG Lottie tampil dan berjalan di Preview serta MP4 export tanpa error network/CSP.
- **Contoh FAIL:** Muncul error fetch `anim.json` diblokir oleh CSP di Preview atau Export.
- **Screenshot / bukti yang perlu disimpan:** Screenshot Preview animasi Lottie di tengah timeline + panel `Dependencies` (`Local JSON Fetch Verified`).

---

### Skenario 7: GSAP CDN (`Deferred by Policy`)

- **File yang harus dibuka:** `uat/sprint9/07-gsap-deferred/gsap-deferred.html`
- **Tujuan pengujian:** Memastikan GSAP CDN **tidak pernah** di-bundling ataupun di-auto-download, dan hanya menawarkan opsi attach paket lokal milik user.
- **Langkah di aplikasi:**
  1. Klik **`Open HTML...`** → pilih `uat/sprint9/07-gsap-deferred/gsap-deferred.html`.
  2. Periksa panel **`Dependencies`**.
- **Tombol / menu yang ditekan:** `Open HTML...` (amati panel `Dependencies`). *(Opsional: bila PO memiliki file `gsap.min.js` lokal sendiri, dapat menekan **`Attach Local GSAP (.js)...`** dan memilih file tersebut untuk membuktikan jalur User-Provided Package tetap bekerja.)*
- **Hasil yang seharusnya muncul:**
  - Status `Dependencies` bertuliskan **`GSAP Deferred by Policy`**.
  - Temuan `[deferred_gsap]` muncul dengan tombol **`Attach Local GSAP (.js)...`** — **TIDAK ada** tombol `Resolve Offline` maupun `Download Curated`.
  - Badge Readiness tetap **`Blocked`** selama file lokal belum dilampirkan.
- **Contoh PASS:** Tidak ada auto-download GSAP; hanya tersedia tombol attach lokal oleh user.
- **Contoh FAIL:** Aplikasi mengunduh atau me-resolve `gsap.min.js` dari internet atau katalog secara otomatis.
- **Screenshot / bukti yang perlu disimpan:** Screenshot panel `Dependencies` menampilkan status **`GSAP Deferred by Policy`** dan tombol **`Attach Local GSAP (.js)...`**.

---

### Skenario 8: Local JSON `fetch()` Murni Offline

- **File yang harus dibuka:** `uat/sprint9/08-local-fetch/local-fetch.html`
- **Tujuan pengujian:** Memastikan HTML offline murni yang menggunakan `fetch("./data.json")` langsung berjalan di Preview & Export di bawah CSP `connect-src mf-asset://<activeSessionId>` (Preview) dan `connect-src 'self'` (Export).
- **Langkah di aplikasi:**
  1. Klik **`Open HTML...`** → pilih `uat/sprint9/08-local-fetch/local-fetch.html`.
  2. Periksa panel **`Local Asset Tree`**, **`Dependencies`**, dan Preview.
  3. Klik **`Play`**, lalu klik **`Render Export`**.
- **Tombol / menu yang ditekan:** `Open HTML...` → `Play` → `Render Export`.
- **Hasil yang seharusnya muncul:**
  - Langsung terbuka di Preview tanpa perlu resolve dependency apa pun!
  - Teks judul berubah menjadi **`UAT 08 · Local fetch("./data.json") Offline Verified`** (bukan `Loading...`), kotak pink **`JSON OK`** bergerak mulus dari kiri ke kanan.
  - Panel `Dependencies` menampilkan **`Local JSON Fetch Verified`** dan **`Pure Offline Ready`**, badge Readiness: **`Render Ready`**.
  - Export MP4 menghasilkan video yang identik dengan Preview (kotak **`JSON OK`** berwarna pink ter-render dan bergerak).
- **Contoh PASS:** `data.json` terbaca di Preview maupun video hasil `Render Export`.
- **Contoh FAIL:** Di Preview atau hasil video tertulis `Loading...` (artinya `fetch("./data.json")` diblokir).
- **Screenshot / bukti yang perlu disimpan:** Screenshot Preview & 1 frame dari video export MP4.

---

### Skenario 9 (Khusus): End-to-End Save `.mfproj` → Tutup Aplikasi → Buka Kembali Offline → Preview & Export

- **File yang harus dibuka:** Gunakan `uat/sprint9/01-anime-v3/anime-v3.2.2.html` *(atau `uat/sprint9/06-lottie-light/lottie-light.html`)*.
- **Tujuan pengujian:** Membuktikan bahwa setelah dependency di-resolve, HTML sumber asli tidak tersentuh, dependency ikut terbawa secara portable & terverifikasi integritasnya di dalam arsip `.mfproj`, dan proyek bisa dibuka serta di-export kembali **100% offline**.
- **Langkah di aplikasi & di Windows:**
  1. **Sebelum membuka file:** periksa/catat ukuran & waktu modifikasi file sumber `uat/sprint9/01-anime-v3/anime-v3.2.2.html` (misal lewat Properties atau `Get-FileHash`).
  2. Buka aplikasi, klik **`Open HTML...`** → pilih `uat/sprint9/01-anime-v3/anime-v3.2.2.html`.
  3. Klik **`Resolve Offline (animejs@3.2.2)`** → **`Confirm Apply (Working Copy)`**.
  4. **Verifikasi file sumber asli:** cek ulang file `uat/sprint9/01-anime-v3/anime-v3.2.2.html` — pastikan isi `<script src="https://cdn.jsdelivr.net/...">` dan hash SHA-256-nya **masih identik** (tidak diubah oleh aplikasi).
  5. Di TopBar aplikasi, klik **`Save As...`** (atau tekan `Ctrl+S`), simpan file proyek misalnya ke `Desktop\uat-sprint9-offline.mfproj`. Pastikan chip atas berubah menjadi `... · Saved`.
  6. **Tutup aplikasi MF Motion Gen sepenuhnya.**
  7. **Putuskan koneksi internet PC** (matikan Wi-Fi / cabut LAN / aktifkan Airplane Mode).
  8. Jalankan aplikasi lagi (`npm start`).
  9. Klik **`Open Project...`**, pilih `Desktop\uat-sprint9-offline.mfproj`.
  10. Pastikan Preview langsung tampil tanpa error; geser timeline / klik **`Play`**, periksa panel `Dependencies` menunjukkan lockfile **`Portable .mfproj Verified`** dan **`animejs@3.2.2`**.
  11. Klik **`Render Export`** dan putar video MP4 yang dihasilkan.
- **Tombol / menu yang ditekan:** `Open HTML...` → `Resolve Offline` → `Confirm Apply` → `Save As...` (simpan `.mfproj`) → tutup jendela aplikasi → buka ulang → `Open Project...` → `Play` → `Render Export`.
- **Hasil yang seharusnya muncul:**
  - File HTML sumber asli tidak termodifikasi sama sekali.
  - `.mfproj` terbuka sukses dalam kondisi **offline** tanpa mengunduh apa pun.
  - Preview berjalan normal dan video MP4 ter-export identik.
- **Contoh PASS:** Hash/timestamp file HTML asli tidak berubah, `.mfproj` terbuka saat internet mati, Preview & MP4 Export berhasil penuh.
- **Contoh FAIL:** HTML asli ikut berubah, error `PROJECT_INTEGRITY_MISMATCH` saat membuka `.mfproj` yang tidak dimodifikasi, atau Preview kosong saat internet dimatikan.
- **Screenshot / bukti yang perlu disimpan:**
  1. Output `Get-FileHash` file sumber sebelum & sesudah resolve (identik).
  2. Screenshot aplikasi setelah `Open Project...` dalam kondisi offline (`Portable .mfproj Verified` + Preview tampil).
  3. Video MP4 hasil render dari `.mfproj` yang dibuka offline.
