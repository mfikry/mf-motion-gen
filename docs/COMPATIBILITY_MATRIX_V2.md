# COMPATIBILITY_MATRIX_V2.md — Kontrak HTML & Kapabilitas Rilis MF Motion Gen 2.0

- **Produk:** MF Motion Gen 2.0 (`V2.0`)
- **Terakhir Disahkan:** 6 Desember 2026 (Phase 6 Release Readiness)

---

## 1. Alur Input & Import yang Didukung

| Mode Input | Dukungan V2.0 | Catatan Keamanan & Working Copy |
|---|---|---|
| **Paste HTML** | Didukung (`Working Copy` terisolasi) | Disimpan terisolasi di sesi sementara; file disk eksternal tidak tersentuh. |
| **Buka HTML / Batch HTML** | Didukung (`Original File` read-only best-effort, hingga `100` komposisi) | Perubahan dependency/snapshot selalu mempromosikan ke `Working Copy`. |
| **Import Folder / ZIP** | Didukung (custom zero-dep ZIP extractor) | Batas arsip: `<= 1,000` entri ZIP / `999` file project, `<= 500 MB`, anti-traversal/ADS/symlink. |
| **Project `.mfproj`** | Didukung (`schemaVersion = 2`, backward-compatible `v1`) | Menyimpan Working Copy, `.mf-deps/`, `.mf-snapshots/`, export settings, dan metadata parity/allowlist. |

---

## 2. Kontrak Animasi & Eksekusi Browser (Preview & Export)

| Kapabilitas | Status V2.0 | Syarat & Batasan |
|---|---|---|
| **Timeline Deterministik** | **Wajib** | Gunakan `window.__timelines.main` (GSAP `timeline({ paused: true })`) atau `window.__hf` (`seek(t)`, `duration`). Jangan mengandalkan `setInterval`/`setTimeout`/CSS keyframes wall-clock tanpa sinkronisasi timeline. |
| **Aset Lokal (`mf-asset://`)** | **Didukung** | Gambar, video/media lokal, JSON lokal (`fetch`), font lokal, dan file `.wasm` statis lokal (`<= 25 MB`, single-threaded). |
| **Offline Dependency Catalog** | **Didukung** | Bundled offline: `animejs@3.2.2`, `animejs@4.5.0`, `three@0.187.0`, `lottie-web@5.13.0`, `pixi.js@8.23.0` (`UMD`). On-demand curated (klik setuju): `three@0.187.0#GLTFLoader`. Manual local attach: GSAP (`.js` lokal milik user). |
| **Dedicated Local Web Worker** | **Didukung** | `new Worker("./local.js")` & module `.mjs` dengan HTTP `worker-src 'none'` (nested worker diblokir). `SharedWorker` & `ServiceWorker` diblokir permanen. |
| **Local Single-Threaded `.wasm`** | **Didukung** | `.wasm` statis lokal (`\0asm\x01\x00\x00\x00`, `<= 25 MB`) via `'wasm-unsafe-eval'`. `SharedArrayBuffer` / `Atomics` / WASM threads / `.tgz` `.wasm` diblokir. |
| **Aset Eksternal Pasif (`Phase 10D`)** | **Didukung via Offline Snapshot** | Google Fonts / stylesheet / font / gambar / media pasif `https://` diunduh Main Process (`PinnedDnsResolver`, `<= 25 MB`/file, `<= 150 MB`/sesi) setelah persetujuan UI eksplisit ke `.mf-snapshots/` + `snapshots.lock.json`. Preview & Export tetap 100% offline. |
| **Remote `.svg` / Remote `.js` / `http://`** | **Diblokir** | Tidak bisa di-bypass lewat snapshot allowlist. |
| **Dynamic Runtime `fetch()`/`ws://` Eksternal** | **Diblokir** | Preview & Export menggunakan default-deny network policy. |

---

## 3. Format Output Video (`V2.0` vs `V2.1 / Post-2.0`)

| Fitur | Status | Keterangan |
|---|---|---|
| **MP4 — H.264 (SDR)** | **V2.0 Supported** | Codec `h264`, preset `Draft`/`Standard`/`High` atau `CRF 0–51`. |
| **MOV — ProRes 4444 (`yuva444p12le` Alpha)** | **V2.0 Supported** | Alpha tervalidasi terhadap PNG 8-bit Chromium. |
| **WebM / VP9 Alpha** | **Ditunda ke V2.1+** | Belum diekspos di UI maupun parity gate V2.0. |
| **Audio / Suara (`<audio>`, WebAudio)** | **Out of Scope (Permanen)** | Sesuai deklarasi Product Owner (`2026-12-07`), MF Motion Gen adalah studio motion graphics visual murni tanpa audio. |
| **Standalone Canvas `renderFrame` Adapter** | **Ditunda ke V2.1+** | Canvas animasi di V2.0 menggunakan `window.__timelines` / `window.__hf` + `Verify Export Parity`. |
