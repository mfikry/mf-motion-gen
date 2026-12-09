/**
 * Centralized Natural Indonesian + Technical English UI dictionary for MF Motion Gen 2.0.
 * Shared across Renderer (`studioApp.ts`) and Main Process (`studioIpcHandler.ts`,
 * `projectWorkspaceManager.ts`, `dependencyCoordinator.ts`, `compositionParityVerifier.ts`,
 * `renderLogStore.ts`).
 *
 * Bahasa Indonesia dipakai secara natural untuk instruksi, penjelasan, dan pesan error,
 * sedangkan istilah teknis/workflow standar (Preview, Render, Export, Timeline, Frame, Zoom,
 * Project, File, Working Copy, Original File, Dependencies, Library, Cache, Analyzer,
 * Parity Check, Render Ready, Saved, Unsaved Changes, dll.) dipertahankan dalam bahasa Inggris.
 */

export const UI_STRINGS = {
  appName: "MF MOTION GEN 2.1.4",

  // 1. TopBar & Status Project
  topBar: {
    noProject: "○ No Project",
    noProjectTitle: "Belum ada sesi project aktif",
    noComposition: "No Composition",
    previewIsolated: "Preview Terisolasi",
    preflightRejected: "Preflight Ditolak",
    sourceEmpty: "Source: -",
    sourcePrefix: "Source",
    sourceOriginalFile: "Original File",
    sourceWorkingCopy: "Working Copy",
    sourceWorkingCopyModified: "Working Copy (Modified)",
    statusUnsavedProject: "● Unsaved Project",
    statusUnsavedChanges: "● Unsaved Changes",
    statusSaved: "✓ Saved",
    projectChipPrefix: "📁 Project",
    compsSuffix: (count: number) => ` · ${count} komposisi`,
    openProjectBtn: "Buka Project...",
    openProjectTooltip: "Buka file project .mfproj (mengganti project aktif setelah konfirmasi)",
    saveBtn: "Simpan Project",
    saveAsBtn: "Save Project As...",
    openHtmlBtn: "Buka HTML...",
    openHtmlTooltip:
      "Buka 1 file HTML (Original File) atau pilih beberapa HTML sekaligus (Batch Project). Mengganti project aktif setelah konfirmasi.",
    importFolderBtn: "Import Folder...",
    importFolderTooltip: "Import folder berisi komposisi HTML (mengganti project aktif setelah konfirmasi)",
    importZipBtn: "Import ZIP...",
    importZipTooltip: "Import arsip ZIP project (mengganti project aktif setelah konfirmasi)",
    addToProjectBtn: "+ Tambahkan ke Project ▾",
    addToProjectTooltip:
      "Tambahkan file HTML, Folder, atau ZIP ke project aktif TANPA mengganti komposisi yang sudah ada",
    addMenuHeader: "Tambahkan ke Project Aktif",
    addMenuSub: "Komposisi yang ada tetap dipertahankan",
    addHtmlBtn: "Tambah File HTML...",
    addHtmlTooltip: "Tambahkan file HTML tanpa mengganti komposisi yang sudah ada",
    addFolderBtn: "Tambah Folder...",
    addFolderTooltip: "Tambahkan komposisi dari folder tanpa mengganti komposisi yang sudah ada",
    addZipBtn: "Tambah File ZIP...",
    addZipTooltip: "Tambahkan komposisi dari arsip ZIP tanpa mengganti komposisi yang sudah ada",
    pasteHtmlBtn: "Paste HTML",
    pasteHtmlTooltip: "Tempel kode HTML standalone sebagai Working Copy baru (mengganti project aktif setelah konfirmasi)",
    copyPromptBtn: "Copy Prompt AI Studio",
    copyPromptCopiedBtn: "✓ Prompt Tersalin",
    copyPromptTooltip:
      "Salin instruksi prompt Gemini AI Studio V2.0 (khusus motion visual tanpa audio) ke clipboard",
    tutorialBtn: "?",
    tutorialTooltip: "Jalankan ulang panduan interaktif fitur MF Motion Gen",
    closeSessionBtn: "Tutup Sesi",
    statusShowcaseDemo: "✨ Contoh Animasi",
    showcaseMenuBtn: "Contoh Animasi ▾",
    showcaseMenuTooltip: "Lihat daftar contoh animasi bawaan aplikasi (selain showcase utama)",
    showcaseMenuHeader: "Contoh Animasi",
    showcaseMenuSub: "Klik item untuk langsung preview tanpa setup manual",
    showcaseDefaultBtn: "↺ Putar Showcase Utama",
    showcaseEmptyList: "Belum ada file tambahan di folder contoh-hasil",
    showcaseNotFound: "File contoh animasi tidak ditemukan.",
  },

  onboarding: {
    skipBtn: "Lewati",
    prevBtn: "← Sebelumnya",
    nextBtn: "Lanjut →",
    finishBtn: "Selesai ✓",
    stepCounter: (step: number, total: number) => `Langkah ${step} / ${total}`,
    steps: [
      {
        title: "1. Copy Prompt AI Studio (60 FPS, Tanpa Audio)",
        body: "Mulai di sini untuk menyalin kontrak prompt resmi ke clipboard, lalu tempel di Gemini AI Studio agar hasil HTML otomatis punya metadata ukuran, default 60 FPS, dan seek deterministik.",
      },
      {
        title: "2. Import HTML, Folder, ZIP, atau Paste Kode",
        body: "Masukkan 1 file HTML, seluruh folder/ZIP (hingga 100 komposisi sekaligus), atau tempel kode langsung lewat Paste HTML. Semua file berjalan terisolasi tanpa mengubah file asli di disk.",
      },
      {
        title: "3. Daftar Komposisi Project & Inspektor",
        body: "Lihat seluruh komposisi yang di-import beserta status Preflight (Siap atau BLOK), resolusi, durasi, FPS, serta Aset Lokal masing-masing komposisi.",
      },
      {
        title: "4. Panel Dependencies & 1-Klik Approve Snapshot",
        body: "Kalau HTML memakai Google Fonts atau library CDN, cukup klik 'Approve & Snapshot Offline' (atau 'Approve & Snapshot Semua' kalau banyak file sekaligus) agar semuanya diunduh aman untuk dipakai offline.",
      },
      {
        title: "5. Preview Terisolasi & Timeline Scrubber",
        body: "Setelah preflight siap, preview tampil di sandbox offline. Pakai Play, Step Frame, atau geser timeline scrubber untuk memastikan setiap detik animasi presisi sebelum dirender.",
      },
      {
        title: "6. Ekspor Video MP4 / ProRes & Antrean Render",
        body: "Atur Quality Preset, Export FPS, dan Folder Output, lalu klik 'Render & Export' atau '+ Antrekan Semua'. Untuk Canvas/WebGL/Snapshot, klik 'Verify Export Parity' untuk memastikan frame Preview = Export.",
      },
      {
        title: "7. Simpan .mfproj & Ulangi Panduan Kapan Saja",
        body: "Simpan seluruh komposisi dan aset snapshot ke 1 file project .mfproj portabel. Kapan pun ingin melihat ulang panduan ini, tinggal klik tombol ikon tanda tanya (?) di menu atas.",
      },
    ],
  },

  licensing: {
    title: "Aktivasi Lisensi MF Motion Gen",
    subtitle: "Lisensi Per Perangkat — Lifetime atau Custom Hari (100% Offline)",
    machineLabel: "Kode Perangkat / Mesin Anda (klik untuk salin otomatis):",
    machineCopied: "✓ Kode Mesin Tersalin ke Clipboard!",
    waInstruction: (waNumber: string) =>
      `Hubungi Admin melalui WhatsApp ${waNumber} dan kirimkan Kode Perangkat di atas untuk meminta Kode Lisensi.`,
    copyWaBtn: "Salin No. WA",
    copyWaDone: "✓ No. WA Tersalin",
    openWaBtn: "Chat WA Admin",
    inputLabel: "Masukkan Kode Lisensi (MF2L-...):",
    inputPlaceholder: "Tempel atau ketik Kode Lisensi dari Admin di sini...",
    activateBtn: "Aktifkan Aplikasi",
    activatingBtn: "Memverifikasi...",
    statusBarLicensed: "Lisensi: Lifetime Aktif",
    statusBarTimed: (remainingLabel: string) => `Lisensi: Aktif (${remainingLabel})`,
    statusBarLocked: "Lisensi: Belum Aktif",
    statusBarExpired: "Lisensi: Kadaluwarsa",
    expiredBanner: (days: number | null | undefined, expiresText: string | null) =>
      `Masa aktif lisensi${days ? ` (${days} hari)` : ""} telah berakhir${expiresText ? ` pada ${expiresText}` : ""}. Masukkan kode lisensi baru dari Admin untuk melanjutkan.`,
    rollbackBanner:
      "Perubahan mundur pada jam sistem Windows terdeteksi. Kembalikan jam/tanggal ke waktu sebenarnya atau masukkan kode lisensi baru dari Admin.",
  },

  // 2. Project Management, Import, Composition Inspector, Aset Lokal
  leftPanel: {
    pasteTitle: "Paste HTML (Working Copy)",
    pastePlaceholder: "Tempel kode HTML lengkap yang siap offline di sini...",
    pasteLoadBtn: "Muat ke Working Copy",
    entryPickerTitle: "Pilih Kandidat Komposisi",
    entryPickerAddTitle: "Tambahkan Kandidat ke Project",
    entryPickerStandalone: "Standalone",
    entryPickerAll: "All",
    entryPickerNone: "Kosongkan",
    entryPickerHint: "Pilih file HTML yang terdeteksi sebelum di-import",
    entryPickerAddHint: "Pilih kandidat untuk ditambahkan ke project aktif (tanpa mengganti komposisi yang ada)",
    entryPickerFoundCount: (n: number) =>
      `${n} file HTML ditemukan. Centang entry standalone untuk di-import ke Working Copy terisolasi.`,
    entryPickerMustSelect: "Pilih minimal 1 file HTML terlebih dahulu sebelum melanjutkan import.",
    entryPickerCancel: "Batal",
    entryPickerConfirm: "Import Terpilih",
    entryPickerConfirmAdd: "Tambahkan Terpilih",
    batchStatusTitle: "Status Batch Import",
    batchHideBtn: "Sembunyikan",
    batchIdle: "Siap",
    batchProcessing: (label: string) => `Memproses: ${label}`,
    batchFinishedWithIssues: (okCount: number, total: number) =>
      `Selesai dengan kendala (${okCount}/${total} berhasil di-import)`,
    batchFinishedSuccess: (okCount: number, total: number) =>
      `Berhasil meng-import ${okCount} dari ${total} kandidat`,
    batchFailedSummary: (n: number) => `${n} gagal/dilewati`,
    compListTitle: "Komposisi Project",
    compWorkspaceHint: "Buka/Import mengganti project · + Tambahkan ke Project menyisipkan",
    noCompsInProject: "Belum ada komposisi dalam project",
    compRemoveBtn: "Hapus",
    compRemoveFailed: "Gagal menghapus komposisi. Pastikan tidak ada proses render yang mengunci project.",
    compSwitchFailed: "Gagal berpindah komposisi aktif. Periksa log atau coba muat ulang project.",
    inspectorTitle: "Composition Inspector",
    inspName: "Nama",
    inspSource: "Source",
    inspSha: "SHA-256 Source",
    inspOrigin: "Origin",
    inspDims: "Dimensi",
    inspFps: "FPS",
    inspDuration: "Durasi",
    inspFrames: "Total Frame",
    inspSourceOriginalSuffix: " [Asli Terjaga]",
    inspDirectFile: "File Langsung",
    inspSessionCopy: "Working Copy Sesi",
    inspUnknown: "Tidak Diketahui",
    assetTreeTitle: "Aset Lokal",
    refreshBtn: "Refresh",
    preflightLabel: "Preflight",
    preflightPassed: "Lolos",
    preflightBlocked: "Diblokir",
    noProjectLoaded: "Belum ada project dibuka",
    noPreflightBlockers: "Tidak ada kendala preflight",
    noAssetsFound: "Tidak ada aset lokal ditemukan",
    renderStatusLabels: {
      ready: "Siap",
      queued: "Dalam Antrean",
      rendering: "Sedang Render",
      rendered: "Sudah Dirender",
      failed: "Render Gagal",
      cancelled: "Dibatalkan",
    } as const,
  },

  // 3. Dependencies Panel & Workflow
  deps: {
    title: "Dependencies",
    statusLabel: "Status",
    quotaLabel: "Kuota",
    quotaInitial: "0 / 999 · 0 B / 500 MB",
    quotaFormat: (filesUsed: number, filesMax: number, usedStr: string, maxStr: string) =>
      `${filesUsed}/${filesMax} file · ${usedStr}/${maxStr}`,
    step1DefaultTitle: "Langkah 1 — Periksa Dependencies",
    promotionBanner:
      "File HTML asli di disk tidak akan diubah; sistem akan menyalinnya secara aman ke Working Copy terisolasi.",
    attachLocalBtn: "Attach Local Package...",
    verifyParityBtn: "Verify Export Parity",
    verifyParityBusyBtn: "Memverifikasi Parity Check...",
    consentHeader: "Persetujuan Download Diperlukan",
    consentCancelBtn: "Batal",
    consentApproveBtn: "Approve & Download",
    reviewChangesBtn: "Review Changes & Apply ↓",
    noDepsScanned: "No Dependencies Detected",
    noLockedPackages: "Belum ada dependency offline terkunci (.mf-deps)",
    pureOfflineComposition: "No Dependencies Detected (komposisi siap offline)",
    activeQueueLock: "Terkunci oleh Render Queue Aktif",
    resolveOfflineBtn: (pkg: string, ver: string | null) =>
      `Resolve Offline (${pkg}@${ver ?? ""})`,
    resolveCacheBtn: (pkg: string, ver: string | null) =>
      `Gunakan Cache (${pkg}@${ver ?? ""})`,
    downloadCuratedBtn: (pkg: string, ver: string | null) =>
      `Download Library (${pkg}@${ver ?? ""})...`,
    attachGsapBtn: "Attach GSAP Lokal (.js)...",
    attachCustomPkgBtn: (pkg: string) => `Attach ${pkg} Lokal...`,
    findingSourceBundled: (pkg: string, ver: string | null) =>
      `${pkg} ${ver ?? ""} tersedia di Bundled Catalog. Library ini membutuhkan Resolve Offline sebelum dapat digunakan.`,
    findingSourceCache: (pkg: string, ver: string | null) =>
      `${pkg} ${ver ?? ""} tersedia di Cache Lokal. Klik Gunakan Cache untuk meninjau perubahan pada Working Copy.`,
    findingSourceOnDemand: (host: string) =>
      `Tersedia melalui Curated Download (${host}). Klik Download Library lalu Approve & Download.`,
    findingSourceUserPkg:
      "Kebijakan: Ditunda / Manual — lampirkan file .js lokal milik Anda tanpa download otomatis.",
    lockedPackageRow: (pkg: string, ver: string, src: string, lic: string, fileCount: number) =>
      `${pkg}@${ver} [${src}] · ${lic} (${fileCount} file)`,
    uxStateLabels: {
      pure_offline_ready: "Siap Offline Murni",
      original_file_resolve_requires_promotion: "Original File — Resolve Membutuhkan Working Copy",
      bundled_catalog_available: "Tersedia di Bundled Catalog",
      cached_dependency_available: "Tersedia di Cache Lokal",
      on_demand_download_requires_approval: "Download Library Membutuhkan Persetujuan",
      gsap_deferred_by_policy: "GSAP Ditunda Sesuai Kebijakan",
      unknown_or_unlisted_dependency: "Dependency Tidak Dikenal / Tidak Terdaftar",
      local_json_fetch_verified: "Local JSON Fetch Terverifikasi",
      csp_or_runtime_compatibility_warning: "Peringatan Kompatibilitas CSP / Runtime",
      active_render_queue_lock: "Terkunci oleh Render Queue Aktif",
      project_quota_warning: "Peringatan Kuota Project",
      portable_mfproj_verified: "Project .mfproj Offline Terverifikasi",
    } as Record<string, string>,
    readinessLabels: {
      render_ready: { text: "Render Ready", pillClass: "pill pill-verified" },
      preview_available_export_not_verified: {
        text: "Preview Tersedia — Export Belum Diverifikasi",
        pillClass: "pill pill-queued",
      },
      unsupported_for_export: {
        text: "Unsupported for Export",
        pillClass: "pill pill-blocked",
      },
      blocked: { text: "Diblokir", pillClass: "pill pill-blocked" },
    } as Record<string, { text: string; pillClass: string }>,
    parityStageLabels: {
      preparing: "Menyiapkan",
      rendering_export: "Merender Export",
      capturing_preview: "Mengambil Frame Preview",
      comparing_frames: "Membandingkan Frame",
      verified: "Terverifikasi",
      failed: "Gagal",
    } as Record<string, string>,
    stepTitles: {
      parityRunning: (stageText: string) => `Parity Check — ${stageText}`,
      resolving: "Langkah 2 — Resolving Dependencies...",
      consentRequired: "Persetujuan Download Diperlukan",
      readyForReview: "Langkah 3 — Siap untuk Review Changes",
      actionFailed: "Gagal Menyiapkan Dependency",
      parityFailed: "Verify Export Parity Gagal",
      appliedSuccess: "Langkah 4 — Dependency Berhasil Diterapkan",
      step1Detected: "Langkah 1 — Dependency Terdeteksi",
      step1Cache: "Langkah 1 — Dependency Tersedia di Cache Lokal",
      step1OnDemand: "Langkah 1 — Library Tersedia untuk Download",
      step1Deferred: "Langkah 1 — Ditunda (Gunakan File Lokal)",
      blockedRef: "Referensi Dependency Diblokir",
      unsupportedExport: "Unsupported for Export (CSP Ketat)",
      verifyParityRequired: "Verify Export Parity Diperlukan",
      renderReadyOffline: "Render Ready — Terverifikasi Offline",
    },
    stepBodies: {
      parityDefault:
        "Menjalankan perbandingan frame Preview vs Export secara terisolasi. Tampilan Preview aktif tetap aman...",
      resolvingDefault: (pkgLabel: string) =>
        `Resolving ${pkgLabel}... Memeriksa Bundled Catalog / Cache Lokal dan menyiapkan diff HTML pada Working Copy...`,
      resolvingApproved: (pkgLabel: string) =>
        `Sedang mengunduh ${pkgLabel} setelah disetujui dan menyiapkan perubahan pada Working Copy...`,
      consentDetail: (cr: {
        packageName: string;
        version: string;
        sourceHost: string;
      }) =>
        `Library ${cr.packageName}@${cr.version} akan diunduh dari ${cr.sourceHost}. Klik Approve & Download di bawah, lalu review perubahan HTML sebelum Apply Changes.`,
      consentDetailBox: (cr: {
        reason: string;
        packageName: string;
        version: string;
        sizeStr: string;
        fileCount: number;
        license: string;
        sourceHost: string;
      }) =>
        `${cr.reason} · Library: ${cr.packageName}@${cr.version} · Ukuran: ${cr.sizeStr} (${cr.fileCount} file) · Lisensi: ${cr.license} · Host: ${cr.sourceHost}. Download hanya dimulai setelah Anda klik Approve & Download.`,
      readyForReview:
        "Dependency berhasil disiapkan. Review perubahan pada Code Diff Inspector di bawah sebelum Apply Changes.",
      actionFailed: (msg: string, pkgLabel?: string) =>
        `Gagal menyiapkan ${pkgLabel ?? "dependency"}: ${msg.replace(/\.+$/, "")}. Periksa koneksi internet, validitas file, atau klik Refresh untuk mencoba lagi.`,
      parityFailed: (msg: string) =>
        `Parity Check gagal: ${msg}. Status tetap Preview Tersedia — Export Belum Diverifikasi. Sesuaikan animasi atau Export Settings lalu klik Verify Export Parity kembali.`,
      appliedSuccess: (nextStep: string) =>
        `Dependency berhasil diterapkan dan lockfile dicatat. ${nextStep}`,
      appliedNextReady: "Preview sekarang siap diuji, lalu klik Render & Export.",
      appliedNextParity:
        "Preview sekarang siap diuji. Jalankan Verify Export Parity di atas untuk membuka status Render Ready.",
      appliedNextBlocked:
        "Periksa sisa dependency atau peringatan di bawah sebelum melakukan Render & Export.",
      step1Bundled: (pkg: string, ver: string) =>
        `${pkg} ${ver} tersedia di Bundled Catalog. Library ini membutuhkan Resolve Offline sebelum dapat digunakan.`,
      step1Cache: (pkg: string, ver: string) =>
        `${pkg} ${ver} sudah tersedia di Cache Lokal Anda. Klik Gunakan Cache lalu review perubahan sebelum Apply Changes.`,
      step1OnDemand: (pkg: string, ver: string, host: string) =>
        `${pkg} ${ver} membutuhkan download satu kali dari ${host}. Klik Download Library di bawah untuk memeriksa lisensi & ukuran.`,
      step1Deferred: (pkg: string) =>
        `${pkg} tidak diunduh otomatis sesuai kebijakan. Klik Attach GSAP Lokal / Attach Local Package untuk memakai file .js lokal milik Anda.`,
      blockedRef:
        "Komposisi ini menggunakan URL atau package eksternal yang belum didukung otomatis. Ganti dengan file lokal atau lampirkan package yang valid.",
      verifyParityPrompt:
        "Preview sudah aktif, namun Render & Export membutuhkan Verify Export Parity terlebih dahulu agar status menjadi Render Ready.",
      renderReadyPrompt:
        "Seluruh dependency dan aset lokal siap offline. Preview sekarang siap diuji, lalu klik Render & Export.",
    },
    parityNotes: {
      offlineVerified: "Komposisi siap digunakan offline dan sudah terverifikasi deterministik untuk render.",
      blockedDefault: "Diblokir oleh validasi preflight keamanan/aset offline.",
      pixiEsmUnsupported:
        "PixiJS ESM (pixi.min.mjs) tidak didukung pada runtime CSP ketat Sprint 9 (tanpa pendamping unsafe-eval ESM). Gunakan versi UMD pixi.min.js untuk Render Ready.",
      webglParityRequired:
        "Engine WebGL Three.js/PixiJS terdeteksi: Preview aktif, namun Export membutuhkan lolos Parity Check melalui tombol Verify Export Parity.",
      parityFailedPrefix: (err: string) => `Parity Check gagal: ${err}`,
    },
    externalSnapshot: {
      title: "Aset Eksternal & Snapshot Offline",
      approveBtn: "Approve & Snapshot Offline",
      approveAllBtn: (count: number) => `Approve & Snapshot Semua (${count})`,
      revokeBtn: "Cabut Allowlist",
      pendingLine: (hostCount: number, hosts: string) =>
        `${hostCount} domain eksternal pasif terdeteksi (${hosts}). Setujui allowlist exact host untuk snapshot lokal deterministik (HTTPS-only, zero remote JS/SVG).`,
      pendingProjectLine: (compCount: number, hostCount: number, hosts: string) =>
        `${compCount} komposisi belum di-snapshot (${hostCount} domain unik: ${hosts}). Setujui allowlist exact host untuk snapshot seluruh project sekaligus (HTTPS-only, zero remote JS/SVG).`,
      activeLine: (snapCount: number, hosts: string) =>
        `Snapshot offline aktif: ${snapCount} file tersimpan di Working Copy (.mf-snapshots). Allowlist: ${hosts || "-"}.`,
      taintWarnLine: (count: number) =>
        `Peringatan CORS: ${count} aset snapshot tidak memiliki header ACAO (missing_acao) saat Canvas/WebGL terdeteksi.`,
      busyLine: "Mengunduh & memverifikasi snapshot aset eksternal secara aman...",
      batchBusyLine: (done: number, total: number, title: string) =>
        `Menyiapkan snapshot offline (${done}/${total}): ${title}...`,
      batchCompletedLine: (okCount: number, totalCount: number) =>
        `Snapshot offline selesai untuk seluruh ${okCount}/${totalCount} komposisi.`,
      batchPartialLine: (okCount: number, totalCount: number, failCount: number) =>
        `Snapshot selesai sebagian: ${okCount}/${totalCount} berhasil, ${failCount} masih butuh perhatian.`,
    },
  },

  // 4. Code Analyzer & Code Diff Inspector
  analyzer: {
    title: "Code Analyzer",
    reAnalyzeBtn: "Analisis Ulang",
    filterAll: "All",
    filterPersistent: "Persistent",
    filterTransient: "Transient",
    filterTimeline: "Timeline Controlled",
    filterMedia: "Media",
    filterWarning: "Warning / Ambiguous",
    categoryPills: {
      PERSISTENT: "PERSISTENT",
      TRANSIENT: "TRANSIENT",
      TIMELINE_CONTROLLED: "TIMELINE",
      MEDIA: "MEDIA",
      WARNING_AMBIGUOUS: "WARNING / AMBIGUOUS",
    } as Record<string, string>,
    fixBadgeReady: "SIAP DIFF",
    fixBadgeManual: "TINJAU MANUAL",
    noFixHighConfidenceReady: "Perbaikan deterministik siap direview (khusus Working Copy).",
    noFixManualFallback: "TINJAU MANUAL: Tidak tersedia auto-fix aman untuk temuan ini.",
    noAnalysisRun: "Belum ada hasil analisis kode",
    noMatchingDiag: "Tidak ada temuan pada kategori ini",
    targetLabel: "Target",
    locationLabel: "Lokasi",
    confidenceLabel: "Keyakinan / Keparahan",
    inspectElementBtn: "Inspect Element",
    inspectElementTitle: (sel: string) => `Sorot ${sel} di dalam Preview terisolasi`,
    inspectElementDisabledTitle: "Inspect Element memerlukan sesi Preview aktif dan selector elemen",
    inspectDiffBtn: "Inspect & Diff",
    codeDiffTitle: "Code Diff Inspector",
    diffApplyBusyFix: "Menerapkan perbaikan ke Working Copy & menganalisis ulang...",
    diffApplyBusyDep: "Menyalin ke Working Copy & menerapkan perubahan dependency...",
    diffApplyFailed: "Gagal menerapkan perubahan pada Working Copy. Periksa pesan di atas atau muat ulang komposisi.",
    diffPreviewFailed: "Gagal menyiapkan diff perubahan dependency. Periksa detail error atau coba Refresh.",
    attachPkgFailed: "Gagal melampirkan package lokal. Pastikan file .js/.mjs/.zip valid dan tidak melebihi batas kuota.",
    cancelRevertBtn: "Batal / Revert",
    confirmApplyBtn: "Apply Changes (Working Copy)",
    hashNoteDep: (sha: string) =>
      `SHA-256 HTML Target: ${sha}... (Original File tetap aman; perubahan hanya diterapkan ke Working Copy)`,
    hashNoteStatic: (sha: string) =>
      `SHA-256 Working Copy: ${sha}... (Folder asli tidak diubah)`,
    inspectFound: (tag: string, x: number, y: number, w: number, h: number, disp: string, op: string) =>
      `Menyorot <${tag}> @ (${x}, ${y}) ${w}x${h} · display:${disp} opacity:${op}`,
    inspectNotFound: (sel: string) => `Elemen tidak ditemukan di DOM aktif: ${sel}`,
  },

  // 5. CenterPanel (Preview & Timeline)
  preview: {
    scaleLabel: "Zoom:",
    scaleFit: "Fit",
    noComposition: "No Composition",
    seekReady: "Preview Siap",
    noSeekContract: "Tidak Ada Kontrak Seek",
    emptyNote: "Buka file HTML atau Paste HTML untuk memulai Preview terisolasi",
    firstFrameTooltip: "Frame Pertama (Home)",
    prevFrameTooltip: "Frame Sebelumnya (Panah Kiri)",
    playBtn: "Putar",
    pauseBtn: "Jeda",
    playPauseTooltip: "Putar / Jeda (Spasi)",
    nextFrameTooltip: "Frame Berikutnya (Panah Kanan)",
    lastFrameTooltip: "Frame Terakhir (End)",
    loopOn: "Loop: Aktif",
    loopOff: "Loop: Mati",
    loopTooltip: "Putar Berulang (Loop)",
    snapOn: "Marker: Aktif",
    snapOff: "Marker: Mati",
    snapNoMarkers: "Marker: Tidak Ada",
    snapTooltip: "Tempel ke Keyframe/Marker (tersedia bila komposisi memiliki marker)",
    frameCounter: (cur: number, lastIdx: number, total: number) =>
      `Frame ${cur} / ${lastIdx} (${total}f)`,
    frameCounterEmpty: "Frame 0 / 0",
  },

  // 6. RightPanel (Export Settings, Render Progress, Render Queue, Logs, Security)
  exportPanel: {
    title: "Export Settings",
    formatLabel: "Format / Codec",
    formatMp4: "MP4 — H.264 (SDR)",
    formatMov: "MOV — ProRes 4444 (yuva444p12le Alpha)",
    qualityLabel: "Quality Preset",
    qualityDraft: "Draft",
    qualityStandard: "Standard",
    qualityHigh: "High",
    fpsLabel: "Export FPS",
    fpsSelectOption: "-- Pilih Export FPS --",
    fpsSourceOption: (fpsText: string) => `Sesuai Source (${fpsText})`,
    crfLabel: "H.264 CRF (0–51, opsional)",
    crfPlaceholder: "Default preset (mis. 18)",
    proresProfileLabel: "Profil ProRes",
    proresProfileVal: "4444 (tervalidasi)",
    proresNote: "Alpha tervalidasi terhadap PNG 8-bit Chromium. CRF tidak berlaku untuk ProRes.",
    outputDestLabel: "Folder Output",
    chooseFolderBtn: "Pilih Folder...",
    changeFolderBtn: "Ganti Folder...",
    defaultTempFolder: "Folder sementara bawaan",
    selectedOutputFallback: "Folder output terpilih",
    outputDirInaccessible: "Folder tidak dapat diakses. Pastikan folder masih ada dan coba pilih kembali.",
    outputDirNotWritable:
      "Tidak memiliki izin untuk menulis ke folder ini. Pilih folder lain yang dapat ditulis.",
    renderExportBtn: "Render & Export",
    addQueueBtn: "+ Queue",
    addQueueTooltip: "Masukkan komposisi aktif ke Render Queue tanpa memblokir render berjalan",
    cancelBtn: "Batal",
    queueAllValidBtn: "Masukkan Semua ke Queue",
    queueAllValidTooltip: "Masukkan semua komposisi valid ke Render Queue (melewati yang Source FPS-nya Tidak Diketahui)",
    needExportFpsError: "Pilih Export FPS terlebih dahulu sebelum render (Source FPS tidak diketahui).",
    needValidFpsError: "Pilih nilai Export FPS yang valid.",
    needValidCrfError: "Nilai CRF harus berupa angka bulat antara 0 sampai 51.",
    proresWarnBanner: (note: string) => `Catatan Alpha ProRes: ${note}`,
  },

  renderProgress: {
    title: "Render Progress",
    headerIdle: "IDLE",
    compLabel: "Komposisi",
    stageLabel: "Tahap",
    framesLabel: "Frame",
    elapsedLabel: "Durasi",
    throughputLabel: "Kecepatan / Estimasi",
    throughputEmpty: "T/A · Estimasi: T/A",
    batchCounts: (c: number, r: number, q: number, f: number) =>
      `Completed: ${c} · Rendering: ${r} · Queued: ${q} · Failed: ${f}`,
    unifiedBatchCounts: (
      total: number,
      c: number,
      r: number,
      q: number,
      w: number,
      f: number,
      cancel: number
    ) =>
      `Total: ${total} · Completed: ${c} · Rendering: ${r} · Queued: ${q} · Menunggu giliran: ${w} · Failed: ${f} · Cancelled: ${cancel}`,
    readyText: "Siap",
    stageIdle: "Idle",
    stageStarting: "Memulai",
    stageWorkerStarting: "Menyiapkan Worker",
    stageWorkerReady: "Worker Siap",
    stageProducerInit: "Menginisialisasi Producer",
    stageCompiling: "Mengompilasi Komposisi",
    stageBrowserLaunching: "Membuka Browser Render",
    stageLoadingComposition: "Memuat Komposisi",
    stageExecutingScripts: "Menjalankan Script",
    stageRegisteringTimeline: "Mendaftarkan Timeline",
    stageWaitingFirstFrame: "Menunggu Frame Pertama",
    stagePreparing: "Menyiapkan",
    stageCapturing: "Mengambil Frame",
    stageEncoding: "Encoding",
    stageEncodingFormat: (fmt: string) => `Encoding (${fmt})`,
    stageFinalizing: "Menyelesaikan",
    stageQueued: "Queued",
    stageCompleted: "Completed",
    stageCancelled: "Cancelled",
    stageFailed: "Failed",
    stageError: "Error",
    batchBannerRender: "RENDER",
    batchBannerBatch: "BATCH RENDER",
    batchBannerDone: "COMPLETED",
    batchBannerBatchComplete: "BATCH COMPLETED",
    batchBannerBatchCancelled: "BATCH CANCELLED",
    renderingItem: (name: string) => `Merender: ${name}`,
    renderingStage: (name: string, stage: string) => `Merender ${name} · ${stage}`,
    outcomeStarting: "Memulai proses render...",
    outcomeCompleted: (detail: string) => `Completed (${detail})`,
    outcomeAdvancing: "Render selesai; melanjutkan ke antrean berikutnya...",
    outcomeCancelled: (reason: string) => `Cancelled: ${reason}`,
    outcomeFailed: (name: string, msg: string) =>
      `Render Failed (${name})${msg ? `: ${msg}. Periksa Render Log Inspector untuk detail.` : ""}`,
    outcomeQueued: (title: string) => `Masuk Render Queue: ${title}`,
    queuedSummaryCount: (count: number) => `Berhasil memasukkan ${count} komposisi ke Render Queue`,
    queuedSummaryStaged: (total: number, queuedPending: number, cap: number, waiting: number) =>
      waiting > 0
        ? `Batch: ${total} komposisi · Antrean: ${queuedPending} / ${cap} · Menunggu giliran: ${waiting}`
        : `Berhasil memasukkan ${total} komposisi ke antrean render`,
    queuedSummarySkipped: (enq: number, skip: number, title: string, reason: string) =>
      `Masuk Antrean: ${enq}; dilewati ${skip} (${title}: ${reason})`,
    noValidToQueue: "Tidak ada komposisi yang memenuhi syarat untuk dimasukkan ke antrean render",
    openOutputBtn: "Buka Folder Output",
    cancelBatchBtn: "Batalkan Batch",
    batchOverviewLine: (total: number) => `Total: ${total} komposisi`,
    batchCapacityLine: (queuedPending: number, cap: number, rendering: number, waiting: number) =>
      `Antrean: ${queuedPending} / ${cap} · Sedang render: ${rendering} · Menunggu giliran: ${waiting}`,
    batchLiveCountersLine: (comp: number, rend: number, queued: number, wait: number, fail: number, cancel: number) =>
      `Completed: ${comp} · Rendering: ${rend} · Queued: ${queued} · Menunggu giliran: ${wait} · Failed: ${fail} · Cancelled: ${cancel}`,
    batchFeedingNextNote: (count: number) => `Memasukkan ${count} komposisi berikutnya...`,
    batchCancelledNote: (unsubmittedCancelled: number) =>
      unsubmittedCancelled > 0
        ? `Batch dibatalkan · ${unsubmittedCancelled} komposisi yang menunggu submission dihentikan.`
        : "Batch dibatalkan.",
    batchSummaryTitle: "Ringkasan Batch Render",
    batchSummaryLine: (total: number, comp: number, fail: number, cancel: number, skip: number, sec: string) =>
      `Total: ${total} | Completed: ${comp} | Failed: ${fail} | Cancelled: ${cancel} | Dilewati: ${skip} | Durasi: ${sec}s`,
    batchErrorLine: (err: string) => `Error: ${err}`,
    batchSkippedLine: (title: string, reason: string) => `[DILEWATI] ${title}: ${reason}`,
  },

  renderQueue: {
    title: "Render Queue",
    panelTitle: "Antrean Aktif (Render Queue)",
    clearCompletedBtn: "Bersihkan Selesai",
    emptyText: "Belum ada pekerjaan di Antrean Aktif",
    cancelBtn: "Batal",
    badgeShort: (q: number, a: number) => `Q:${q} R:${a}`,
    countsLine: (q: number, a: number, d: number, f: number, c: number, cap = 16) =>
      `Antrean: ${q} / ${cap} · Sedang render: ${a} · Completed: ${d} · Failed: ${f} · Cancelled: ${c}`,
    statusLabels: {
      queued: "Queued",
      rendering: "Rendering",
      completed: "Completed",
      complete: "Completed",
      failed: "Failed",
      cancelled: "Cancelled",
    } as Record<string, string>,
  },

  renderLogs: {
    title: "Render Log Inspector",
    noneSelected: "Tidak Ada",
    exportLogBtn: "Export Log",
    selectPrompt: "Pilih item di Render Queue untuk memeriksa log",
    noLogSelected: "Belum ada log render dipilih",
    logUnavailableShort: "Log tidak tersedia",
    logUnavailableDetail: "Log render tidak tersedia untuk pekerjaan ini",
    logUnavailableErr: (msg: string) => `Gagal memuat log render: ${msg}`,
    noEntriesYet: "Belum ada catatan log untuk pekerjaan ini",
    truncationWarn: (dropped: number, max: number) =>
      `Buffer log penuh (${dropped} entri lama prioritas rendah dihapus; maks ${max}).`,
    identityComp: "Komposisi",
    identityJobId: "Job ID",
    identitySessionId: "Session ID",
    identityStatus: "Status",
    identityStart: "Mulai",
    identityEnd: "Selesai",
    notStarted: "Belum mulai",
    stillRunning: "Berjalan",
    explicitSelectionRequired:
      "Pilih job render di Render Queue terlebih dahulu sebelum Export Log.",
    openingSaveDialog: "Membuka dialog Save As...",
    exportCanceled: "Export log dibatalkan (tidak ada file yang ditulis)",
    exportSuccess: (fileName: string) => `Log berhasil di-export: ${fileName}`,
    exportFailed: (err: string) => `Gagal meng-export log: ${err}. Pastikan folder tujuan dapat ditulis.`,
    exportError: (err: string) => `Gagal meng-export log: ${err}. Coba simpan ke folder lain.`,
  },

  security: {
    title: "Runtime Security Log",
    noViolations: "Tidak ada pelanggaran keamanan terdeteksi",
    boundaryLabel: "Terisolasi mf-asset:// · Offline",
  },

  statusBar: {
    loadingVersions: "Memuat versi runtime...",
    telemetryEmpty:
      "RAM Electron: T/A · RAM Worker Ekst: T/A · Render: T/A · Estimasi: T/A · Queue: 0/0",
    telemetryTooltip:
      "Pemakaian memori working set proses Electron via app.getAppMetrics(); RAM child eksternal bernilai T/A",
    versionsFormat: (hfEng: string, hfProd: string, el: string, chr: string) =>
      `Engine ${hfEng} · Producer ${hfProd} · Electron ${el} · Chrome ${chr}`,
    telemetryFormat: (elMem: string, rateText: string, etaText: string, active: number, queued: number) =>
      `RAM Electron: ${elMem} · RAM Worker Ekst: T/A · Render: ${rateText} · Estimasi: ${etaText} · Queue: ${active}/${queued}`,
    renderThroughputFormat: (rateText: string, etaText: string) => `${rateText} · Estimasi: ${etaText}`,
    captureFps: (v: number) => `Capture ${v} fps`,
    encodeFps: (v: number) => `Encode ${v} fps`,
    pastedCompDefaultTitle: "Komposisi Paste HTML",
  },

  // 7. Native Dialogs & Main Process Messages
  dialogs: {
    openHtmlTitle: "Pilih File HTML Komposisi",
    openBatchHtmlTitle: "Pilih File HTML untuk Batch Import",
    openFolderTitle: "Pilih Folder Project Komposisi",
    importZipTitle: "Import Arsip ZIP Project",
    addFolderTitle: "Tambahkan Komposisi Folder ke Project",
    addZipTitle: "Tambahkan Komposisi ZIP ke Project",
    addHtmlTitle: "Tambahkan File HTML ke Project",
    exportMovTitle: "Export Video ProRes 4444 MOV",
    exportMp4Title: "Export Video H.264 MP4",
    chooseOutputDirTitle: "Pilih Folder Output Render",
    saveProjectTitle: "Simpan Project MF Motion Gen",
    saveProjectAsTitle: "Save Project As — MF Motion Gen",
    openProjectTitle: "Buka Project MF Motion Gen",
    attachLocalPkgTitle: "Attach Local Package (.js, .mjs, atau .zip)",
    exportDiagLogTitle: "Export Log Diagnostik Render (Tersanitasi)",
    filterHtml: "Komposisi HTML (*.html, *.htm)",
    filterZip: "Arsip ZIP Project (*.zip)",
    filterMov: "QuickTime ProRes 4444 (*.mov)",
    filterMp4: "MPEG-4 H.264 (*.mp4)",
    filterMfproj: "Project MF Motion Gen (*.mfproj)",
    filterLocalPkg: "JavaScript atau Package ZIP (*.js, *.mjs, *.zip)",
    filterJson: "Log Diagnostik JSON (*.json)",
    actionOpenProject: "Buka Project",
    actionOpenHtml: "Buka HTML",
    actionImportFolder: "Import Folder",
    actionImportZip: "Import ZIP",
    actionLoadPaste: "Muat Paste HTML",
    actionCloseSession: "Tutup Sesi",
    actionCloseApp: "Tutup MF Motion Gen 2.0",
    guardUnsavedDetail: "Project saat ini memiliki Unsaved Changes yang belum disimpan.",
    guardQueueDetail: (count: number) =>
      `Render Queue memiliki ${count} pekerjaan aktif atau menunggu yang akan dibatalkan jika sesi ditutup.`,
    guardConfirmDirty: (actionLabel: string) => `Lanjutkan "${actionLabel}" tanpa menyimpan?`,
    guardConfirmQueueOnly: (actionLabel: string) =>
      `Batalkan Render Queue aktif lalu lanjutkan "${actionLabel}"?`,
    guardCancelBtn: "Batal",
    guardDiscardChangesBtn: "Buang Perubahan",
    guardDiscardQueueBtn: "Buang & Batalkan Queue",
    guardSaveContinueBtn: "Simpan & Lanjutkan",
    guardSaveQueueBtn: "Simpan & Batalkan Queue",
    guardCancelQueueContinueBtn: "Batalkan Queue & Lanjutkan",
  },

  mainMessages: {
    projectExceedsQuota:
      "Project melebihi batas kuota arsip (maks 999 file atau 500 MB). Kurangi jumlah aset atau komposisi lalu coba lagi.",
    candidatesFailedValidation:
      "Kandidat komposisi yang dipilih gagal lolos validasi preflight offline. Periksa detail blocker pada Aset Lokal.",
    failedPreflightValidation: "Gagal lolos validasi preflight offline.",
    exportFpsUnsetSkipped: "Export FPS belum dipilih (Source FPS Tidak Diketahui).",
    outputUnavailable: "File output tidak ditemukan atau sudah dipindahkan untuk jobId ini.",
    noActiveComposition: "Tidak ada komposisi aktif di workspace.",
    noActiveWorkspace: "Tidak ada project workspace yang sedang aktif.",
    compositionNotFound: (id: string) => `Komposisi "${id}" tidak ditemukan di project.`,
    cancelRendersBeforeResolve:
      "Batalkan atau tunggu pekerjaan di Render Queue selesai sebelum melakukan Resolve Offline.",
    cancelRendersBeforeAttach:
      "Batalkan atau tunggu pekerjaan di Render Queue selesai sebelum melampirkan package lokal.",
    cancelRendersBeforeApply:
      "Batalkan atau tunggu pekerjaan di Render Queue selesai sebelum klik Apply Changes.",
    depStatusUnavailable: "Status Dependencies tidak tersedia untuk komposisi ini.",
    depFindingNotFound: (id: string) => `Temuan dependency "${id}" tidak ditemukan.`,
    depNeedsLocalPkg:
      "Dependency ini memerlukan file package lokal (.js/.mjs/.zip) atau diblokir oleh kebijakan offline.",
    bundledNotFound: (pkg: string, ver: string) =>
      `Paket ${pkg}@${ver} tidak ditemukan pada Bundled Catalog.`,
    curatedPolicyMissing: (pkg: string, ver: string) =>
      `Kebijakan download terkurasi tidak tersedia untuk ${pkg}@${ver}.`,
    allowCuratedDownload: (displayName: string) => `Izinkan download terkurasi ${displayName}`,
    downloadCuratedSummary: (pkg: string, ver: string, entryRelPath: string) =>
      `Download library terkurasi ${pkg}@${ver} (${entryRelPath})`,
    pendingOpExpired:
      "Pratinjau diff dependency sudah kedaluwarsa; klik Resolve Offline kembali untuk membuat diff baru.",
    entryHtmlChangedSinceDiff:
      "File HTML utama berubah setelah diff dibuat; klik Refresh lalu tinjau ulang perubahan.",
    parityPreparingStage:
      "Menyiapkan export verifikasi terisolasi dan permukaan Preview offscreen...",
    parityExportRenderStage: (fmt: string) => `Merender frame verifikasi ${fmt}...`,
    parityExportIncomplete: (status: string) =>
      `Export verifikasi otomatis tidak selesai (status=${status}). Periksa Render Log untuk detail.`,
    parityCaptureSurfaceStage: "Membuka permukaan pengambilan Preview offscreen terisolasi...",
    parityCapturePreflightFailed:
      "Komposisi gagal lolos validasi preflight saat membuka Preview offscreen untuk Parity Check.",
    parityCaptureSessionInitFailed: "Sesi Preview offscreen gagal diinisialisasi saat Parity Check.",
    parityCaptureFrameStage: (label: string, idx: number) =>
      `Mengambil frame Preview offscreen ${label} (frame #${idx})...`,
    parityCompareFrameStage: (label: string, idx: number) =>
      `Membandingkan frame Preview vs Export ${label} (frame #${idx})...`,
    parityVerifiedStage: "Terverifikasi — Frame Preview dan Export lolos seluruh ambang Parity Check.",
    parityNeedsMount:
      "Buka sesi Preview untuk komposisi ini terlebih dahulu sebelum menjalankan Verify Export Parity.",
    parityNeedsPreflight:
      "Komposisi harus lolos validasi preflight offline sebelum menjalankan Verify Export Parity.",
    parityVerifyFailed:
      "Verify Export Parity gagal. Periksa kesesuaian animasi Preview vs Export lalu coba jalankan ulang.",
    unsupportedPixiEsmError:
      "UNSUPPORTED_FOR_EXPORT: PixiJS ESM (pixi.min.mjs) belum didukung pada runtime CSP ketat Sprint 9; ganti ke UMD pixi.min.js untuk Render Ready.",
    manualParityOverrideForbidden:
      "MANUAL_PARITY_OVERRIDE_FORBIDDEN: Status Render Ready tidak bisa diaktifkan secara manual; jalankan Verify Export Parity otomatis hingga lolos.",
    noRenderLogForJob: (jobId: string) => `Log render tidak ditemukan untuk job "${jobId}".`,
    failedSaveProject: "Gagal menyimpan file .mfproj. Periksa hak akses folder tujuan dan ruang penyimpanan.",
    failedOpenProject: "Gagal membuka file .mfproj. Pastikan file tidak rusak atau korup.",
    projectSavedWarning: (w: string) => `Project tersimpan dengan catatan (${w})`,
  },

  workspaceUi: {
    tabLeftProject: "Project & Aset",
    tabLeftDeps: "Dependencies",
    tabLeftAnalyzer: "Analyzer",
    tabRightExport: "Export",
    tabRightQueue: "Antrean",
    tabRightLogs: "Log",
    collapseLeftTooltip: "Sembunyikan / Tampilkan Panel Kiri",
    collapseRightTooltip: "Sembunyikan / Tampilkan Panel Kanan",
    emptyHeroTitle: "Studio Preview Terisolasi Siap",
    emptyHeroSub: "Buka file HTML atau Paste HTML untuk memulai Preview terisolasi",
    emptyHeroDropHint: "Atau seret & lepas file .html langsung ke area ini",
    toastPromptCopied: "Prompt AI Studio berhasil disalin ke clipboard.",
    toastProjectSaved: "Project .mfproj berhasil disimpan.",
    toastMachineCopied: "Kode Perangkat berhasil disalin.",
    toastWaCopied: "Nomor WhatsApp Admin disalin.",
    toastDropUnsupported: "Untuk Folder, ZIP, atau .mfproj silakan gunakan tombol Import Folder / Import ZIP / Buka Project.",
    toastDropReadError: "Gagal membaca file HTML yang dijatuhkan.",
  },
} as const;
