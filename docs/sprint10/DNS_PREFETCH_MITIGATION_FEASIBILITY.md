# DNS Prefetch Mitigation Feasibility Investigation — Candidate D (Sprint 10A)

**Tanggal:** 2026-12-03  
**Status:** Investigasi & PoC Terisolasi Selesai — **Belum ada kandidat *scoped* yang `VIABLE` untuk implementasi produksi**  
**Keputusan Produk Acuan:** **Candidate D — Offline-first** (`Online Preview` tetap *deferred* ke Phase 10D; `A3` dan `C2` tetap belum disetujui produksi)

---

## 1. Ringkasan Temuan `task-9541`

Pada verifikasi isolasi jaringan Candidate D (`task-9541`, [verify-network-isolation.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/poc/sprint10-candidate-d-isolation/verify-network-isolation.mjs)):

- Seluruh jalur payload jaringan Preview (`fetch`, `XMLHttpRequest`, `img`, `script`, `link`, `iframe`, `ws://`, `wss://`, redirect `302`, navigasi top-level, `127.0.0.1`, `localhost`, `[::1]`, dan LAN IPv4 `192.168.1.100`) **terbukti diblokir (`0` sentinel hits, `URL_REQUEST_START_JOB: 0`)**.
- Static HTML `<link rel="dns-prefetch">` dan `<link rel="preconnect">` ditolak lebih awal oleh `validateCompositionPreflight` (`EXTERNAL_NETWORK_DISALLOWED`).
- **Celah yang ditemukan (`ISO-DNS-01: FAIL`):** JavaScript dinamis di dalam komposisi yang lolos preflight dapat menyisipkan `<link rel="dns-prefetch" href="https://...">` secara runtime (`document.createElement("link")`), dan CSP (`default-src 'none'`) maupun `session.webRequest.onBeforeRequest` **tidak** mencegah Chromium memproses hint tersebut, sehingga memicu `HOST_RESOLVER_MANAGER_REQUEST`, `HOST_RESOLVER_SYSTEM_TASK`, `DNS_TRANSACTION_QUERY`, dan `DNS_TRANSACTION_ATTEMPT`.

**Tujuan investigasi ini:** menentukan apakah terdapat mekanisme yang **benar-benar tersedia di runtime** untuk mencegah *dynamic DNS prefetch* pada isolated Preview session tanpa merusak workflow offline dan tanpa memengaruhi perilaku global Studio (`defaultSession` / `StudioWindow`).

---

## 2. Runtime dan Environment

- **Electron:** `45.4.1`
- **Chromium:** `156.0.8078.100`
- **Node.js:** `v24.22.3`
- **OS:** Windows x64 (`win32`)
- **Render Engine / Producer Pinned:** `@hyperframes/engine@0.9.93`, `@hyperframes/producer@0.9.93`, `chrome-headless-shell@158.0.8127.36`
- **PoC Isolasi Baru:** [dns-mitigation-child.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/poc/sprint10-candidate-d-dns-mitigation/dns-mitigation-child.mjs), [run-mitigation-poc.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/poc/sprint10-candidate-d-dns-mitigation/run-mitigation-poc.mjs)

---

## 3. Tahap A — Mekanisme yang Diinvestigasi

