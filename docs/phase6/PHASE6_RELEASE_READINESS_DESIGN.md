# PHASE6_RELEASE_READINESS_DESIGN.md — Release Readiness, Windows Packaging, & Licensing Blueprint (V2.0)

- **Produk:** MF Motion Gen 2.0
- **Tanggal:** 6 Desember 2026
- **Baseline:** `main` @ `c09fe7c` (Sprint 10A–10D selesai & lulus Manual UAT)
- **Status:** **PO Approved, Implemented, & Verified `PASS` (`2026-12-06`) — Committed to `main` (Awaiting Final Release Sign-Off)**

---

## 1. Keputusan Product Owner yang Mengikat (6 Desember 2026)

1. **Strategi FFmpeg (`Opsi A`):** Mem-bundle `ffmpeg.exe` + `ffprobe.exe` build static **GPLv3** (`libx264`, selaras dengan build dev `ffmpeg 7.0.2-essentials_build-www.gyan.dev`) sebagai external CLI binary di folder installer terpisah, disertai notice lisensi **GPLv3** + **Apache-2.0 / MIT / LGPL-3.0-or-later** dalam `THIRD_PARTY_LICENSES.txt` serta source offer/reference link.
2. **Scope Fitur Media V2.0 (`Opsi 1` + Deklarasi No-Audio `2026-12-07`):** Rilis V2.0 dikunci pada output **`MP4` (H.264 SDR)** dan **`MOV` (ProRes 4444 `yuva444p12le` Alpha)** melalui kontrak timeline deterministik `window.__timelines` / `window.__hf`. Fitur **Audio / Suara** resmi dinyatakan **permanen OUT OF SCOPE** (`2026-12-07`), sedangkan **WebM/VP9 Alpha** dan adapter **Canvas `renderFrame` terpisah** ditunda ke **V2.1 / Post-2.0**.
3. **Packaging Windows (`Opsi P1`):** Menggunakan **`electron-builder`** (`devDependencies`) untuk menghasilkan **Windows NSIS Installer + Portable x64** (`release/`), mem-bundle `chrome-headless-shell@158.0.8127.36`, `ffmpeg.exe`, `ffprobe.exe`, dan `resources/deps-catalog/` sebagai `extraResources`.
4. **Release Gate Phase 6:** Menjalankan **Full E2E Sweep** (termasuk `sprint3`, `sprint5`, `sprint6a`–`sprint6c`, `stabilization`) + **4K30/4K60 Benchmark (`sprint6d`, `MF_RUN_4K_BENCHMARK=1`)** + uji **packaged `.exe`** dalam lingkungan terisolasi tanpa FFmpeg di `PATH` dan tanpa `%USERPROFILE%\.cache\hyperframes`.

---

## 2. Temuan Audit Basis Kode & Gap Packaging

1. **Runtime Binary Resolution Gap (`visualParity.ts` & `PATH`):**
   - `src/main/verification/visualParity.ts` (dipakai langsung oleh `Verify Export Parity` di `compositionParityVerifier.ts`) saat ini memanggil bare `"ffmpeg"` dan `"ffprobe"` lewat `spawnSync()`. Di mesin Windows bersih tanpa FFmpeg di `PATH`, `Verify Export Parity` gagal `ENOENT`.
   - `resolvePinnedChromePath()` di `src/worker/adapters/hyperFramesProducerAdapter.ts` belum membaca `process.resourcesPath/bin/chrome-headless-shell/...`.
2. **Path Dev-Only (`app.isPackaged === false`):**
   - `src/main/index.ts` mengasumsikan `repoRoot = path.resolve(__dirname, "..", "..")` dan `src/renderer/index.html`.
   - `src/main/dependencies/catalogService.ts` belum mengecek `process.resourcesPath/deps-catalog`.
   - `src/main/render/renderWorkerHost.ts` mem-fork `utilityProcess` dan wajib mewariskan `HYPERFRAMES_FFMPEG_PATH`, `HYPERFRAMES_FFPROBE_PATH`, dan `MF_CHROME_PATH` yang mengarah ke binary bundled di luar ASAR (`extraResources`).
