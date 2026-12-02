import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startReadOnlyFixtureServer } from "./lib/http-fixture-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const pocRoot = path.join(repoRoot, "poc", "hyperframes-spike");
const fixturesDir = path.join(__dirname, "fixtures", "t5");
const artifactsDir = path.join(__dirname, "artifacts", "t5");
fs.mkdirSync(fixturesDir, { recursive: true });
fs.mkdirSync(artifactsDir, { recursive: true });

const ELECTRON_BIN = path.join(__dirname, "node_modules", "electron", "dist", "electron.exe");

/**
 * Prototype MF Motion Compatibility Adapter Bridge matching PHASE4_ARCHITECTURE_BLUEPRINT_DRAFT.md:
 * - Intercepts direct assignments via window.__timelines (Proxy + root setter)
 * - Intercepts window.timeline with descriptor preflight (configurable !== false) + try/catch
 * - Publishes window.__hf with dynamic duration getter and deterministic seek(t)
 */
const PROTOTYPE_ADAPTER_SCRIPT = `
(() => {
  const warnings = [];
  const trapEvents = [];
  let activeMainTimeline = null;

  function resolveTimelineFromStore(store) {
    if (!store || typeof store !== "object") return null;
    if (store.main && typeof store.main.seek === "function") return store.main;
    return null;
  }

  function makeTimelinesProxy(targetObj) {
    const obj = targetObj && typeof targetObj === "object" ? targetObj : {};
    return new Proxy(obj, {
      set(target, prop, value) {
        trapEvents.push({ via: "proxy_set", prop: String(prop) });
        const res = Reflect.set(target, prop, value);
        if (prop === "main") {
          if (value && typeof value.seek === "function") {
            activeMainTimeline = value;
          } else {
            warnings.push("[WARNING: UNSUPPORTED / AMBIGUOUS TIMELINE / CALLBACK DEPENDENCY] __timelines.main missing seek()");
          }
        } else {
          if (!target.main) {
            warnings.push("[WARNING: UNSUPPORTED / AMBIGUOUS TIMELINE / CALLBACK DEPENDENCY] registered key=" + String(prop) + " without 'main'");
          }
        }
        return res;
      },
      deleteProperty(target, prop) {
        if (prop === "main") activeMainTimeline = null;
        return Reflect.deleteProperty(target, prop);
      }
    });
  }

  let proxiedTimelines = makeTimelinesProxy(
    typeof window.__timelines === "object" && window.__timelines !== null ? window.__timelines : {}
  );
  activeMainTimeline = resolveTimelineFromStore(proxiedTimelines);

  try {
    Object.defineProperty(window, "__timelines", {
      configurable: true,
      enumerable: true,
      get() {
        return proxiedTimelines;
      },
      set(newVal) {
        if (!newVal || typeof newVal !== "object") {
          warnings.push("[WARNING: UNSUPPORTED / AMBIGUOUS TIMELINE / CALLBACK DEPENDENCY] __timelines assigned non-object");
          return;
        }
        proxiedTimelines = makeTimelinesProxy(newVal);
        const foundMain = resolveTimelineFromStore(newVal);
        if (foundMain) {
          activeMainTimeline = foundMain;
        } else {
          const keys = Object.keys(newVal);
          if (keys.length > 0) {
            warnings.push("[WARNING: UNSUPPORTED / AMBIGUOUS TIMELINE / CALLBACK DEPENDENCY] keys=" + keys.join(",") + " without 'main'");
          }
        }
      }
    });
  } catch (e) {
    warnings.push("[WARNING: UNSUPPORTED / NON-CONFIGURABLE TIMELINE PROPERTY] __timelines defineProperty failed: " + e.message);
  }

  // Preflight check before hooking window.timeline
  const timelineDesc = Object.getOwnPropertyDescriptor(window, "timeline");
  if (timelineDesc && timelineDesc.configurable === false) {
    warnings.push("[WARNING: UNSUPPORTED / NON-CONFIGURABLE TIMELINE PROPERTY] window.timeline is configurable: false; skipped safely without breaking __timelines");
  } else {
    try {
      let legacyTimeline = timelineDesc && "value" in timelineDesc ? timelineDesc.value : undefined;
      Object.defineProperty(window, "timeline", {
        configurable: true,
        enumerable: true,
        get() {
          return legacyTimeline;
        },
        set(val) {
          legacyTimeline = val;
          if (val && typeof val.seek === "function") {
            if (!proxiedTimelines.main) {
              proxiedTimelines.main = val;
            }
            activeMainTimeline = proxiedTimelines.main || val;
          } else {
            warnings.push("[WARNING: UNSUPPORTED / AMBIGUOUS TIMELINE / CALLBACK DEPENDENCY] window.timeline assigned non-seekable object");
          }
        }
      });
    } catch (e) {
      warnings.push("[WARNING: UNSUPPORTED / NON-CONFIGURABLE TIMELINE PROPERTY] window.timeline hook error: " + e.message);
    }
  }

  function getActiveTimeline() {
    if (proxiedTimelines && proxiedTimelines.main && typeof proxiedTimelines.main.seek === "function") {
      return proxiedTimelines.main;
    }
    return activeMainTimeline;
  }

  window.__hf = {
    get duration() {
      const tl = getActiveTimeline();
      if (!tl || typeof tl.duration !== "function") return 0;
      return tl.duration();
    },
    async seek(t) {
      const tl = getActiveTimeline();
      if (!tl || typeof tl.seek !== "function") {
        throw new Error("NO_ACTIVE_SEEKABLE_TIMELINE");
      }
      if (typeof tl.pause === "function") tl.pause();
      tl.seek(t, true);
      return tl.time();
    },
    __getDiagnostics() {
      return {
        hasActiveTimeline: Boolean(getActiveTimeline()),
        hasInterceptedSetEvent: trapEvents.length > 0 || Boolean(activeMainTimeline),
        trapEvents: [...trapEvents],
        warnings: [...warnings],
        keys: proxiedTimelines ? Object.keys(proxiedTimelines) : [],
      };
    }
  };

  window.addEventListener("load", () => {
    setTimeout(() => {
      if (!getActiveTimeline() && warnings.length === 0) {
        warnings.push("[WARNING: UNSUPPORTED / AMBIGUOUS TIMELINE / CALLBACK DEPENDENCY] No timeline registered on load (possible closed IIFE scope or uncaptured raw reference)");
      }
    }, 0);
  });
})();
`;

