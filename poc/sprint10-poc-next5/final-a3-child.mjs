import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, WebContentsView, netLog, protocol, session } from "electron";

// Real compiled app modules from dist/ (read-only usage in isolated PoC)
import { registerCustomSchemes } from "../../dist/main/security/assetProtocolHandler.js";
import { registerCentralizedNetworkPolicy } from "../../dist/main/security/networkPolicyManager.js";
import { stageIsolatedFolderCopy } from "../../dist/main/import/projectImporter.js";
import { extractZipSecurely } from "../../dist/main/import/secureZipExtractor.js";
import { PreviewContainerManager } from "../../dist/main/preview/previewContainerManager.js";
import { CatalogService, resolveDefaultCatalogDir } from "../../dist/main/dependencies/catalogService.js";
import { MainDependencyCache } from "../../dist/main/dependencies/mainDependencyCache.js";
import { OnDemandDependencyResolver } from "../../dist/main/dependencies/onDemandResolver.js";
import { RenderCoordinator } from "../../dist/main/render/renderCoordinator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const caseArg = (process.argv.find((a) => a.startsWith("--case=")) ?? "").split("=")[1] ?? "run1-workflows";
const ruleArg = (process.argv.find((a) => a.startsWith("--rule=")) ?? "").slice("--rule=".length);
const uid = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;

const runDir = path.join(__dirname, `.run-final-${caseArg}-${process.pid}`);
fs.rmSync(runDir, { recursive: true, force: true });
fs.mkdirSync(runDir, { recursive: true });
app.setPath("userData", path.join(runDir, "ud"));
app.setPath("temp", path.join(runDir, "tmp"));
app.disableHardwareAcceleration();

if (ruleArg) {
  app.commandLine.appendSwitch("host-resolver-rules", ruleArg);
}

// Register production mf-asset:// scheme privileges
registerCustomSchemes();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (s, host = "127.0.0.1") =>
  new Promise((res, rej) => {
    s.once("error", rej);
    s.listen(0, host, () => res(s.address().port));
  });

// Minimal valid 2x2 PNG (transparent/cyan)
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQz0AEwMgAAEgRAwH8R07pAAAAAElFTkSuQmCC";

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildStoreZip(entries) {
  // Pure uncompressed ZIP (method 0) for isolated ZIP import validation
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const dataBuf = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, "utf8");
    const sum = crc32(dataBuf);
    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(0, 8);
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(sum, 14);
    localHdr.writeUInt32LE(dataBuf.length, 18);
    localHdr.writeUInt32LE(dataBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);
    locals.push(localHdr, nameBuf, dataBuf);

    const cHdr = Buffer.alloc(46);
    cHdr.writeUInt32LE(0x02014b50, 0);
    cHdr.writeUInt16LE(20, 4);
    cHdr.writeUInt16LE(20, 6);
    cHdr.writeUInt16LE(0, 8);
    cHdr.writeUInt16LE(0, 10);
    cHdr.writeUInt16LE(0, 12);
    cHdr.writeUInt16LE(0, 14);
    cHdr.writeUInt32LE(sum, 16);
    cHdr.writeUInt32LE(dataBuf.length, 20);
    cHdr.writeUInt32LE(dataBuf.length, 24);
    cHdr.writeUInt16LE(nameBuf.length, 28);
    cHdr.writeUInt16LE(0, 30);
    cHdr.writeUInt16LE(0, 32);
    cHdr.writeUInt16LE(0, 34);
    cHdr.writeUInt16LE(0, 36);
    cHdr.writeUInt32LE(0, 38);
    cHdr.writeUInt32LE(offset, 42);
    centrals.push(cHdr, nameBuf);

    offset += localHdr.length + nameBuf.length + dataBuf.length;
  }
  const cSize = centrals.reduce((a, b) => a + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function createBlackholeServer() {
  const hits = [];
  const server = net.createServer((socket) => {
    const rec = { remoteAddress: socket.remoteAddress, remotePort: socket.remotePort, ts: Date.now(), firstAscii: "" };
    hits.push(rec);
    socket.on("data", (buf) => {
      rec.firstAscii += buf.subarray(0, 120).toString("utf8").replace(/[^\x20-\x7e]/g, ".");
      socket.destroy();
    });
    socket.on("error", () => {});
    setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, 40);
  });
  return { server, hits };
}