Pemeriksaan langsung dilakukan terhadap [electron.d.ts](file:///f:/PROJECT/MF%20Motion%20Gen/node_modules/electron/electron.d.ts), string biner `node_modules/electron/dist/electron.exe`, dokumentasi Electron/Chromium, PoC historis `poc/sprint10-poc-next5/`, serta PoC runtime baru di `poc/sprint10-candidate-d-dns-mitigation/`:

| Mechanism | Scope | Availability (`Electron 45.4.1 / Chromium 156`) | Documentation / Sumber | Expected Effect | Side Effects | Confidence |
|---|---|---|---|---|---|---|
| `Session.webRequest.onBeforeRequest` | Session | Didukung (`electron.d.ts:20617`) | Electron `WebRequest` API; [networkPolicyManager.ts](file:///f:/PROJECT/MF%20Motion%20Gen/src/main/security/networkPolicyManager.ts) | Memblokir HTTP/HTTPS/WS/WSS resource requests | Nihil; **tidak mencegat `dns-prefetch`** | **TERBUKTI** |
| `Session.setProxy` (`socks5://127.0.0.1:<port>`, tanpa bypass) | Session | Didukung (`electron.d.ts:14383`) | Electron `Session.setProxy`; Chromium proxy docs | Mengalihkan request jaringan per-session ke SOCKS5 sink | Tidak memengaruhi `defaultSession`/`mf-asset://`; **tetap membocorkan `dns-prefetch`** | **TERBUKTI** |
| `Session.setProxy` (HTTP proxy `127.0.0.1:<port>`, tanpa bypass) | Session | Didukung (`electron.d.ts:14383`) | Electron `Session.setProxy` | Mengalihkan request HTTP/HTTPS per-session ke sink | Tidak memengaruhi `defaultSession`/`mf-asset://`; **tetap membocorkan `dns-prefetch`** | **TERBUKTI** |
| `Session` header `X-DNS-Prefetch-Control: off` + meta + CSP `prefetch-src 'none'` | Session / Document (`mf-asset://`) | Header & meta didukung parsial (`X-DNS-Prefetch-Control` ada di biner); `prefetch-src` deprecated | MDN / Chromium docs + biner `electron.exe` | Mematikan *implicit link hovering prefetch* | Nihil; **tidak menghentikan explicit `<link rel="dns-prefetch">`** | **TERBUKTI** |
| `WebPreferences.disableBlinkFeatures: "LinkPrefetch,Prerender2"` | WebContents | Didukung (`electron.d.ts:20400`); `LinkPrefetch` ada di biner | Electron `WebPreferences` | Mematikan Blink `<link rel="prefetch">` & prerender | Nihil pada offline; **tidak memblokir `<link rel="dns-prefetch">`** | **TERBUKTI** |
| Isolated Preload (`contextIsolation: true`) / Main-World JS DOM Hooks | WebContents / Renderer JS | Didukung (`electron.d.ts:20360`) | [investigate-child.mjs](file:///f:/PROJECT/MF%20Motion%20Gen/poc/sprint10-poc-next5/investigate-child.mjs) (`expB1`, `expB2`) | Menahan pembuatan/mutasi `<link rel="dns-prefetch">` di JS | Preload terisolasi tak bisa hook Main World; Main World mudah di-bypass via `iframe srcdoc` / `Attr` node | **TERBUKTI** |
| Chromium `Preferences` JSON (`dns_prefetching.enabled`, `net.network_prediction_options`) | Browser Context / Partition | **Tidak didukung di Electron embedder** (key absen di `electron.exe`) | Pemindaian biner `electron.exe` & PoC `M4_chrome_prefs` | Di Chrome penuh mematikan prefetcher; **diabaikan Electron** | Tidak efektif sama sekali di Electron `45.4.1` | **TERBUKTI** |
| `Session.setNetworkPredictionOptions` / `setDnsPrefetchingEnabled` | Session | **Tidak tersedia** di Electron `45.4.1` (`class Session`) | Inspeksi [electron.d.ts](file:///f:/PROJECT/MF%20Motion%20Gen/node_modules/electron/electron.d.ts#L14000-L14450) | — | API tidak ada pada Electron | **TERBUKTI** |
| CLI `--dns-prefetch-disable` & `--disable-preconnect` & `--disable-background-networking` | Process-wide | **Tidak tersedia** di biner `electron.exe` (`present=false`) | Pemindaian biner `electron.exe` + PoC-Next-5 baseline | Legacy Chromium switch (dihapus pada versi modern) | Tidak memblokir `dns-prefetch` | **TERBUKTI** |
| CLI `--disable-features=DnsPrefetchAndPreconnect,LinkPrefetch,NoStatePrefetch` | Process-wide | Switch didukung (`disable-features` & string ada di biner) | Pemindaian biner `electron.exe` + PoC `M6_disable_features` | Mengharap fitur predictor/prefetch mati | **Tetap memicu `dns-prefetch`** statis maupun dinamis | **TERBUKTI** |
| CLI A3 (`--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"`) | Process-wide | Didukung (`electron.exe`) | PoC-Next-5, `task-9268`, `task-9337`, `task-9386`, `task-9417` | Memetakan seluruh lookup ke `~NOTFOUND` | **Global**; memiliki kegagalan intermiten `RenderWorker`/`NetworkService` historis (`task-9233`, `0/3` di `task-9268`) | **TERBUKTI** *(belum stabil)* |
| `app.configureHostResolver` (`enableBuiltInResolver: false, secureDnsMode: "secure", secureDnsServers: []`, C2) | Process-wide (Browser Context) | Didukung (`electron.d.ts:1145`) | `task-9337` & PoC-Next-5 | Memblokir DNS query fixture eksternal | **Global**; **masih memicu `HOST_RESOLVER_SYSTEM_TASK` pada `wpad:80`** | **TERBUKTI** *(bukan zero-DNS)* |

---

## 4. Tahap B — Evaluasi Kandidat Mitigasi (Prioritas Scope)

1. **Prioritas 1 — Preview-Session Scoped (`M1_socks5_proxy`, `M1b_http_proxy_no_bypass`, `M2_xdns_prefetch_off_csp`):**
   - Tidak memengaruhi `StudioWindow`, `defaultSession`, `mf-asset://`, maupun offline Export (`4/4` offline DOM & export lulus).
   - **Hasil:** Ketiganya **gagal** menghentikan `dns-prefetch` statis, dinamis JS, maupun `<iframe srcdoc>`. Pada Chromium `156`, mekanisme preresolve `<link rel="dns-prefetch">` tetap memanggil `HostResolverManager` dan mengeksekusi `HOST_RESOLVER_SYSTEM_TASK` + `DNS_TRANSACTION_QUERY` meskipun session diarahkan ke SOCKS5 atau HTTP blackhole proxy.
2. **Prioritas 2 — WebContents Scoped (`M3_disable_blink_features`, `M5` DOM/Preload):**
   - `M3` (`disableBlinkFeatures: "LinkPrefetch,Prerender2"`) tidak memengaruhi `StudioWindow` maupun offline rendering, **tetapi gagal** menghentikan `<link rel="dns-prefetch">` (karena `LinkPrefetch` hanya mengontrol `<link rel="prefetch">`, bukan `dns-prefetch`).
   - Preload `contextIsolation: true` tidak bisa menyentuh DOM Main World; hook JS Main World mudah di-bypass (`<iframe srcdoc>`, pinjam prototipe realm iframe, atau `Attr` node).
3. **Prioritas 3 — Browser-Context / Partition Scoped (`M4_chrome_prefs`):**
   - Penulisan `dns_prefetching.enabled: false` dan `net.network_prediction_options: 2` ke `userData/Preferences` dan `Partitions/preview-.../Preferences` diabaikan Electron `45.4.1` karena Electron tidak memakai Chrome `PrefService` layer tersebut (**gagal**).
4. **Prioritas 4 — Process-wide (`M6_disable_features`, `A3`, `C2`):**
   - `M6` (`--disable-features=DnsPrefetchAndPreconnect,LinkPrefetch,NoStatePrefetch`) tetap membocorkan DNS prefetch statis, dinamis JS, dan `srcdoc`.
   - `A3` dan `C2` memengaruhi seluruh proses Electron (termasuk `StudioWindow`) dan tetap berstatus **tidak disetujui produksi** akibat isu reliabilitas historis `A3` (`task-9233`, `task-9268`) dan kebocoran `wpad:80` OS task pada `C2` (`task-9337`).

**Kesimpulan Tahap B:** Tidak ditemukan mekanisme *preview-session scoped*, *WebContents scoped*, maupun *partition scoped* yang mampu mencegah dynamic DNS prefetch di Electron `45.4.1` / Chromium `156`.

---

## 5. Hasil PoC Baseline versus Kandidat

### Metodologi & Temuan Konfounding Label DNS > 63 Byte (RFC 1035)
- Setiap run memakai hostname unik per jalur:
  - Jalur A (*Static HTML*): `dp-st-<tag>-<ts36>-<pid>.poc10.invalid`
  - Jalur B (*Dynamic JS*): `dp-dy-<tag>-<ts36>-<pid>.poc10.invalid`
  - Jalur B2 (*Dynamic `<iframe srcdoc>`*): `dp-if-<tag>-<ts36>-<pid>.poc10.invalid`
  - Kontrol Studio (`defaultSession`, `data:text/html`): `dp-sc-<tag>-<ts36>-<pid>.poc10.invalid`
- *(Catatan teknis penting dari validasi PoC: pada eksekusi awal `task-9600`/`task-9634`, hostname panjang `>63` karakter pada label pertama menyebabkan `HostResolverManager` gagal lokal dengan `ERR_NAME_NOT_RESOLVED` `-105` sebelum `CREATE_JOB` karena melanggar batas panjang label RFC 1035. Penyesuaian hostname ke label `<35` karakter di `task-9641` menghilangkan bias tersebut di semua 7 kondisi, termasuk kontrol `defaultSession`.)*

---

## 6. Bukti Chromium NetLog

### Tabel Hasil NetLog Aktual (`task-9641` — Confound-Free)

| Kandidat | Static (`dp-st-*`) *(Req / Sys / DnsQ)* | Dynamic JS (`dp-dy-*`) *(Req / Sys / DnsQ)* | `iframe srcdoc` (`dp-if-*`) *(Req / Sys / DnsQ)* | Studio Control (`defaultSession`) | Blackhole TCP Hits | Global NetLog (`Req / Sys / DnsTask / DnsQ`) |
|---|---|---|---|---|---|---|
| `baseline` | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `0` | `12 / 12 / 8 / 16` |
| `M1_socks5_proxy` (`SOCKS5 127.0.0.1`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `0` | `12 / 12 / 8 / 16` |
| `M1b_http_proxy_no_bypass` (`PROXY 127.0.0.1`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `0` | `10 / 10 / 8 / 16` |
| `M2_xdns_prefetch_off_csp` | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `0` | `12 / 12 / 8 / 16` |
| `M3_disable_blink_features` (`LinkPrefetch,Prerender2`) | `2 / 2 / 3` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `0` | `14 / 14 / 8 / 15` |
| `M4_chrome_prefs` (`Preferences` JSON) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `0` | `12 / 12 / 8 / 16` |
| `M6_disable_features` | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `2 / 2 / 4` (`-105`) | `0` | `12 / 12 / 8 / 16` |

- Pada inspeksi paket NetLog (`task-9634` `baseline`), Chromium mengirim `UDP_BYTES_SENT` (`80` byte DNS query `A` & `HTTPS`) menuju resolver (`1.1.1.1:53`), dengan `TCP_CONNECT: 0` dan `SSL_CONNECT: 0`.
- **Keterbatasan observasi OS/NIC:** pengukuran ini berasal dari Chromium NetLog internal (`HostResolver`, `HOST_RESOLVER_SYSTEM_TASK`, dan built-in `DNS_TRANSACTION_*`); tidak dilakukan *packet capture* level OS/NIC eksternal (seperti Wireshark/ETW) untuk mengaudit apakah OS DNS cache/resolver merilis paket tambahan di luar Chromium.

---

## 7. Offline Regression

Pada ke-7 run PoC (`task-9641` + `task-9600`):
- **Preview Offline (`mf-asset://`):** seluruh 7 kondisi memuat HTML lokal, CSS (`rgb(10, 22, 40)`), SVG lokal (`naturalWidth === 60`), dynamic `fetch("./assets/data.json")` (`OFFLINE_DYNAMIC_JSON_OK`), dan GSAP `seek(0.25)`.
- **Studio Isolation:** `defaultProxyPreserved === true` di seluruh 7 kandidat (`DIRECT`), `StudioWindow` tidak terpengaruh.
- **Offline Export (`task-9600`):** seluruh 7 kondisi menghasilkan export MP4 `status: "complete"`, `4426` bytes (`@hyperframes/producer@0.9.93`).
- *(Kompatibilitas penuh GSAP, Anime.js, Lottie, PixiJS, Three.js, serta Font/Folder/ZIP import pada `src/` saat ini telah lulus tanpa regresi pada `task-9523` [`npm run test:unit`, `sprint2`, `sprint4`, `sprint9`] dan `task-9528` [`sprint8`].)*

---

## 8. Trade-off dan Keterbatasan

*(Matriks di bawah membedakan tegas status bukti: `TERBUKTI`, `DIDUKUNG DOKUMENTASI`, `HIPOTESIS`, dan `BELUM DIKETAHUI`.)*

| Kandidat | Dynamic DNS Prefetch | Scope | Offline Regression | Studio Impact | Risiko | Verdict |
|---|---|---|---|---|---|---|
| `baseline` (Candidate D saat ini) | Gagal (`DNS_TRANSACTION_QUERY` & `SYSTEM_TASK` aktif) — **TERBUKTI** | Session + WebContents + Preflight | **PASS** (0 regresi) | Aman (terisolasi) | Kebocoran DNS spekulatif jika JS menyisipkan `<link rel="dns-prefetch">` | — *(baseline acuan)* |
| `M1_socks5_proxy` (`ses.setProxy` SOCKS5 sink) | Gagal (`2 / 2 / 4`) — **TERBUKTI** | Preview Session | **PASS** (`task-9600`) | Aman (`defaultProxyPreserved: true`) | Tidak mencegah `dns-prefetch`; kompleksitas proxy lokal tanpa manfaat DNS | **NOT VIABLE** |
| `M1b_http_proxy_no_bypass` (`ses.setProxy` HTTP sink) | Gagal (`2 / 2 / 4`) — **TERBUKTI** | Preview Session | **PASS** (`task-9600`) | Aman (`defaultProxyPreserved: true`) | Tidak mencegah `dns-prefetch` | **NOT VIABLE** |
| `M2_xdns_prefetch_off_csp` (`X-DNS-Prefetch-Control: off` + `prefetch-src 'none'`) | Gagal (`2 / 2 / 4`) — **TERBUKTI** | Preview Document (`mf-asset://`) | **PASS** (`task-9600`) | Aman | `X-DNS-Prefetch-Control` tidak menghentikan `<link rel="dns-prefetch">` eksplisit; `prefetch-src` tidak didukung Chromium 156 | **NOT VIABLE** |
| `M3_disable_blink_features` (`LinkPrefetch,Prerender2`) | Gagal (`2 / 2 / 4`) — **TERBUKTI** | Preview WebContents | **PASS** (`task-9600`) | Aman | Hanya menarget `<link rel="prefetch">`, bukan DNS prefetch | **NOT VIABLE** |
| `M4_chrome_prefs` (`Preferences` JSON) | Gagal (`2 / 2 / 4`) — **TERBUKTI** | Browser Context / Partition | **PASS** (`task-9600`) | Aman | Key `dns_prefetching` & `network_prediction_options` tidak ada di Electron `45.4.1` | **NOT VIABLE** |
| `M5` JS DOM hooks / Isolated Preload | Gagal pada `srcdoc`/realm bypass — **TERBUKTI** (`expB1`/`expB2`) | WebContents | Tidak dijalankan ulang | Aman | Mudah di-bypass via `<iframe srcdoc>`, pinjam prototipe, dan `Attr` node | **NOT VIABLE** |
| `M6_disable_features` / `--dns-prefetch-disable` | Gagal (`2 / 2 / 4`) — **TERBUKTI** | Process-wide | **PASS** (`task-9600`) | Switch global | `--dns-prefetch-disable` sudah tidak ada di Chromium 156; feature flags predictor tidak mematikan `<link rel="dns-prefetch">` | **NOT VIABLE** |
| **Pembanding historis:** `A3` (`--host-resolver-rules`) | Mencegah lookup (`0` `SYSTEM_TASK`, `0` `DNS_TRANSACTION_QUERY`) — **TERBUKTI** | **Process-wide** | `3/3` PASS di beberapa run, tetapi **0/3 di `task-9268`** & gagal di `task-9233` | Mengubah resolver seluruh proses (termasuk `localhost` Studio) | Kegagalan intermiten `RenderWorker`/`NetworkService` belum terpecahkan | **NOT VIABLE** *(terblokir stabilitas & scope global)* |
| **Pembanding historis:** `C2` (`configureHostResolver` secure no-server) | Mencegah lookup fixture — **TERBUKTI** (`task-9337`), **kecuali `wpad:80`** | **Process-wide** | **PASS** (`4/4`) | Mematikan DNS insecure untuk seluruh aplikasi | Bukan zero-DNS (`wpad` memicu `HOST_RESOLVER_SYSTEM_TASK`) & merusak DNS Studio jika ada kebutuhan online | **NOT VIABLE** *(bukan zero-DNS & global)* |

---

## 9. Rekomendasi Teknis

1. **Jangan menerapkan kandidat *workaround* (`M1`–`M6`) ke produksi**, karena seluruhnya **TERBUKTI tidak efektif** menghentikan `<link rel="dns-prefetch">` dinamis pada Electron `45.4.1` / Chromium `156.0.8078.100`.
2. **Jangan mengubah konfigurasi `A3`, `C2`, atau `--no-proxy-server` ke produksi** sebelum blocker stabilitas (`A3`) maupun dampak globalnya (`A3`/`C2`) diselesaikan.
3. **Opsi arsitektur jujur untuk evaluasi PO:**
   - **Opsi 1 (Risiko Terkontrol — pertahankan Candidate D apa adanya dengan mitigasi non-network):** Tetap menerima keterbatasan bahwa komposisi HTML/JS tidak tepercaya yang lolos static preflight hanya dapat mengeluarkan **query DNS spekulatif (`dns-prefetch`) dengan `0` koneksi TCP/TLS/HTTP/WS payload**, serta memperketat static analyzer/UX warning untuk pola DOM dinamis `dns-prefetch`.
   - **Opsi 2 (Kontrol Resolver Global bila Zero-Speculative-DNS Wajib Mutlak):** Jika syarat keamanan produk mewajibkan `0` query DNS spekulatif bahkan dari JS dinamis di Preview, mekanisme **per-session / per-WebContents Electron `45.4.1` tidak mencukupi**. Diperlukan keputusan arsitektur terpisah: misalnya investigasi akar `NetworkService`/worker pada **A3** dengan isolasi `RenderWorker` (atau *custom Chromium patch* / proses OS sandbox terpisah dengan firewall *network-namespace* tanpa jaringan sama sekali).

---

## 10. Keputusan yang Masih Membutuhkan Approval PO

1. Apakah **risiko residu *speculative DNS prefetch* dinamis JS** (tanpa koneksi TCP/TLS/HTTP apa pun ke luar) dapat **diterima sementara** di Sprint 10A di bawah Candidate D Offline-first agar offline studio tetap stabil tanpa menyentuh konfigurasi resolver global?
2. Atau apakah Sprint 10A mewajibkan **zero DNS prefetch mutlak** di runtime Preview — yang menuntut backlog khusus (isolasi OS/firewall, investigasi stabilitas A3 lanjutan, atau perubahan engine/Electron build) sebelum rilis?
