# DRAFT — Gemini AI Studio Prompt Addendum (MF Motion Gen 2.0 Sprint 9)

> **STATUS: SUPERSEDED (`2026-12-07`) — Gunakan [GEMINI_AI_STUDIO_PROMPT_V2.md](../GEMINI_AI_STUDIO_PROMPT_V2.md).**  
> Draft Sprint 9 ini masih membatasi Google Fonts/WASM dan menyebut `window.renderFrame` standalone tanpa kontrak `window.__hf.seek` / aturan no-audio V2.0.

---

## Draft A — Addendum Ringkas (Untuk Prompt Standar Gemini AI Studio)

```markdown
## MF Motion Gen 2.0 — Dependency & Local Data Compatibility Rules
- Write self-contained HTML animations runnable offline inside a sandboxed Electron preview and headless Chromium exporter.
- **Libraries:** Prefer vanilla CSS/SVG/Canvas, or use **Anime.js (`3.2.2` or `4.5.0` exact pin)**, **Three.js (`0.187.0` ESM + importmap)**, **Lottie-web (`5.13.0` `lottie_light.min.js` SVG build without AE expressions)**, or **PixiJS (`8.23.0`)**. When referencing CDNs from AI Studio, always pin exact `x.y.z` versions (for example `https://cdn.jsdelivr.net/npm/animejs@4.5.0/dist/bundles/anime.umd.min.js` or `https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.js`) so MF Motion Gen can resolve them offline.
- **Anime.js v3 vs v4 Warning:** Do NOT mix Anime.js v3 (`anime({...})`) and v4 (`anime.animate(...)`) APIs; pin the exact matching version.
- **Three.js Scope:** Use Three.js `0.187.0` core (`three/build/three.module.js`) or `GLTFLoader` (`examples/jsm/loaders/GLTFLoader.js`) with local `.glb` assets. Do NOT depend on `OrbitControls` for automated headless video exports.
- **GSAP Notice:** Avoid GSAP unless the user explicitly attaches local `gsap.min.js` inside MF Motion Gen.
- **Strict CSP & Determinism:** NEVER use `eval()`, `new Function()`, string-based `setTimeout("...")`, remote API calls (`fetch("https://...")`), `WebSocket`, Google Fonts URLs, `.wasm`, or unseeded `Math.random()`. Always expose deterministic paused seeking via `window.__timelines` / `window.__hf` or `window.renderFrame(tSec)` and declare `data-duration`, `data-fps`, `data-width`, `data-height` on the root element.
- **Local JSON & GLB Data:** If loading Lottie JSON, scene data, or `.glb` models via `fetch()` or `GLTFLoader`, only use relative local paths (e.g. `./data.json`, `./models/scene.glb`) alongside the HTML. Never hardcode `mf-asset://` or `file://` URLs.
```

---

## Draft B — Template Lanjutan (Three.js ESM + GLTFLoader / Lottie-light + Local JSON / PixiJS)

```markdown
## MF Motion Gen 2.0 — Advanced Three.js, Lottie & PixiJS Deterministic Contract
1. **Three.js (`0.187.0` Pinned ESM + Import Map):**
   - Declare an explicit `<script type="importmap">`:
     ```html
     <script type="importmap">
       {
         "imports": {
           "three": "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.js",
           "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/"
         }
       }
     </script>
     ```
   - Drive animation strictly via `window.renderFrame = (tSec) => { ... renderer.render(scene, camera); };` rather than `requestAnimationFrame` clocks.

2. **Lottie-web (`5.13.0` `lottie_light.min.js` + Local JSON):**
   - Reference `https://cdn.jsdelivr.net/npm/lottie-web@5.13.0/build/player/lottie_light.min.js` (no After Effects JavaScript expressions; strict CSP blocks `eval`).
   - Load `./animation.json` via relative `fetch('./animation.json')` or `path: './animation.json'`, set `autoplay: false`, and seek deterministically via `anim.goToAndStop(frame, true)`.

3. **PixiJS (`8.23.0`):**
   - Pin `https://cdn.jsdelivr.net/npm/pixi.js@8.23.0/dist/pixi.min.js`.
   - Disable automatic ticker loop and render deterministically inside `window.renderFrame(tSec)`.
```