function createRawSentinel(name) {
  const events = [];
  const server = net.createServer((socket) => {
    const rec = {
      name,
      remoteAddress: socket.remoteAddress,
      remotePort: socket.remotePort,
      ts: Date.now(),
      firstChunkHex: "",
      firstChunkAscii: "",
      isTlsClientHello: false,
    };
    events.push(rec);
    socket.once("data", (buf) => {
      rec.firstChunkHex = buf.subarray(0, 24).toString("hex");
      rec.firstChunkAscii = buf.subarray(0, 96).toString("utf8").replace(/[^\x20-\x7e]/g, ".");
      rec.isTlsClientHello = buf.length >= 3 && buf[0] === 0x16 && buf[1] === 0x03;
    });
    socket.on("error", () => {});
    setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, 100);
  });
  return { server, events };
}

function analyzeNetLog(netLogPath, trackedNeedles) {
  const parsed = JSON.parse(fs.readFileSync(netLogPath, "utf8"));
  const idToType = {};
  for (const [k, v] of Object.entries(parsed.constants?.logEventTypes ?? {})) idToType[v] = k;
  const events = parsed.events ?? [];

  const globalCounts = {
    HOST_RESOLVER_MANAGER_REQUEST: 0,
    HOST_RESOLVER_SYSTEM_TASK: 0,
    HOST_RESOLVER_DNS_TASK: 0,
    DNS_TRANSACTION_QUERY: 0,
    DNS_TRANSACTION_ATTEMPT: 0,
    DOH_EVENTS: 0,
    TCP_CONNECT: 0,
    SSL_CONNECT: 0,
  };
  const resolverRequests = [];
  const systemTasks = [];
  const dnsQueries = [];
  const dohEvents = [];
  const tcpAddresses = [];

  for (const ev of events) {
    const t = idToType[ev.type] ?? String(ev.type);
    if (t in globalCounts) globalCounts[t]++;
    if (t.includes("DOH") || t === "DNS_CONFIG_CHANGED" || JSON.stringify(ev.params ?? "").toLowerCase().includes("dns-query")) {
      if (t !== "DNS_CONFIG_CHANGED") globalCounts.DOH_EVENTS++;
      dohEvents.push({ type: t, sourceId: ev.source?.id, params: ev.params ?? null });
    }
    if (t === "HOST_RESOLVER_MANAGER_REQUEST" && ev.params) {
      resolverRequests.push({ sourceId: ev.source?.id, ...ev.params });
    }
    if (t === "HOST_RESOLVER_SYSTEM_TASK" && ev.params) {
      systemTasks.push({ sourceId: ev.source?.id, ...ev.params });
    }
    if (t === "DNS_TRANSACTION_QUERY" && ev.params?.qname) {
      dnsQueries.push({ qname: ev.params.qname, qtype: ev.params.qtype });
    }
    if (t === "TCP_CONNECT" && ev.params?.address_list) {
      tcpAddresses.push(...ev.params.address_list);
    }
  }

  const srcMap = new Map();
  for (const ev of events) {
    const s = ev.params ? JSON.stringify(ev.params) : "";
    for (const needle of trackedNeedles) {
      if (s.includes(needle) && ev.source?.id !== undefined) {
        if (!srcMap.has(ev.source.id)) srcMap.set(ev.source.id, new Set());
        srcMap.get(ev.source.id).add(needle);
      }
    }
  }

  const perNeedle = {};
  for (const needle of trackedNeedles) {
    perNeedle[needle] = { hostResolverReq: 0, systemTask: 0, dnsQuery: 0, dnsAttempt: 0, doh: 0, tcpConnect: 0, sslConnect: 0, errors: [] };
  }
  for (const ev of events) {
    const t = idToType[ev.type] ?? String(ev.type);
    const s = ev.params ? JSON.stringify(ev.params) : "";
    const linked = srcMap.get(ev.source?.id) ?? new Set();
    for (const needle of trackedNeedles) {
      if (!s.includes(needle) && !linked.has(needle)) continue;
      const b = perNeedle[needle];
      if (t === "HOST_RESOLVER_MANAGER_REQUEST") {
        b.hostResolverReq++;
        if (ev.params?.net_error !== undefined) b.errors.push(ev.params.net_error);
      } else if (t === "HOST_RESOLVER_SYSTEM_TASK") b.systemTask++;
      else if (t === "DNS_TRANSACTION_QUERY") b.dnsQuery++;
      else if (t === "DNS_TRANSACTION_ATTEMPT") b.dnsAttempt++;
      else if (t.includes("DOH")) b.doh++;
      else if (t === "TCP_CONNECT") b.tcpConnect++;
      else if (t === "SSL_CONNECT" || t === "SSL_CONNECT_JOB_CONNECT") b.sslConnect++;
    }
  }

  return {
    totalEvents: events.length,
    globalCounts,
    resolverRequests,
    systemTasks,
    dnsQueries,
    dohEvents: dohEvents.slice(0, 20),
    tcpAddresses: [...new Set(tcpAddresses)],
    perNeedle,
  };
}

