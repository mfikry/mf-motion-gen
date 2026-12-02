# Glosarium Resmi UI Bahasa Indonesia — MF Motion Gen 2.0

Dokumen ini menjadi standar tunggal seluruh *user-facing UI copy* di **MF Motion Gen 2.0** berdasarkan keputusan final PO: **Bahasa Indonesia natural untuk instruksi, penjelasan, notifikasi, dan pesan error yang dipadukan dengan istilah teknis & workflow software berbahasa Inggris yang lazim dipakai praktisi motion graphics, video editing, dan developer.**

---

## 1. Kamus Terminologi Final (Revisi PO)

| Istilah Sebelumnya / Literal | Terminologi Final yang Dipakai | Lokasi Utama |
|---|---|---|
| Proyek | **Project** | TopBar, Komposisi Project, Dialog |
| Berkas | **File** | TopBar (`Tambah File HTML...`), Dialog, Kuota |
| Salinan Kerja | **Working Copy** | Chip Source, Paste HTML, Code Diff Inspector |
| Pohon Aset Lokal | **Aset Lokal** | Panel Kiri |
| Inspektor Ekspor | **Export Settings** | Panel Kanan |
| Penganalisis Statis Cerdas | **Code Analyzer** | Panel Kiri |
| Skala | **Zoom** | Viewport Header |
| Sesuai | **Fit** | Viewport Header |
| Siap Seek | **Preview Siap** | Viewport Header |
| FPS Ekspor | **Export FPS** | Export Settings |
| Preset Kualitas | **Quality Preset** | Export Settings (`Draft` / `Standard` / `High`) |
| Tujuan Output | **Folder Output** (`Pilih Folder...` / `Ganti Folder...` / `Folder sementara bawaan`) | Export Settings |
| Render & Ekspor | **Render & Export** | Export Settings |
| Antrean Render | **Render Queue** | Panel Kanan |
| Progres Render | **Render Progress** | Panel Kanan |
| Dependensi | **Dependencies** | Panel Kiri |
| Siapkan untuk Penggunaan Offline | **Resolve Offline** | Tombol Dependencies |
| Terapkan Perubahan | **Apply Changes** | Tombol Code Diff Inspector |
| Tinjau Perubahan | **Review Changes** | Banner Panduan Dependencies |
| Setujui & Unduh | **Approve & Download** | Kotak Persetujuan Download |
| Dependensi Berhasil Diterapkan | **Dependency Berhasil Diterapkan** | Panduan Dependencies Langkah 4 |
| Verifikasi Kesetaraan Pratinjau dan Ekspor | **Verify Export Parity** | Tombol & Panduan WebGL |
| Pratinjau | **Preview** | Seluruh UI & Panduan |
| Ekspor | **Export** | Export Settings, Parity, Log |
| Tidak Didukung untuk Ekspor | **Unsupported for Export** | Badge Readiness PixiJS ESM |
| Siap Dirender | **Render Ready** | Badge Readiness Offline |
| Perubahan Belum Disimpan | **Unsaved Changes** / **Unsaved Project** | Chip Status Project TopBar |
| Tersimpan | **Saved** | Chip Status Project TopBar |
| Tidak Ada Komposisi | **No Composition** | Viewport Header & Empty State |
| Belum Ada Dependensi Terdeteksi | **No Dependencies Detected** | Panel Dependencies |

---

## 2. Istilah Workflow & Status Pendukung

| Elemen UI | Copy Resmi |
|---|---|
| Status Project Kosong | `○ No Project` |
| Status Project Tersimpan | `📁 Project: <nama> · ✓ Saved` |
| Status Project Belum Disimpan | `● Unsaved Project` / `● Unsaved Changes` |
| Source Komposisi | `Original File`, `Working Copy`, `Working Copy (Modified)` |
| Tambah ke Project | `+ Tambahkan ke Project ▾` (`Tambah File HTML...`, `Tambah Folder...`, `Tambah File ZIP...`) |
| Import & Paste | `Buka HTML...`, `Import Folder...`, `Import ZIP...`, `Paste HTML` |
| Kategori Code Analyzer | `All`, `Persistent`, `Transient`, `Timeline Controlled`, `Media`, `Warning / Ambiguous` |
| Aksi Code Analyzer | `Inspect Element`, `Inspect & Diff`, `Analisis Ulang` |
| Kontrol Transport | `Putar` / `Jeda`, `Loop: Aktif / Mati`, `Marker: Aktif / Mati / Tidak Ada` |
| Status Antrean & Render | `Queued`, `Rendering`, `Completed`, `Failed`, `Cancelled` |
| Log & Keamanan | `Render Log Inspector`, `Export Log`, `Runtime Security Log` |
| Parity Check Readiness | `Render Ready`, `Preview Tersedia — Export Belum Diverifikasi`, `Unsupported for Export`, `Diblokir` |

---

## 3. Istilah Teknis & Kontrak Internal yang Wajib Dipertahankan

- **Workflow English Terms:** `Preview`, `Render`, `Export`, `Timeline`, `Frame`, `Keyframe`, `Marker`, `Loop`, `Zoom`, `Seek`, `Project`, `File`, `Import`, `Working Copy`, `Original File`, `Dependencies`, `Library`, `Cache`, `Analyzer`, `Parity Check`
- **Teknis & Runtime:** `FPS`, `Codec`, `H.264`, `MP4`, `MOV`, `ProRes`, `ProRes 4444`, `SDR`, `CRF`, `WebGL`, `JSON`, `HTML`, `CSS`, `JavaScript`, `Electron`, `Chrome`, `HyperFrames`, `FFmpeg`, `CSP`, `SHA-256`, `.mfproj`, `mf-asset://`
- **Library:** `Anime.js`, `Three.js`, `GLTFLoader`, `PixiJS`, `Lottie`, `GSAP`
- **Kode Error Mesin & Internal:** `PARITY_GATE_FAILED`, `PARITY_EVIDENCE_INVALID`, `UNSUPPORTED_FOR_EXPORT`, `MANUAL_PARITY_OVERRIDE_FORBIDDEN`, `EXTERNAL_NETWORK_DISALLOWED`, `PROJECT_INTEGRITY_MISMATCH`, `AUTHOR_CSP_META_OVERRIDDEN`, `PROJECT_CONTENT_LIMIT_EXCEEDED`, serta seluruh IPC channel dan schema `.mfproj`.