function buildHtml(bodyScript) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <script src="/assets/gsap.min.js"></script>
  <script>${PROTOTYPE_ADAPTER_SCRIPT}</script>
</head>
<body>
  <div id="box" style="width:100px;height:100px;background:#0af;"></div>
  <script>
${bodyScript}
  </script>
</body>
</html>`;
}

// Strict Case A–F fixtures + T5-Extra
const FIXTURES = [
  {
    id: "CaseA_whole_object_assignment",
    file: "case_a.html",
    description: "Case A: window.__timelines = { main: tl }",
    html: buildHtml(`
      const tl = gsap.timeline({ paused: true });
      tl.to("#box", { x: 400, duration: 4 });
      window.__timelines = { main: tl };
    `),
    verifyJs: `async () => {
      const dur = window.__hf.duration;
      const seekRes = await window.__hf.seek(2.0);
      const tx = getComputedStyle(document.getElementById("box")).transform;
      return { dur, seekRes, tx, diag: window.__hf.__getDiagnostics() };
    }`,
  },
  {
    id: "CaseB_nested_main_assignment",
    file: "case_b.html",
    description: "Case B: window.__timelines = {}; window.__timelines['main'] = tl",
    html: buildHtml(`
      window.__timelines = {};
      const tl = gsap.timeline({ paused: true });
      tl.to("#box", { x: 300, duration: 6 });
      window.__timelines["main"] = tl;
    `),
    verifyJs: `async () => {
      const dur = window.__hf.duration;
      const seekRes = await window.__hf.seek(3.0);
      const tx = getComputedStyle(document.getElementById("box")).transform;
      return { dur, seekRes, tx, diag: window.__hf.__getDiagnostics() };
    }`,
  },
  {
    id: "CaseC_post_registration_mutation",
    file: "case_c.html",
    description: "Case C: Timeline mutated with extra tween AFTER registration",
    html: buildHtml(`
      window.__timelines = {};
      const tl = gsap.timeline({ paused: true });
      tl.to("#box", { x: 200, duration: 2 });
      window.__timelines["main"] = tl;
      window.__initialDurationBeforeMutation = window.__hf.duration;
      tl.to("#box", { y: 150, duration: 5 });
    `),
    verifyJs: `async () => {
      const beforeMut = window.__initialDurationBeforeMutation;
      const dur = window.__hf.duration;
      const seekRes = await window.__hf.seek(5.5);
      const tx = getComputedStyle(document.getElementById("box")).transform;
      return { beforeMut, dur, seekRes, tx, diag: window.__hf.__getDiagnostics() };
    }`,
  },
  {
    id: "CaseD_late_registration_after_load",
    file: "case_d.html",
    description: "Case D: Late assignment after load for __timelines and window.timeline",
    html: buildHtml(`
      window.addEventListener("load", () => {
        setTimeout(() => {
          const tlMain = gsap.timeline({ paused: true });
          tlMain.to("#box", { x: 500, duration: 5 });
          window.__timelines["main"] = tlMain;

          const tlLegacy = gsap.timeline({ paused: true });
          tlLegacy.to("#box", { y: 250, duration: 7 });
          window.timeline = tlLegacy;
        }, 50);
      });
    `),
    verifyJs: `async () => {
      await new Promise(r => setTimeout(r, 150));
      const durWithBoth = window.__hf.duration;
      const seekMain = await window.__hf.seek(2.5);
      const txMain = getComputedStyle(document.getElementById("box")).transform;
      // Also test window.timeline standalone late assignment on clean sub-check:
      return { durWithBoth, seekMain, txMain, diag: window.__hf.__getDiagnostics() };
    }`,
  },
  {
    id: "CaseD_sub_window_timeline_only_after_load",
    file: "case_d_legacy.html",
    description: "Case D (sub-check): Late assignment after load via window.timeline only",
    html: buildHtml(`
      window.addEventListener("load", () => {
        setTimeout(() => {
          const tlLegacy = gsap.timeline({ paused: true });
          tlLegacy.to("#box", { x: 350, duration: 7 });
          window.timeline = tlLegacy;
        }, 50);
      });
    `),
    verifyJs: `async () => {
      await new Promise(r => setTimeout(r, 150));
      const dur = window.__hf.duration;
      const seekRes = await window.__hf.seek(3.5);
      const tx = getComputedStyle(document.getElementById("box")).transform;
      return { dur, seekRes, tx, diag: window.__hf.__getDiagnostics() };
    }`,
  },
  {
    id: "CaseE_ambiguous_registration_no_main",
    file: "case_e.html",
    description: "Case E: Ambiguous registration without 'main' (window.__timelines = { intro: tl })",
    html: buildHtml(`
      const tl = gsap.timeline({ paused: true });
      tl.to("#box", { x: 200, duration: 4 });
      window.__timelines = { intro: tl };
    `),
    verifyJs: `async () => {
      const dur = window.__hf.duration;
      let seekErr = null;
      try {
        await window.__hf.seek(1.0);
      } catch (e) {
        seekErr = e.message;
      }
      return { dur, seekErr, diag: window.__hf.__getDiagnostics() };
    }`,
  },
  {
    id: "CaseF1_cached_ref_to_original_window_timelines",
    file: "case_f1.html",
    description: "Case F1: Cache reference to original window.__timelines before Proxy, then mutate via old raw reference",
    html: `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <script src="/assets/gsap.min.js"></script>
  <script>
    // Original window.__timelines created and cached BEFORE adapter attaches Proxy
    window.__timelines = {};
    const __cachedOriginalTimelinesRef = window.__timelines;
    window.__cachedOriginalTimelinesRef_ref = __cachedOriginalTimelinesRef;
  </script>
  <script>${PROTOTYPE_ADAPTER_SCRIPT}</script>