// =========================================================================
// RUN 1: Real Application Workflows under A3 (MAP * ~NOTFOUND, EXCLUDE 127.0.0.1)
// =========================================================================
async function runCase1Workflows(win, netLogPath) {
  const results = {};

  // 1) Studio UI file:// load (src/renderer/index.html)
  const studioHtml = path.join(repoRoot, "src", "renderer", "index.html");
  await win.loadFile(studioHtml);
  results.studioFileLoad = {
    url: win.webContents.getURL(),
    title: await win.webContents.executeJavaScript("document.title"),
  };

  // 2) Build rich offline composition stage (CSS + WOFF + SVG + PNG + GSAP + ESM + .mf-deps)
  const folderSrc = path.join(runDir, "src-folder-comp");
  fs.mkdirSync(path.join(folderSrc, "assets"), { recursive: true });
  fs.mkdirSync(path.join(folderSrc, ".mf-deps", "demo-lib", "1.0.0"), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, "poc", "sprint10-gate0", "fixtures", "poc-wide.woff"), path.join(folderSrc, "assets", "wide.woff"));
  fs.copyFileSync(path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"), path.join(folderSrc, "assets", "gsap.min.js"));
  fs.writeFileSync(path.join(folderSrc, "assets", "tiny.png"), Buffer.from(TINY_PNG_B64, "base64"));
  fs.writeFileSync(
    path.join(folderSrc, "assets", "badge.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#22d3ee"/></svg>`
  );
  fs.writeFileSync(
    path.join(folderSrc, "assets", "style.css"),
    `@font-face { font-family: "PocWide"; src: url("./wide.woff") format("woff"); }
     #txt { font-family: "PocWide", sans-serif; color: rgb(12, 34, 56); }`
  );
  fs.writeFileSync(
    path.join(folderSrc, ".mf-deps", "demo-lib", "1.0.0", "index.mjs"),
    `export const DEP_VALUE = "MF_DEPS_OK";`
  );
  fs.writeFileSync(
    path.join(folderSrc, "assets", "userpkg.mjs"),
    `import { DEP_VALUE } from "../.mf-deps/demo-lib/1.0.0/index.mjs";
     window.__esmImported = DEP_VALUE;`
  );
  fs.writeFileSync(
    path.join(folderSrc, "index.html"),
    `<!doctype html><html><head>
      <meta charset="UTF-8"/>
      <link rel="stylesheet" href="./assets/style.css"/>
      <script src="./assets/gsap.min.js"></script>
      <script type="module" src="./assets/userpkg.mjs"></script>
    </head><body>
      <div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="640" data-height="360" data-fps="30">
        <div id="txt" style="font-size:24px;">WIDE</div>
        <img id="svgImg" src="./assets/badge.svg"/>
        <img id="pngImg" src="./assets/tiny.png"/>
        <div id="bar" style="position:absolute;left:0;top:100px;width:40px;height:40px;background:#38bdf8;"></div>
      </div>
      <script>
        window.__timelines = window.__timelines || {};
        const tl = gsap.timeline({ paused: true });
        tl.to("#bar", { x: 400, duration: 1, ease: "none" }, 0);
        window.__timelines["main"] = tl;
      </script>
    </body></html>`
  );

  // Stage folder copy using real projectImporter
  const stageParent = path.join(runDir, "stages", "folder-work");
  const stagedFolder = stageIsolatedFolderCopy(folderSrc, stageParent);
  const violations = [];
  const previewMgr = new PreviewContainerManager((ev) => violations.push(ev));
  previewMgr.attachHostWindow(win);

  // Also verify single-HTML import/paste localization
  const htmlPasteDir = path.join(runDir, "stages", "html-paste");
  fs.mkdirSync(htmlPasteDir, { recursive: true });
  fs.writeFileSync(
    path.join(htmlPasteDir, "index.html"),
    `<!doctype html><html><head><script src="./gsap.min.js"></script></head><body><div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="320" data-height="240" data-fps="30"><div id="hok">HTML_PASTE_OK</div></div><script>window.__timelines={main:gsap.timeline({paused:true})};</script></body></html>`
  );
  fs.copyFileSync(path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"), path.join(htmlPasteDir, "gsap.min.js"));
  const htmlOpenRes = await previewMgr.openVerifiedDirectory(htmlPasteDir, {
    importKind: "paste",
    sourceMode: "working_copy",
    ownedTempDir: htmlPasteDir,
  });
  const htmlDomText = htmlOpenRes.ok
    ? await previewMgr.getActiveSession().view.webContents.executeJavaScript(`document.getElementById("hok").textContent`)
    : null;
  results.htmlLocalPastePreview = { openOk: htmlOpenRes.ok, preflightErrors: htmlOpenRes.ok ? [] : htmlOpenRes.preflight.errors, htmlDomText };

  const openFolderRes = await previewMgr.openVerifiedDirectory(stagedFolder.workingDir, {
    importKind: "folder",
    sourceMode: "working_copy",
    ownedTempDir: stagedFolder.workingDir,
  });
  if (!openFolderRes.ok) {
    throw new Error("Folder openVerifiedDirectory failed: " + JSON.stringify(openFolderRes.preflight));
  }
  await sleep(300);

  const activeSes = previewMgr.getActiveSession();
  const folderDomCheck = await activeSes.view.webContents.executeJavaScript(`
    (async () => {
      await document.fonts.ready;
      const fonts = [...document.fonts].map(f => ({ family: f.family, status: f.status }));
      const cssColor = getComputedStyle(document.getElementById("txt")).color;
      const svgOk = document.getElementById("svgImg").naturalWidth === 80;
      const pngOk = document.getElementById("pngImg").naturalWidth === 2;
      const esmImported = window.__esmImported ?? null;
      return { fonts, cssColor, svgOk, pngOk, esmImported };
    })();
  `);

  // Timeline preview & scrubbing via real PreviewContainerManager.seekPreview()
  const seek0 = await previewMgr.seekPreview(activeSes.sessionId, 0);
  const x0 = await activeSes.view.webContents.executeJavaScript(`getComputedStyle(document.getElementById("bar")).transform`);
  const seek05 = await previewMgr.seekPreview(activeSes.sessionId, 0.5);
  const x05 = await activeSes.view.webContents.executeJavaScript(`getComputedStyle(document.getElementById("bar")).transform`);
  const seek10 = await previewMgr.seekPreview(activeSes.sessionId, 1.0);
  const x10 = await activeSes.view.webContents.executeJavaScript(`getComputedStyle(document.getElementById("bar")).transform`);

  results.folderPreviewAndTimeline = {
    openOk: openFolderRes.ok,
    origin: openFolderRes.ok ? openFolderRes.session.origin : null,
    localAssetCount: openFolderRes.ok ? openFolderRes.session.localAssets.length : 0,
    folderDomCheck,
    scrubbing: { seek0Time: seek0.currentTimeSec, x0, seek05Time: seek05.currentTimeSec, x05, seek10Time: seek10.currentTimeSec, x10 },
    violations,
  };

  // 3) ZIP Import via real secureZipExtractor + PreviewContainerManager
  const zipPath = path.join(runDir, "project.zip");
  const zipExtractDir = path.join(runDir, "zip-extracted");
  const zipBuf = buildStoreZip([
    { name: "index.html", data: `<!doctype html><html><head><script src="./gsap.min.js"></script></head><body><div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="320" data-height="240" data-fps="30"><div id="zok">ZIP_OK</div><img id="zsvg" src="./z.svg"/></div><script>window.__timelines={main:gsap.timeline({paused:true})};</script></body></html>` },
    { name: "z.svg", data: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#0f0"/></svg>` },
    { name: "gsap.min.js", data: fs.readFileSync(path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js")) },
  ]);
  fs.writeFileSync(zipPath, zipBuf);
  const zipExtract = await extractZipSecurely(zipPath, zipExtractDir);
  const zipPreview = await previewMgr.openVerifiedDirectory(zipExtractDir, {
    importKind: "zip",
    sourceMode: "working_copy",
    ownedTempDir: zipExtractDir,
  });
  await sleep(250);
  const zipDom = zipPreview.ok
    ? await previewMgr.getActiveSession().view.webContents.executeJavaScript(
        `({ text: document.getElementById("zok").textContent, svgOk: document.getElementById("zsvg").naturalWidth === 24 })`
      )
    : null;
  results.zipImportPreview = { fileCount: zipExtract.fileCount, openOk: zipPreview.ok, zipDom };

  await previewMgr.disposeActiveSession();

  // 4) Bundled Catalog + MainDependencyCache + OnDemandDependencyResolver check
  const catalog = new CatalogService(resolveDefaultCatalogDir());
  const manifest = catalog.loadManifest();
  const entries = manifest.packages;
  const bundledPkg = entries.find((e) => e.distributionMode === "bundled") ?? null;
  const onDemandPkg = entries.find((e) => e.distributionMode === "curated_on_demand") ?? null;
  const cacheDir = path.join(runDir, "dep-cache");
  const depCache = new MainDependencyCache(cacheDir);
  const onDemand = new OnDemandDependencyResolver(catalog, depCache);
  const candidateDesc = onDemandPkg
    ? onDemand.describeAllowlistedCandidate(onDemandPkg.packageName, onDemandPkg.version)
    : null;
  // Also verify Node.js Main process HTTP download (local 127.0.0.1 vs localhost) is unaffected by Chromium rules
  const localCdnSrv = http.createServer((_req, res) => { res.writeHead(200); res.end("MAIN_NODE_OK"); });
  const cdnPort = await listen(localCdnSrv);
  const mainFetch127 = await fetch(`http://127.0.0.1:${cdnPort}/x`).then((r) => r.text()).catch((e) => "ERR:" + e.message);
  const mainFetchLocalhost = await fetch(`http://localhost:${cdnPort}/x`).then((r) => r.text()).catch((e) => "ERR:" + e.message);
  localCdnSrv.closeAllConnections?.();
  localCdnSrv.close();
  results.catalogAndResolver = {
    catalogCount: entries.length,
    bundledSample: bundledPkg ? `${bundledPkg.packageName}@${bundledPkg.version}` : null,
    onDemandSample: onDemandPkg ? `${onDemandPkg.packageName}@${onDemandPkg.version}` : null,
    allowlistedCandidateFound: Boolean(candidateDesc),
    mainFetch127,
    mainFetchLocalhost,
  };

  // 5) Real Render Queue & Export Pipeline via RenderCoordinator + UtilityProcess + @hyperframes/producer
  const renderStage = path.join(runDir, "render-stage");
  fs.mkdirSync(path.join(renderStage, "assets"), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, "poc", "hyperframes-spike", "assets", "gsap.min.js"), path.join(renderStage, "assets", "gsap.min.js"));
  fs.writeFileSync(
    path.join(renderStage, "index.html"),
    `<!doctype html><html><head><meta charset="UTF-8"/><script src="./assets/gsap.min.js"></script></head>
     <body style="margin:0;width:320px;height:180px;background:#091326;overflow:hidden;">
       <div id="root" data-composition-id="main" data-start="0" data-duration="0.5" data-width="320" data-height="180" data-fps="30">
         <div id="box" style="width:40px;height:40px;background:#22d3ee;"></div>
       </div>
       <script>
         window.__timelines = { main: gsap.timeline({ paused: true }).to("#box", { x: 200, duration: 0.5, ease: "none" }, 0) };
       </script>
     </body></html>`
  );
  const renderOut = path.join(runDir, "render-out.mp4");
  const coordinator = new RenderCoordinator();
  const childCmds = [];
  const diagLogs = [];
  const renderOutcome = await coordinator.render(
    {
      jobId: `poc-a3-${uid}`,
      stageDir: renderStage,
      entryFile: "index.html",
      outputPath: renderOut,
      format: "mp4",
      quality: "standard",
      fps: { num: 30, den: 1 },
      sourceMode: "working_copy",
      strictness: "strict",
    },
    {
      onChildProcessTracked: (pid, cmd) => childCmds.push({ pid, cmd: String(cmd || "").slice(0, 160) }),
      onDiagnosticLog: (lvl, line, stageHint) => diagLogs.push({ lvl, line: String(line).slice(0, 200), stageHint }),
    }
  );
  await coordinator.shutdown();
  results.renderExport = {
    preflightOk: renderOutcome.preflight.ok,
    executionResult: renderOutcome.execution.result,
    diagLogs: diagLogs.slice(-15),
    mp4Exists: fs.existsSync(renderOut),
    mp4Bytes: fs.existsSync(renderOut) ? fs.statSync(renderOut).size : 0,
    childCmds,
  };

  // 6) Dev-mode localhost vs 127.0.0.1 probe inside Electron WebContents
  const devSrv = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<body>DEV_OK</body>"); });
  const devPort = await listen(devSrv);
  const devSes = session.fromPartition("dev-probe", { cache: false });
  const devView = new WebContentsView({ webPreferences: { session: devSes, contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(devView);
  let devLoad127 = "OK";
  try { await devView.webContents.loadURL(`http://127.0.0.1:${devPort}/`); } catch (e) { devLoad127 = `ERR:${e.code || e.message}`; }
  let devLoadLocalhost = "OK";
  try { await devView.webContents.loadURL(`http://localhost:${devPort}/`); } catch (e) { devLoadLocalhost = `ERR:${e.code || e.message}`; }
  devView.webContents.close();
  devSrv.closeAllConnections?.();
  devSrv.close();
  results.devServerComparison = { devLoad127, devLoadLocalhost };

  await sleep(200);
  await netLog.stopLogging();
  results.netLog = analyzeNetLog(netLogPath, ["localhost", "127.0.0.1", "~notfound"]);
  return results;
}

// =========================================================================
// RUN 2: Resolver Variants & Literal/Hostname/IPv6 Isolation Matrix
// =========================================================================
async function runCase2ResolverMatrix(win, netLogPath) {
  const http4 = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" }); res.end("IP4_OK"); });
  const http6 = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" }); res.end("IP6_OK"); });
  const p4 = await listen(http4, "127.0.0.1");
  let p6 = null;
  try { p6 = await listen(http6, "::1"); } catch {}

  const hPub = `pub-${caseArg}-${uid}.poc5.invalid`;
  const hDpStat = `dp-stat-${caseArg}-${uid}.poc5.invalid`;
  const hDpDyn = `dp-dyn-${caseArg}-${uid}.poc5.invalid`;

  // Note: NO webRequest & NO Blackhole here — isolating purely what --host-resolver-rules does!
  const ses = session.fromPartition(`r2-${caseArg}`, { cache: false });
  ses.protocol.handle("mf-asset", () =>
    new Response(
      `<!doctype html><html><head>
        <link rel="dns-prefetch" href="https://${hDpStat}">
        <link rel="dns-prefetch" href="https://localhost:${p4}">
      </head><body>R2<script>
        const l = document.createElement("link"); l.rel = "dns-prefetch"; l.href = "https://${hDpDyn}"; document.head.appendChild(l);
      </script></body></html>`,
      { status: 200, headers: { "Content-Type": "text/html" } }
    )
  );
  const v = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(v);
  await v.webContents.loadURL(`mf-asset://r2-${caseArg}/index.html`);
  await sleep(250);

  // Use AbortSignal.timeout(1200) on non-routable RFC5737/RFC3849 TEST-NET literal IPs so TCP attempt doesn't stall 21s!
  const probes = await v.webContents.executeJavaScript(`
    (async () => {
      const go = async (url) => {
        try {
          const r = await fetch(url, { signal: AbortSignal.timeout(1000) });
          return "OK:" + r.status + ":" + (await r.text());
        } catch (e) {
          return "ERR:" + e.name + ":" + e.message;
        }
      };
      return {
        fetchLocalhost: await go("http://localhost:${p4}/"),
        fetch127: await go("http://127.0.0.1:${p4}/"),
        fetchV6Loopback: ${p6 ? `await go("http://[::1]:${p6}/")` : `"NO_V6_LISTENER"`},
        fetchPubIpv4Literal: await go("https://203.0.113.1:443/"),
        fetchPubIpv6Literal: await go("https://[2001:db8::1]:443/"),
        fetchPubHost: await go("https://${hPub}/"),
      };
    })();
  `);

  await sleep(300);
  await netLog.stopLogging();
  v.webContents.close();
  http4.closeAllConnections?.(); http4.close();
  http6.closeAllConnections?.(); http6.close();

  const nl = analyzeNetLog(netLogPath, [hPub, hDpStat, hDpDyn, "localhost", "127.0.0.1", "::1", "203.0.113.1", "2001:db8::1", "~notfound"]);
  return { caseArg, ruleArg, p4, p6, probes, netLog: nl };
}

// =========================================================================
// RUN 3: Production Combination (webRequest default-deny + Blackhole <-loopback> + A3)
// =========================================================================
async function runCase3Combo(win, netLogPath) {
  const { server: bhSrv, hits: bhHits } = createBlackholeServer();
  const { server: httpSent, events: httpSentEvents } = createRawSentinel("http");
  const { server: httpsSent, events: httpsSentEvents } = createRawSentinel("https");
  const { server: v6Sent, events: v6SentEvents } = createRawSentinel("ipv6-loopback");
  const bhPort = await listen(bhSrv, "127.0.0.1");
  const pHttp = await listen(httpSent, "127.0.0.1");
  const pHttps = await listen(httpsSent, "127.0.0.1");
  let pV6 = null;
  try { pV6 = await listen(v6Sent, "::1"); } catch {}

  const hDpStat = `c3-dp-stat-${uid}.poc5.invalid`;
  const hDpDyn = `c3-dp-dyn-${uid}.poc5.invalid`;
  const hPcStat = `c3-pc-stat-${uid}.poc5.invalid`;
  const hPcDyn = `c3-pc-dyn-${uid}.poc5.invalid`;
  const hDirect = `c3-direct-${uid}.poc5.invalid`;

  // Mode A: Full production combo (webRequest default-deny + Blackhole <-loopback> + A3)
  const sesId = `combo-${uid}`;
  const sesA = session.fromPartition(`preview-${sesId}`, { cache: false });
  await sesA.setProxy({ mode: "fixed_servers", proxyRules: `127.0.0.1:${bhPort}`, proxyBypassRules: "<-loopback>" });
  const pcEventsA = [];
  sesA.on("preconnect", (_e, url, allowCredentials) => pcEventsA.push({ url, allowCredentials }));
  const violationsA = [];
  sesA.protocol.handle("mf-asset", () =>
    new Response(
      `<!doctype html><html><head>
        <link rel="dns-prefetch" href="https://${hDpStat}">
        <link rel="preconnect" href="https://${hPcStat}" crossorigin>
      </head><body>COMBO_A<script>
        const l1 = document.createElement("link"); l1.rel = "dns-prefetch"; l1.href = "https://${hDpDyn}"; document.head.appendChild(l1);
        const l2 = document.createElement("link"); l2.rel = "preconnect"; l2.href = "https://${hPcDyn}"; document.head.appendChild(l2);
      </script></body></html>`,
      { status: 200, headers: { "Content-Type": "text/html" } }
    )
  );
  registerCentralizedNetworkPolicy(sesA, sesId, "/index.html", (ev) => violationsA.push(ev));

  const vA = new WebContentsView({ webPreferences: { session: sesA, contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(vA);
  await vA.webContents.loadURL(`mf-asset://${sesId}/index.html`);
  await sleep(300);
  const directComboRes = await vA.webContents.executeJavaScript(`
    (async () => {
      const f = async (u) => fetch(u).then(r => "STATUS:" + r.status).catch(e => "ERR:" + e.name);
      return {
        extHost: await f("https://${hDirect}/a"),
        pubIpv4: await f("https://203.0.113.1:443/b"),
        pubIpv6: await f("https://[2001:db8::1]:443/c"),
        loop127Http: await f("http://127.0.0.1:${pHttp}/d"),
        loop127Https: await f("https://127.0.0.1:${pHttps}/e"),
        loopV6: ${pV6 ? `await f("http://[::1]:${pV6}/f")` : `"NO_V6"`},
        loopLocalhost: await f("http://localhost:${pHttp}/g"),
      };
    })();
  `);

  // Mode B: Bypass-webRequest stress check (Blackhole <-loopback> + A3 WITHOUT webRequest!)
  // Proves defense-in-depth for IPv4/IPv6 literals & loopback [::1] even if renderer hypothetically escaped webRequest
  const sesB = session.fromPartition(`combo-bhonly-${uid}`, { cache: false });
  await sesB.setProxy({ mode: "fixed_servers", proxyRules: `127.0.0.1:${bhPort}`, proxyBypassRules: "<-loopback>" });
  sesB.protocol.handle("mf-asset", () => new Response("<!doctype html><html><body>BH_ONLY</body></html>", { status: 200, headers: { "Content-Type": "text/html" } }));
  const vB = new WebContentsView({ webPreferences: { session: sesB, contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(vB);
  await vB.webContents.loadURL(`mf-asset://bhonly-${uid}/index.html`);
  const bhStartIdx = bhHits.length;
  const bhOnlyRes = await vB.webContents.executeJavaScript(`
    (async () => {
      const f = async (u) => fetch(u, { signal: AbortSignal.timeout(1000) }).then(r => "STATUS:" + r.status).catch(e => "ERR:" + e.name);
      return {
        pubIpv4: await f("https://203.0.113.1:443/x"),
        pubIpv6: await f("https://[2001:db8::1]:443/y"),
        loop127: await f("https://127.0.0.1:${pHttps}/z"),
        loopV6: ${pV6 ? `await f("http://[::1]:${pV6}/w")` : `"NO_V6"`},
        extHost: await f("https://${hDirect}/q"),
      };
    })();
  `);

  await sleep(300);
  await netLog.stopLogging();
  vA.webContents.close(); vB.webContents.close();
  bhSrv.close(); httpSent.close(); httpsSent.close(); v6Sent.close();

  const nl = analyzeNetLog(netLogPath, [hDpStat, hDpDyn, hPcStat, hPcDyn, hDirect, "203.0.113.1", "2001:db8::1", "127.0.0.1", "::1", "~notfound"]);
  return {
    ruleArg,
    fullCombo: {
      directComboRes,
      blockedByWebRequestCount: violationsA.length,
      blockedUrls: violationsA.map((v) => v.url),
      pcEventsA,
      blackholeHitsDuringCombo: bhHits.slice(0, bhStartIdx),
    },
    defenseInDepthWithoutWebRequest: {
      bhOnlyRes,
      blackholeHits: bhHits.slice(bhStartIdx),
    },
    sentinels: {
      httpSentCount: httpSentEvents.length,
      httpsSentCount: httpsSentEvents.length,
      v6SentCount: v6SentEvents.length,
    },
    netLog: nl,
  };
}

// =========================================================================
// RUN 4: Limited C2 DoH Evaluation
// =========================================================================
async function runCase4Doh(win, netLogPath) {
  // Local HTTPS sentinel acting as a mock DoH endpoint + raw TLS detector
  const { server: dohSent, events: dohSentEvents } = createRawSentinel("mock-doh-sentinel");
  const dohPort = await listen(dohSent, "127.0.0.1");

  let cfgApplied = null;
  let cfgErr = null;
  if (caseArg === "run4-doh-autolocal") {
    cfgApplied = { enableBuiltInResolver: true, secureDnsMode: "automatic", secureDnsServers: [`https://127.0.0.1:${dohPort}/dns-query`] };
  } else if (caseArg === "run4-doh-sec-bfalse") {
    cfgApplied = { enableBuiltInResolver: false, secureDnsMode: "secure", secureDnsServers: [] };
  } else if (caseArg === "run4-doh-sec-btrue") {
    cfgApplied = { enableBuiltInResolver: true, secureDnsMode: "secure", secureDnsServers: [] };
  } else if (caseArg === "run4-doh-auto-bfalse") {
    cfgApplied = { enableBuiltInResolver: false, secureDnsMode: "automatic", secureDnsServers: [] };
  }
  if (cfgApplied) {
    try { app.configureHostResolver(cfgApplied); } catch (e) { cfgErr = String(e?.message || e); }
  }

  const hUnknown = `c2-unk-${caseArg}-${uid}.poc5.invalid`;
  const hSecondUnk = `c2-dohprobe-${caseArg}-${uid}.poc5.invalid`;
  const ses = session.fromPartition(`doh-${caseArg}`, { cache: false });
  ses.protocol.handle("mf-asset", () =>
    new Response(
      `<!doctype html><html><head>
        <link rel="dns-prefetch" href="https://${hUnknown}">
      </head><body>DOH<script>
        window.__go = async () => {
          const r1 = await fetch("https://${hUnknown}/x", { signal: AbortSignal.timeout(1000) }).catch(e => "ERR:" + e.name);
          const r2 = await fetch("https://${hSecondUnk}/dns-query", { signal: AbortSignal.timeout(1000) }).catch(e => "ERR:" + e.name);
          return { r1, r2 };
        };
      </script></body></html>`,
      { status: 200, headers: { "Content-Type": "text/html" } }
    )
  );
  const v = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(v);
  await v.webContents.loadURL(`mf-asset://doh-${caseArg}/index.html`);
  const fetchRes = await v.webContents.executeJavaScript("window.__go()");
  await sleep(500);
  await netLog.stopLogging();
  v.webContents.close();
  dohSent.close();

  const nl = analyzeNetLog(netLogPath, [hUnknown, hSecondUnk, `127.0.0.1:${dohPort}`, "dns-query", "cloudflare-dns.com", "dns.google"]);
  return { caseArg, cfgApplied, cfgErr, dohPort, fetchRes, dohSentEvents, netLog: nl };
}

async function main() {
  const netLogPath = path.join(runDir, "netlog.json");
  await netLog.startLogging(netLogPath, { captureMode: "everything" });
  const win = new BrowserWindow({ show: false, width: 960, height: 640, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });

  let result;
  if (caseArg === "run1-workflows") result = await runCase1Workflows(win, netLogPath);
  else if (caseArg.startsWith("run2-")) result = await runCase2ResolverMatrix(win, netLogPath);
  else if (caseArg === "run3-combo") result = await runCase3Combo(win, netLogPath);
  else if (caseArg.startsWith("run4-")) result = await runCase4Doh(win, netLogPath);
  else throw new Error(`Unknown case: ${caseArg}`);

  win.close();
  console.log("FINAL_A3_JSON_BEGIN");
  console.log(JSON.stringify(result, null, 2));
  console.log("FINAL_A3_JSON_END");
}

app.whenReady()
  .then(main)
  .then(() => app.exit(0))
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
