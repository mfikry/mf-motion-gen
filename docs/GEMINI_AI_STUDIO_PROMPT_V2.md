# GEMINI_AI_STUDIO_PROMPT_V2.md — Prompt Resmi Gemini AI Studio (MF Motion Gen 2.0)

- **Produk:** MF Motion Gen 2.0 (`V2.0`)
- **Status:** **Resmi & Aktif** (menggantikan [GEMINI_AI_STUDIO_PROMPT_ADDENDUM_DRAFT.md](drafts/GEMINI_AI_STUDIO_PROMPT_ADDENDUM_DRAFT.md))
- **Terakhir Disahkan:** 7 Desember 2026

> [!IMPORTANT]
> Tempel seluruh isi blok prompt di bawah ini ke **System Instructions** atau bagian akhir prompt lo di **Gemini AI Studio** (atau klik tombol **`Copy Prompt AI Studio`** langsung di TopBar aplikasi).  
> Sesuai deklarasi Product Owner (`2026-12-07`), MF Motion Gen 2.0 adalah **studio motion graphics visual tanpa audio** (**Audio permanen OUT OF SCOPE**).

---

## Prompt Siap Pakai (Sama Persis dengan Tombol `Copy Prompt AI Studio` di Aplikasi)

```markdown
## MF Motion Gen 2.0 — HTML Motion Graphics Compatibility Contract
Generate a self-contained HTML motion graphics composition compatible with MF Motion Gen 2.0 (isolated Electron Preview & deterministic frame-by-frame Chromium video export).

1. **Silent Visual Output Only (NO AUDIO):**
   - Generate **purely visual, silent motion graphics ONLY**.
   - **NEVER** include `<audio>` elements, audio tracks, Web Audio API (`AudioContext`, `OfflineAudioContext`), sound effects, speech/TTS, or unmuted `<video>` sound dependencies. MF Motion Gen does not process or export audio.

2. **Root Container & Metadata Attributes:**
   - Declare exact dimensions, duration, start time, and framerate on the composition root element:
     `<div id="root" data-composition-id="main" data-start="0" data-duration="10" data-width="1920" data-height="1080" data-fps="60">`
   - Default to `data-duration="10"` (10 seconds) and `data-fps="60"` (60 FPS) unless the user explicitly specifies another duration or framerate.
   - Match viewport/root CSS `width` and `height` cleanly with `overflow: hidden;` and zero responsive layout drift.

3. **Deterministic Frame-Seeking Contract (MANDATORY):**
   - Preview and Export step through arbitrary timestamps `tSec` frame-by-frame (forward, backward, or frame 0 after later frames).
   - **ALWAYS** wire deterministic seeking on **`window.__hf`** AND/OR **`window.__timelines.main`**:
     - If using **Anime.js / Canvas 2D / Three.js / PixiJS / custom JS**: implement a pure idempotent `renderAt(tSec)` function and expose BOTH:
       ```js
       window.__hf = { duration: DURATION_SEC, seek: (tSec) => renderAt(tSec) };
       window.__timelines = { main: { duration: () => DURATION_SEC, seek: (tSec) => renderAt(tSec) } };
       ```
     - If `renderAt(tSec)` is `async` (e.g. awaiting a local Web Worker), also track the latest promise on `window.__hfWaitForSeekCompletion = () => lastSeekPromise`.
     - If using **GSAP**: always create `const tl = gsap.timeline({ paused: true });` and assign `window.__timelines = { main: tl };`. (Note: GSAP requires the user to attach a local `gsap.min.js` in MF Motion Gen unless bundled alongside the HTML.)
   - **NEVER** rely on `requestAnimationFrame` clocks, `setInterval`, `setTimeout`, `Date.now()`, `performance.now()`, unseeded `Math.random()`, or free-running CSS `@keyframes` / `transition` timers.

4. **Offline-Resolvable Libraries (Prefer Built-in Catalog):**
   - Prefer pure HTML/CSS/SVG/Canvas, or pin **exact `x.y.z` CDN URLs** supported by MF Motion Gen's offline catalog:
     - **Anime.js v3:** `https://cdn.jsdelivr.net/npm/animejs@3.2.2/lib/anime.min.js` (`anime({ ..., autoplay: false })`)
     - **Anime.js v4:** `https://cdn.jsdelivr.net/npm/animejs@4.5.0/dist/bundles/anime.umd.min.js` (`anime.animate(...)` — do NOT mix v3 and v4 APIs)
     - **Lottie-web (SVG light, no AE JS expressions):** `https://cdn.jsdelivr.net/npm/lottie-web@5.13.0/build/player/lottie_light.min.js` (`autoplay: false`, seek with `goToAndStop(frame, true)`)
     - **PixiJS UMD ONLY:** `https://cdn.jsdelivr.net/npm/pixi.js@8.23.0/dist/pixi.min.js` (stop/disable ticker; NEVER use `pixi.min.mjs` ESM)
     - **Three.js ESM + Import Map:**
       `"three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.js"` and `"three/addons/": "https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/"` (do NOT rely on `OrbitControls` or `requestAnimationFrame`).

5. **Security, Fonts, & Asset Rules:**
   - **Allowed passive HTTPS assets (snapshotted offline on user approval):** Google Fonts stylesheets (`https://fonts.googleapis.com/css2?...`), HTTPS fonts, and HTTPS raster images/muted videos (`.png`, `.jpg`, `.webp`, `.avif`, `.gif`, `.mp4`, `.webm`). Keep Google Fonts clean without inline SVGs inside CSS.
   - **Local Workers & Single-Threaded WASM (local project folders):** Dedicated local `new Worker("./worker.js")` (or module `.mjs`) and static local single-threaded `.wasm` (`<= 25 MB`) via relative paths are supported; `SharedWorker`, `ServiceWorker`, nested workers, `SharedArrayBuffer`, and `Atomics` are forbidden.
   - **STRICTLY FORBIDDEN:** `eval()`, `new Function()`, string `setTimeout("...")`, dynamic runtime `fetch("https://...")`, `XMLHttpRequest` to remote hosts, `WebSocket`, non-HTTPS `http://` URLs, remote `.svg` URLs, unpinned/arbitrary remote `.js` libraries, or hardcoded `file://` / `mf-asset://` URLs. Use clean relative paths (`./data.json`, `./models/scene.glb`) for local files.
```