</head>
<body>
  <div id="box" style="width:100px;height:100px;background:#0af;"></div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.to("#box", { x: 400, duration: 4 });
    // Nested assignment via pre-Proxy cached reference to original window.__timelines object:
    // This mutates the underlying backing object directly, bypassing Proxy 'set' trap!
    window.__cachedOriginalTimelinesRef_ref["main"] = tl;
  </script>
</body>
</html>`,
    verifyJs: `async () => {
      await new Promise(r => setTimeout(r, 80));
      const diag = window.__hf.__getDiagnostics();
      const dur = window.__hf.duration;
      const seekRes = await window.__hf.seek(2.0);
      return {
        proxySetTrapFired: diag.trapEvents.length > 0,
        trapEvents: diag.trapEvents,
        // Reading proxiedTimelines.main still sees backing target property even though Proxy set trap was bypassed:
        backingReadDuration: dur,
        backingReadSeekRes: seekRes,
        diag,
      };
    }`,
  },
  {
    id: "CaseF2_true_hidden_iife_closure",
    file: "case_f2.html",
    description: "Case F2: Timeline isolated inside private IIFE closure without any global exposure",
    html: buildHtml(`
      (() => {
        const privateTl = gsap.timeline({ paused: true });
        privateTl.to("#box", { x: 400, duration: 4 });
        // Intentionally NEVER assigned to window.__timelines, window.timeline, or any global ref
      })();
    `),
    verifyJs: `async () => {
      await new Promise(r => setTimeout(r, 80));
      const dur = window.__hf.duration;
      let seekErr = null;
      try {
        await window.__hf.seek(1.0);
      } catch (e) {
        seekErr = e.message;
      }
      return {
        dur,
        seekErr,
        diag: window.__hf.__getDiagnostics(),
      };
    }`,
  },
  {
    id: "CaseF3_non_configurable_window_timeline",
    file: "case_f3.html",
    description: "Case F3: window.timeline defined with configurable: false before adapter, verify __timelines survives",
    html: `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <script src="/assets/gsap.min.js"></script>
  <script>
    Object.defineProperty(window, "timeline", { configurable: false, writable: false, value: { locked: true } });
  </script>
  <script>${PROTOTYPE_ADAPTER_SCRIPT}</script>