3. **Audit Lisensi `node_modules/` (112 paket unik ter-scan):**
   - `@hyperframes/engine@0.9.93`, `@hyperframes/producer@0.9.93`, dan sub-packages `@hyperframes/*`: field `package.json` `license` kosong (`undefined`), file `LICENSE` di dalam paket adalah **`Apache-2.0`**.
   - `electron@45.4.1`, `acorn@8.19.0`, `acorn-walk@8.3.5`, serta paket katalog (`animejs`, `three`, `lottie-web`, `pixi.js`): permissive **`MIT`** / `ISC` / `BSD-3-Clause`.
   - `@img/sharp-win32-x64@0.35.5` & `@img/sharp-wasm32@0.35.5` (dependensi internal/opsional): **`Apache-2.0 AND LGPL-3.0-or-later`** — tetap dicantumkan di `THIRD_PARTY_LICENSES.txt` bila ikut terkemas di `node_modules`.
   - FFmpeg dev (`C:\ProgramData\chocolatey\lib\ffmpeg\tools\ffmpeg\bin\ffmpeg.exe`, 86.5 MB & `ffprobe.exe`, 86.4 MB): **`GPLv3` (`--enable-gpl --enable-version3 --enable-libx264`)**; wajib disalin dari binary asli (bukan shim `chocolatey\bin\`), tidak boleh di-commit ke Git, dan disertai `LICENSE` GPLv3 + source reference.

---

## 3. Rencana Implementasi (`PR1`–`PR4`)

### PR1 — Shared Runtime & Binary Path Resolver (`app.isPackaged` Safe)
- **Module baru:** `src/shared/runtimePaths.ts`
  - `resolveFfmpegBinaryPath()`: cek `process.env.HYPERFRAMES_FFMPEG_PATH` -> `process.resourcesPath/bin/ffmpeg/ffmpeg.exe` -> `dev repo/build-resources/win-x64/bin/ffmpeg/ffmpeg.exe` -> `@hyperframes/engine` (`getFfmpegBinary()`) / `"ffmpeg"`.
  - `resolveFfprobeBinaryPath()`: cek `process.env.HYPERFRAMES_FFPROBE_PATH` -> `process.resourcesPath/bin/ffmpeg/ffprobe.exe` -> `dev build-resources` -> `@hyperframes/engine` (`getFfprobeBinary()`) / `"ffprobe"`.
  - `resolveAppResourcePath(...segments)`: cek `process.resourcesPath` (saat `electron` packaged) -> fallback `repoRoot/resources/...` & `repoRoot/build-resources/win-x64/...`.
- **Update modul terdampak:**
  - `src/main/verification/visualParity.ts`: ganti seluruh bare `"ffmpeg"` / `"ffprobe"` pada `spawnSync` dengan `resolveFfmpegBinaryPath()` / `resolveFfprobeBinaryPath()`.
  - `src/worker/adapters/hyperFramesProducerAdapter.ts`: tambah pencarian `process.resourcesPath/bin/chrome-headless-shell/...` di `resolvePinnedChromePath()`, dan set fallback `HYPERFRAMES_FFMPEG_PATH`/`HYPERFRAMES_FFPROBE_PATH` bila belum diset.
  - `src/main/render/renderWorkerHost.ts`: pastikan `cleanEnv` mengisi `HYPERFRAMES_FFMPEG_PATH`, `HYPERFRAMES_FFPROBE_PATH`, `MF_CHROME_PATH`, dan meneruskan `MF_RESOURCES_PATH` bila `app.isPackaged`.
  - `src/main/dependencies/catalogService.ts`: tambah kandidat `process.resourcesPath/deps-catalog` sebelum `process.cwd()` fallback.
  - `src/main/index.ts`: gunakan resolusi path yang konsisten untuk `index.html` dan `preload` di dev maupun ASAR/packaged.

### PR2 — Legal Notices, Resource Staging Script, & Supported Contract Docs
- **Notice Lisensi:** `THIRD_PARTY_LICENSES.txt` + `resources/licenses/` (memuat Electron MIT, HyperFrames Apache-2.0, Acorn & deps catalog MIT/ISC/BSD-3-Clause, `@img/sharp*` Apache-2.0/LGPL-3.0, Chromium `LICENSE.headless_shell`, serta FFmpeg GPLv3 text + source build reference `www.gyan.dev` / exact version `7.0.2`).
- **Staging Script Reproducible:** `scripts/prepare-release-resources.mjs`
  - Menyalin binary real `ffmpeg.exe`, `ffprobe.exe`, `LICENSE` + `chrome-headless-shell@158.0.8127.36` ke `build-resources/win-x64/bin/` (folder gitignored, tidak di-commit), sekaligus memverifikasi keberadaan file & metadata versi.
- **Dokumentasi Kontrak Rilis:** `docs/COMPATIBILITY_MATRIX_V2.md` + penyelarasan status [ROADMAP.md](../../ROADMAP.md) & [README.md](../../README.md) (mencerminkan vanilla TypeScript DOM UI aktual, Sprint 10A–10D, serta batas V2.0 vs V2.1 sesuai keputusan PO).

### PR3 — `electron-builder` Packaging Config (`NSIS + Portable x64`)
- **Review Dependency Baru (`electron-builder`):**
  - **Peran:** Dev-only packager (`devDependencies`), tidak masuk runtime app bundle.
  - **Lisensi:** MIT.
  - **Risiko & Mitigasi:** Hanya dijalankan di build/CI step; seluruh `node_modules` tetap memakai version pinning, sementara binary besar tetap di luar Git via `build-resources/` yang di-ignore `.gitignore`.
- **Konfigurasi:** `electron-builder.yml` + scripts di `package.json` (`"package:prepare"`, `"package:win"`).
  - `extraResources`: `resources/deps-catalog/**`, `build-resources/win-x64/bin/**`, `THIRD_PARTY_LICENSES.txt`.
  - Target Windows x64: `nsis` (installer) + `portable`.
  - Pastikan `src/renderer/**` dan `dist/**` terpaket rapi dengan `asar: true` dan tidak ada file sensitif/test/`tmp/`/`poc/` ikut terkemas.

### PR4 — Phase 6 Verification & Clean Machine Simulation
- Unit test baru `tests/unit/runtimePaths.test.mjs` untuk memverifikasi fallback prioritas binary & packaged resource resolution.
- Full E2E Regression Sweep (`sprint3`, `sprint5`, `sprint6a`–`sprint6c`, `stabilization`) + `sprint6d` (`MF_RUN_4K_BENCHMARK=1`).
- Build real packaged app (`npm run package:win`), lalu uji eksekusi `win-unpacked/MF Motion Gen.exe` pada skenario **Clean PATH & No Dev Chrome Cache** (menjalankan skenario Import -> Preview -> Seek -> `Verify Export Parity` -> Export MP4/ProRes -> Save/Reopen `.mfproj` dengan `PATH` tanpa FFmpeg & override cache env) + inspeksi isi installer & `THIRD_PARTY_LICENSES.txt`.

---

## 4. Risiko & Mitigasi

1. **`utilityProcess.fork()` atau Hono static assets di dalam `app.asar`:**
   - *Risiko:* Pada beberapa versi Electron Windows, `utilityProcess.fork()` atau modul internal `@hyperframes` membaca file di `node_modules` bisa gagal jika terperangkap di dalam `.asar`.
   - *Mitigasi:* Uji langsung pada `win-unpacked/MF Motion Gen.exe` sebelum sign-off; bila perlu, tambahkan `asarUnpack` untuk `dist/worker/**` & modul yang membutuhkannya.
2. **Chocolatey shim (`ffmpeg.exe` 5 KB) vs binary asli (`86.5 MB`):**
   - *Risiko:* Meng-copy `C:\ProgramData\chocolatey\bin\ffmpeg.exe` akan mem-bundle shim kosong yang gagal di mesin user.
   - *Mitigasi:* `scripts/prepare-release-resources.mjs` memvalidasi ukuran binary minimum (`> 10 MB`) dan menjalankan `ffmpeg -version` / `ffprobe -version` langsung dari target staging sebelum packaging.
3. **Ukuran Installer / Disk Space:**
   - *Risiko:* Electron (~100 MB+) + Chromium headless shell + FFmpeg (~173 MB unpacked) menghasilkan folder unpacked besar.
   - *Mitigasi:* Gunakan `build-resources/` ter-ignore Git, verifikasi NSIS compression & isi `files` filter agar `poc/`, `tests/`, `tmp/`, dan `.git/` tidak ikut terkemas.
4. **Kepatuhan Lisensi GPLv3 FFmpeg:**
   - *Mitigasi:* Binary FFmpeg ditempatkan terpisah di `resources/bin/ffmpeg/` sebagai subprocess CLI independen + menyertakan `LICENSE` penuh GPLv3 + source reference persis build Gyan `7.0.2`.

---

## 5. Rencana Pengujian & Kriteria Terima

1. `npm run typecheck; npm run build` **`PASS`**.
2. `npm run test:unit` seluruh unit test (termasuk `runtimePaths.test.mjs`) **`PASS`** (`0` fail).
3. **Full E2E Sweep + 4K Benchmark:** `sprint3`, `sprint5`, `sprint6a`–`sprint6c`, `stabilization`, `sprint6d` (`MF_RUN_4K_BENCHMARK=1`), plus smoke test suite terdampak pasca-PR1 (`sprint2`, `sprint6c`/`localwasm`, `phase10d`) **`PASS`**.
4. **Clean-Environment Packaged Verification (`win-unpacked`):** Launch `MF Motion Gen.exe` dengan `PATH` dibersihkan dari Chocolatey/FFmpeg & `%USERPROFILE%\.cache\hyperframes` diisolasi -> **Preview + `Verify Export Parity` + Export MP4 + Save/Reopen `.mfproj`** berhasil end-to-end dengan `0` kesalahan `ENOENT`.
5. **Artifact Check:** NSIS installer (`*-Setup-*.exe`) & Portable (`*.exe`) terbentuk di `release/`, berisi `THIRD_PARTY_LICENSES.txt`, GPLv3 FFmpeg notice, `resources/deps-catalog`, dan bebas dari `poc/`/`tmp/`/`tests/`.

---

## 6. Hasil Verifikasi Aktual (`2026-12-06`)

1. **Typecheck, Build, & Unit Tests:** `npm run typecheck; npm run build; npm run test:unit` **`PASS`** (`task-12129`, **`112/112 PASS`** across `16` suites, `0` fail, `0` skipped — mencakup `tests/unit/runtimePaths.test.mjs`). *(Catatan: sandbox run `task-12125` hanya gagal di 2 test symlink NTFS Windows `EPERM`; setelah itu `studioApp.ts` mendapat 1 perbaikan kecil queue snapshot sync dan diverifikasi ulang oleh `typecheck`/`build` `task-12185` serta full E2E.)*
2. **Full E2E Regression Sweep (`20/20 PASS`):**
   - **Batch 1 (`task-12137`, 3m20s):** `sprint1`, `sprint2`, `sprint3`, `sprint4`, `sprint5` — **5/5 `PASS`**.
   - **Batch 2 (`task-12143` + `task-12191` + `task-12271`):** `sprint6c` (`task-12271`, 22s), `sprint7` (`task-12143`), `sprint8` (`task-12191` pasca fix sync `onRenderComplete` di `studioApp.ts`), `sprint9` (`consoleErrorCount: 0`), `outputdir` (`10/10`) — **5/5 `PASS`**.
   - **Batch 3 (`task-12197`, 4m8s):** `stabilization` (4K viewport + watchdog), `largefolder` (`252` discovered / `5` staged), `batch23` (`23/23`), `batch100` (`100/100`), `dyncap` (`16/24/32/48`) — **5/5 `PASS`**.
   - **Batch 4 (`task-12203`, `task-12224`, `task-12249`, `task-12260`):** `dropdown`, `e2e04` (`BIT_IDENTICAL`, SSIM `0.998724–0.998761`), `localwasm` (`BIT_IDENTICAL`, SSIM `0.998675–0.998706`), `phase10d` (SSIM `0.997937–0.998014`, `.mfproj` v2 `complete`) — **4/4 `PASS`** (termasuk penambahan `__hfWaitForSeekCompletion` pada fixture worker async `e2e04` & `localwasm` untuk menghilangkan flake cold-worker).
3. **4K30/4K60 Benchmark & Parity (`sprint6d`, `MF_RUN_4K_BENCHMARK=1`, `task-12266`, 1m47s):** **`PASS`** (`benchmark4KStatus: "COMPLETED"`):
   - `mp4Gate: PASS` (min SSIM `0.988615`, mean `0.990874`, `BIT_IDENTICAL_FRAMES`), `proresGate: PASS` (min SSIM `0.997648`, mean `0.997893`, `alphaPassed: true`, `BIT_IDENTICAL_FRAMES`).
   - `1080p30` (`90` frame): `8647 ms`, `10.41 fps` overall (`capture 21.41`, `encode 357.14`), peak Electron `695.66 MB`.
   - `4k30` (`3840x2160`, `30` frame): `8308 ms`, `3.61 fps` overall (`capture 5.71`, `encode 33.75`), peak Electron `741.30 MB`.
   - `4k60` (`3840x2160`, `60` frame): `14024 ms`, `4.28 fps` overall (`capture 7.55`, `encode 70.59`), peak Electron `727.31 MB`.
4. **Windows Packaging (`npm run package:win`, `task-12282`, 10m9s):** **`PASS`**:
   - `release/win-unpacked/MF Motion Gen.exe` (`app.asar` tanpa `poc/`/`tests/`, disertai `resources/bin/ffmpeg/` GPLv3, `resources/bin/chrome-headless-shell/`, `resources/deps-catalog/`, `THIRD_PARTY_LICENSES.txt`).
   - `release/MF-Motion-Gen-Setup-2.0.0-alpha.1-x64.exe` (`290,450,624` B) & `release/MF-Motion-Gen-Portable-2.0.0-alpha.1-x64.exe` (`259,813,693` B).
5. **Clean-PATH Packaged App Verification (`node scripts/verify-packaged-app.mjs`, `task-12372`, 31s):** **`PASS`**:
   - Dijalankan langsung dari `release/win-unpacked/MF Motion Gen.exe` (`app.isPackaged: true`) dengan `PATH` dibersihkan dari Chocolatey/FFmpeg, `HOME`/`APPDATA`/`LOCALAPPDATA`/`TEMP`/`cwd` terisolasi, & zero env override (`HYPERFRAMES_*` / `MF_CHROME_PATH`).
   - Terverifikasi: `depCatalogResolved: true` (`animejs@3.2.2`), **`Verify Export Parity` (`parityGateStatus: "PASS"`)** memakai FFmpeg/FFprobe bundled, `MP4` export (`3,876` B), save/reopen `.mfproj` (`10,151` B), `securityViolationCount: 0`, `consoleErrorCount: 0`.
   - **Batasan Kejujuran:** Pengujian bersih memakai simulasi env (`USERPROFILE` tetap profil Windows asli karena AppContainer Chrome di Windows menolak profil acak tanpa SID/ACL); instalasi & eksekusi NSIS Setup `.exe` pada **VM/PC Windows terpisah yang benar-benar bersih** serta **Authenticode code signing** (`signAndEditExecutable: false`) menjadi langkah final PO sebelum distribusi publik.