</head>
<body>
  <div id="box" style="width:100px;height:100px;background:#0af;"></div>
  <script>
    const tlAlive = gsap.timeline({ paused: true });
    tlAlive.to("#box", { x: 120, duration: 3 });
    window.__timelines["main"] = tlAlive;
  </script>
</body>
</html>`,
    verifyJs: `async () => {
      await new Promise(r => setTimeout(r, 80));
      const durAfterValidMain = window.__hf.duration;
      const seekAfterValidMain = await window.__hf.seek(1.5);
      return {
        durAfterValidMain,
        seekAfterValidMain,
        diag: window.__hf.__getDiagnostics(),
      };
    }`,
  },
];

for (const fx of FIXTURES) {
  fs.writeFileSync(path.join(fixturesDir, fx.file), fx.html);
}

// Create small Electron runner script for T5
const runnerAppPath = path.join(fixturesDir, "_t5_electron_runner.cjs");
fs.writeFileSync(
  runnerAppPath,
  `const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");

const cases = JSON.parse(process.env.SPIKE_T5_CASES || "[]");
const baseUrl = process.env.SPIKE_BASE_URL;
const outFile = process.env.SPIKE_T5_OUT;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 720,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  const results = [];
  for (const c of cases) {
    await win.loadURL(baseUrl + c.path);
    const out = await win.webContents.executeJavaScript("(" + c.verifyJs + ")()");
    results.push({ id: c.id, description: c.description, result: out });
  }
  fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
  app.quit();
});
`
);

async function main() {
  const httpServer = await startReadOnlyFixtureServer({
    pocRoot,
    spikeFixturesRoot: path.join(__dirname, "fixtures"),
  });
  const outFile = path.join(artifactsDir, "t5_report.json");

  const runCases = [
    ...FIXTURES.map((f) => ({
      id: f.id,
      description: f.description,
      path: `/spike-fixtures/t5/${f.file}`,
      verifyJs: f.verifyJs,
    })),
    // T5-Extra: Round 1 & Round 2 read-only source HTML check with injected prototype adapter? Or native __hf check?
    // Let's test both raw HTML from Round 1 & Round 2 via adapter preload in separate sub-check!
  ];

  try {
    await new Promise((resolve, reject) => {
      const cleanEnv = {
        ...process.env,
        SPIKE_T5_CASES: JSON.stringify(runCases),
        SPIKE_BASE_URL: httpServer.baseUrl,
        SPIKE_T5_OUT: outFile,
      };
      delete cleanEnv.ELECTRON_RUN_AS_NODE;
      const child = spawn(ELECTRON_BIN, [runnerAppPath], {
        env: cleanEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let err = "";
      child.stderr.on("data", (d) => (err += d.toString("utf8")));
      child.once("exit", (code) => {
        if (code !== 0) reject(new Error(`T5 electron exited ${code}: ${err}`));
        else resolve();
      });
    });

    const results = JSON.parse(fs.readFileSync(outFile, "utf8"));
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await httpServer.close();
  }
}

main().catch((err) => {
  console.error("T5 FAILED:", err);
  process.exit(1);
});
