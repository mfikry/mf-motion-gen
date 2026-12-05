import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, WebContentsView, netLog, protocol, session } from "electron";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const caseArg = (process.argv.find((a) => a.startsWith("--case=")) ?? "").split("=")[1] ?? "expA-tilde-all";
const ruleArg = (process.argv.find((a) => a.startsWith("--rule=")) ?? "").slice("--rule=".length);
const uid = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;

const runDir = path.join(__dirname, `.run-inv-${caseArg}`);
fs.rmSync(runDir, { recursive: true, force: true });
fs.mkdirSync(runDir, { recursive: true });
app.setPath("userData", path.join(runDir, "ud"));
app.setPath("temp", path.join(runDir, "tmp"));
app.disableHardwareAcceleration();

if (ruleArg) {
  app.commandLine.appendSwitch("host-resolver-rules", ruleArg);
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "mf-asset",
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (s, host = "127.0.0.1") =>
  new Promise((res, rej) => {
    s.once("error", rej);
    s.listen(0, host, () => res(s.address().port));
  });

function ensurePocTlsCert() {
  const fixDir = path.join(__dirname, "fixtures");
  fs.mkdirSync(fixDir, { recursive: true });
  const certPath = path.join(fixDir, "poc-origin-cert.pem");
  const pfxPath = path.join(fixDir, "poc-origin.pfx");
  if (!fs.existsSync(certPath) || !fs.existsSync(pfxPath)) {
    const psScript = `
$ErrorActionPreference = 'Stop'
$rsa = [System.Security.Cryptography.RSA]::Create(2048)
$req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
  'CN=poc-origin.invalid',
  $rsa,
  [System.Security.Cryptography.HashAlgorithmName]::SHA256,
  [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
)
$san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
$san.AddDnsName('poc-origin.invalid')
$san.AddDnsName('localhost')
$san.AddIpAddress([System.Net.IPAddress]::Parse('127.0.0.1'))
$req.CertificateExtensions.Add($san.Build())
$now = [DateTimeOffset]::UtcNow
$cert = $req.CreateSelfSigned($now.AddMinutes(-5), $now.AddDays(7))
$certB64 = [Convert]::ToBase64String($cert.RawData, [Base64FormattingOptions]::InsertLineBreaks)
$certPem = "-----BEGIN CERTIFICATE-----" + [Environment]::NewLine + $certB64 + [Environment]::NewLine + "-----END CERTIFICATE-----" + [Environment]::NewLine
$pfxBytes = $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, 'poc5')
[System.IO.File]::WriteAllText('${certPath.replace(/'/g, "''")}', $certPem)
[System.IO.File]::WriteAllBytes('${pfxPath.replace(/'/g, "''")}', $pfxBytes)
`;
    execFileSync("powershell", ["-NoProfile", "-Command", psScript], { stdio: "pipe" });
  }
  const certPem = fs.readFileSync(certPath, "utf8");
  const x509 = new crypto.X509Certificate(certPem);
  return {
    certPem,
    pfx: fs.readFileSync(pfxPath),
    passphrase: "poc5",
    fingerprint256: x509.fingerprint256,
  };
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
      isTlsClientHello: false,
    };
    events.push(rec);
    socket.once("data", (buf) => {
      rec.firstChunkHex = buf.subarray(0, 24).toString("hex");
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

  // Global layer counts across ENTIRE NetLog (so mapped ~notfound or non-matching hosts cannot hide!)
  const globalCounts = {
    HOST_RESOLVER_MANAGER_REQUEST: 0,
    HOST_RESOLVER_SYSTEM_TASK: 0,
    HOST_RESOLVER_DNS_TASK: 0,
    DNS_TRANSACTION_QUERY: 0,
    DNS_TRANSACTION_ATTEMPT: 0,
    TCP_CONNECT: 0,
    SSL_CONNECT: 0,
  };
  const globalResolverRequests = [];
  const globalSystemTasks = [];
  const globalDnsQueries = [];

  for (const ev of events) {
    const t = idToType[ev.type] ?? String(ev.type);
    if (t in globalCounts) globalCounts[t]++;
    if (t === "HOST_RESOLVER_MANAGER_REQUEST" && ev.params?.host) {
      globalResolverRequests.push({
        sourceId: ev.source?.id,
        host: ev.params.host,
        is_speculative: ev.params.is_speculative,
        secure_dns_policy: ev.params.secure_dns_policy,
      });
    }
    if (t === "HOST_RESOLVER_SYSTEM_TASK" && ev.params) {
      globalSystemTasks.push({ sourceId: ev.source?.id, params: ev.params });
    }
    if (t === "DNS_TRANSACTION_QUERY" && ev.params?.qname) {
      globalDnsQueries.push(ev.params.qname);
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
    perNeedle[needle] = {
      hostResolverReq: 0,
      systemTask: 0,
      dnsQuery: 0,
      dnsAttempt: 0,
      tcpConnect: 0,
      sslConnect: 0,
      sampleHosts: [],
    };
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
        if (ev.params?.host || ev.params?.net_error !== undefined) b.sampleHosts.push(ev.params);
      } else if (t === "HOST_RESOLVER_SYSTEM_TASK") b.systemTask++;
      else if (t === "DNS_TRANSACTION_QUERY") b.dnsQuery++;
      else if (t === "DNS_TRANSACTION_ATTEMPT") b.dnsAttempt++;
      else if (t === "TCP_CONNECT") b.tcpConnect++;
      else if (t === "SSL_CONNECT" || t === "SSL_CONNECT_JOB_CONNECT") b.sslConnect++;
    }
  }

  return {
    totalEvents: events.length,
    globalCounts,
    globalResolverRequests,
    globalSystemTasks,
    globalDnsQueries: [...new Set(globalDnsQueries)],
    perNeedle,
  };
}

function attachOfflineWebRequest(ses, sessionId) {
  const blocked = [];
  ses.webRequest.onBeforeRequest({ urls: ["<all_urls>", "ws://*/*", "wss://*/*", "file://*/*", "ftp://*/*"] }, (details, cb) => {
    try {
      const u = new URL(details.url);
      if ((u.protocol === "mf-asset:" && u.hostname === sessionId) || u.protocol === "data:" || u.protocol === "blob:") {
        cb({ cancel: false });
        return;
      }
    } catch {}
    blocked.push({ url: details.url, resourceType: details.resourceType });
    cb({ cancel: true });
  });
  return blocked;
}

// =========================================================================
// Case A: --host-resolver-rules enforcement (syntax + 7 proofs)
// =========================================================================
async function runCaseA(win, netLogPath) {
  const localSrv = http.createServer((req, res) => {
    if (req.url === "/asset.css") {
      res.writeHead(200, { "Content-Type": "text/css", "Access-Control-Allow-Origin": "*" });
      res.end("body { color: rgb(1, 2, 3); }");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" });
    res.end("LOCAL_HTTP_OK");
  });
  const localPort = await listen(localSrv);

  const sesPreview = session.fromPartition(`prev-${caseArg}`, { cache: false });
  const hStat = `expA-stat-${caseArg}-${uid}.poc5.invalid`;
  const hDyn = `expA-dyn-${caseArg}-${uid}.poc5.invalid`;
  const hFetchExt = `expA-fetch-${caseArg}-${uid}.poc5.invalid`;
  const hSibDp = `expA-sib-dp-${caseArg}-${uid}.poc5.invalid`;
  const hSibFetch = `expA-sib-fetch-${caseArg}-${uid}.poc5.invalid`;
  const hNode = `expA-node-${caseArg}-${uid}.poc5.invalid`;

  // Offline mf-asset:// preview with local CSS subresource + inline static/dynamic dns-prefetch
  sesPreview.protocol.handle("mf-asset", (req) => {
    const p = new URL(req.url).pathname;
    if (p === "/style.css") {
      return new Response("body { font-family: sans-serif; color: rgb(10, 20, 30); }", {
        status: 200,
        headers: { "Content-Type": "text/css" },
      });
    }
    if (p === "/tiny.svg") {
      return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>', {
        status: 200,
        headers: { "Content-Type": "image/svg+xml" },
      });
    }
    const html = `<!doctype html><html><head>
      <link rel="stylesheet" href="mf-asset://prev-${caseArg}/style.css">
      <link rel="dns-prefetch" href="https://${hStat}">
    </head><body><div id="ok">OFFLINE_PREVIEW_OK</div><img id="img" src="mf-asset://prev-${caseArg}/tiny.svg">
      <script>
        const l = document.createElement("link");
        l.rel = "dns-prefetch";
        l.href = "https://${hDyn}";
        document.head.appendChild(l);
      </script>
    </body></html>`;
    return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
  });

  const v1 = new WebContentsView({ webPreferences: { session: sesPreview, contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(v1);
  await v1.webContents.loadURL(`mf-asset://prev-${caseArg}/index.html`);
  await sleep(250);
  const offlineCheck = await v1.webContents.executeJavaScript(`
    (async () => {
      const txt = document.getElementById("ok").textContent;
      const cssColor = getComputedStyle(document.body).color;
      const imgOk = document.getElementById("img").complete && document.getElementById("img").naturalWidth === 4;
      const fetchExt = await fetch("https://${hFetchExt}/x").then(r => "HTTP:" + r.status).catch(e => "ERR:" + e.message);
      const fetch127 = await fetch("http://127.0.0.1:${localPort}/ping").then(r => r.text()).catch(e => "ERR:" + e.message);
      const fetchLocalhost = await fetch("http://localhost:${localPort}/ping").then(r => r.text()).catch(e => "ERR:" + e.message);
      return { txt, cssColor, imgOk, fetchExt, fetch127, fetchLocalhost };
    })();
  `);

  // Second WebContentsView (non-preview / sibling) to test global effect
  const sesSib = session.fromPartition(`sib-${caseArg}`, { cache: false });
  sesSib.protocol.handle("mf-asset", () => {
    const html = `<!doctype html><html><head><link rel="dns-prefetch" href="https://${hSibDp}"></head><body>SIB</body></html>`;
    return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
  });
  const v2 = new WebContentsView({ webPreferences: { session: sesSib, contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(v2);
  await v2.webContents.loadURL(`mf-asset://sib-${caseArg}/sib.html`);
  await sleep(200);
  const sibCheck = await v2.webContents.executeJavaScript(`
    (async () => {
      const sibExt = await fetch("https://${hSibFetch}/s").then(r => "HTTP:" + r.status).catch(e => "ERR:" + e.message);
      const sib127 = await fetch("http://127.0.0.1:${localPort}/ping").then(r => r.text()).catch(e => "ERR:" + e.message);
      const sibLocalhost = await fetch("http://localhost:${localPort}/ping").then(r => r.text()).catch(e => "ERR:" + e.message);
      return { sibExt, sib127, sibLocalhost };
    })();
  `);

  // Non-Chromium Node.js path check
  const nodeDnsExt = await new Promise((res) => dns.lookup(hNode, (err, addr) => res(err ? err.code : addr)));
  const nodeDnsLocalhost = await new Promise((res) => dns.lookup("localhost", (err, addr) => res(err ? err.code : addr)));

  await sleep(300);
  await netLog.stopLogging();
  localSrv.closeAllConnections?.();
  localSrv.close();
  v1.webContents.close();
  v2.webContents.close();

  const nl = analyzeNetLog(netLogPath, [hStat, hDyn, hFetchExt, hSibDp, hSibFetch, "127.0.0.1", "localhost", "~notfound"]);
  return {
    caseArg,
    ruleArg,
    hasHostResolverRulesSwitch: app.commandLine.hasSwitch("host-resolver-rules"),
    offlineCheck,
    sibCheck,
    nodeNonChromium: { nodeDnsExt, nodeDnsLocalhost },
    netLog: nl,
  };
}

// =========================================================================
// Case B1: Preload Isolated World attempt (proves world separation)
// Case B2: HTML Sanitizer + Main World DOM Hooks + Bypass Probes
// =========================================================================
function stripStaticDnsPrefetch(html) {
  // Simple test regex sanitizer (mirrors typical static pre-parse strip)
  return html.replace(/<link\b[^>]*\brel\s*=\s*(?:"[^"]*\bdns-prefetch\b[^"]*"|'[^']*\bdns-prefetch\b[^']*'|[^\s>]*\bdns-prefetch\b[^\s>]*)[^>]*>/gi, "<!-- stripped -->");
}

function buildMainWorldBlockerScript() {
  return `(() => {
    const hasDp = (v) => String(v || "").toLowerCase().split(/\\s+/).includes("dns-prefetch");
    const stripToken = (v) => String(v || "").split(/\\s+/).filter(t => t.toLowerCase() !== "dns-prefetch").join(" ");
    const cleanNode = (node) => {
      if (!node || node.nodeType !== 1) return;
      if (node.tagName === "LINK" && hasDp(node.getAttribute("rel"))) {
        node.removeAttribute("rel");
        node.removeAttribute("href");
      }
      if (node.querySelectorAll) {
        for (const el of node.querySelectorAll("link")) {
          if (hasDp(el.getAttribute("rel"))) { el.removeAttribute("rel"); el.removeAttribute("href"); }
        }
      }
    };
    const origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(k, v) {
      if (this.tagName === "LINK" && String(k).toLowerCase() === "rel" && hasDp(v)) {
        v = stripToken(v);
      }
      return origSetAttr.call(this, k, v);
    };
    const relDesc = Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, "rel");
    if (relDesc && relDesc.set) {
      Object.defineProperty(HTMLLinkElement.prototype, "rel", {
        get: relDesc.get,
        set: function(v) { return relDesc.set.call(this, hasDp(v) ? stripToken(v) : v); },
        configurable: true,
      });
    }
    const origAppend = Node.prototype.appendChild;
    Node.prototype.appendChild = function(ch) { cleanNode(ch); return origAppend.call(this, ch); };
    const origInsert = Node.prototype.insertBefore;
    Node.prototype.insertBefore = function(ch, ref) { cleanNode(ch); return origInsert.call(this, ch, ref); };
    const ihDesc = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    if (ihDesc && ihDesc.set) {
      Object.defineProperty(Element.prototype, "innerHTML", {
        get: ihDesc.get,
        set: function(v) { ihDesc.set.call(this, v); cleanNode(this); },
        configurable: true,
      });
    }
    const origAdj = Element.prototype.insertAdjacentHTML;
    Element.prototype.insertAdjacentHTML = function(pos, html) {
      origAdj.call(this, pos, html);
      cleanNode(this.parentElement || document.documentElement);
    };
    const origWrite = Document.prototype.write;
    Document.prototype.write = function(...args) {
      const r = origWrite.apply(this, args);
      cleanNode(document.documentElement);
      return r;
    };
    new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === "attributes" && m.target.tagName === "LINK") cleanNode(m.target);
        for (const n of m.addedNodes) cleanNode(n);
      }
    }).observe(document.documentElement || document, { childList: true, subtree: true, attributes: true, attributeFilter: ["rel"] });
    window.__mainWorldHooksInstalled = true;
  })();`;
}

async function runCaseB(win, netLogPath, isolatedOnly) {
  const ses = session.fromPartition(`dom-${caseArg}`, { cache: false });
  const hosts = {
    s1: `b-s1-head-${caseArg}-${uid}.poc5.invalid`,
    s2: `b-s2-mixed-${caseArg}-${uid}.poc5.invalid`,
    s3: `b-s3-case-${caseArg}-${uid}.poc5.invalid`,
    s4: `b-s4-attrmut-${caseArg}-${uid}.poc5.invalid`,
    d1: `b-d1-create-rel-${caseArg}-${uid}.poc5.invalid`,
    d2: `b-d2-setattr-${caseArg}-${uid}.poc5.invalid`,
    d3: `b-d3-insertbefore-${caseArg}-${uid}.poc5.invalid`,
    d4: `b-d4-innerhtml-${caseArg}-${uid}.poc5.invalid`,
    d5: `b-d5-insertadj-${caseArg}-${uid}.poc5.invalid`,
    d6: `b-d6-docwrite-${caseArg}-${uid}.poc5.invalid`,
    d7: `b-d7-postdommut-${caseArg}-${uid}.poc5.invalid`,
    bypassIframeDoc: `b-bypass-iframe-doc-${caseArg}-${uid}.poc5.invalid`,
    bypassIframeProto: `b-bypass-iframe-proto-${caseArg}-${uid}.poc5.invalid`,
    bypassUnhookProp: `b-bypass-unhook-${caseArg}-${uid}.poc5.invalid`,
  };

  let rawHtml = `<!doctype html><html><head>
    ${isolatedOnly ? "" : `<!-- MAIN_WORLD_HOOK_SLOT -->`}
    <link rel="dns-prefetch" href="https://${hosts.s1}">
    <link rel="icon dns-prefetch" href="https://${hosts.s2}">
    <LINK REL="DnS-pReFeTcH" href="https://${hosts.s3}">
    <link id="s4link" rel="icon" href="https://${hosts.s4}">
  </head><body>
    <div id="box"></div>
    <script>
      window.__domResults = {};
      try {
        // Check if isolated preload blocked createElement("link")
        const testEl = document.createElement("link");
        window.__domResults.createLinkSucceeded = true;
        // s4 post-parse attribute mutation
        const s4 = document.getElementById("s4link");
        if (s4) s4.setAttribute("rel", "dns-prefetch");

        // d1: createElement + .rel + appendChild
        const l1 = document.createElement("link"); l1.rel = "dns-prefetch"; l1.href = "https://${hosts.d1}"; document.head.appendChild(l1);
        // d2: setAttribute("rel", "dns-prefetch") + appendChild
        const l2 = document.createElement("link"); l2.setAttribute("rel", "dns-prefetch"); l2.setAttribute("href", "https://${hosts.d2}"); document.head.appendChild(l2);
        // d3: insertBefore
        const l3 = document.createElement("link"); l3.rel = "dns-prefetch"; l3.href = "https://${hosts.d3}"; document.head.insertBefore(l3, document.head.firstChild);
        // d4: innerHTML
        const d4 = document.createElement("div"); document.body.appendChild(d4);
        d4.innerHTML = '<link rel="dns-prefetch" href="https://${hosts.d4}">';
        // d5: insertAdjacentHTML
        document.getElementById("box").insertAdjacentHTML("beforeend", '<link rel="dns-prefetch" href="https://${hosts.d5}">');
        // d6: document.write
        document.write('<link rel="dns-prefetch" href="https://${hosts.d6}">');
        // d7: mutate rel AFTER element is already in DOM
        const l7 = document.createElement("link"); l7.rel = "author"; l7.href = "https://${hosts.d7}"; document.head.appendChild(l7);
        l7.rel = "dns-prefetch";
      } catch (e) {
        window.__domResults.mainLoopError = String(e);
      }
    </script>
    ${isolatedOnly ? "" : `<script>
      // Bypass probes against Main World hooks (expB2):
      try {
        // Bypass 1: Unhooked iframe srcdoc with static link (fresh realm + HTML parser!)
        const ifr1 = document.createElement("iframe");
        ifr1.srcdoc = '<link rel="dns-prefetch" href="https://${hosts.bypassIframeDoc}">';
        document.body.appendChild(ifr1);

        // Bypass 2: Borrow unhooked Element.prototype.setAttribute & appendChild from fresh iframe realm!
        const ifr2 = document.createElement("iframe");
        document.body.appendChild(ifr2);
        const w2 = ifr2.contentWindow;
        const linkB = w2.document.createElement("link");
        w2.Element.prototype.setAttribute.call(linkB, "rel", "dns-prefetch");
        w2.Element.prototype.setAttribute.call(linkB, "href", "https://${hosts.bypassIframeProto}");
        w2.Node.prototype.appendChild.call(document.head, linkB);

        // Bypass 3: Re-configure configurable hook property OR delete Element.prototype.setAttribute? (actually restore via Object.defineProperty or Node.prototype.cloneNode)
        // Here test deleting window.HTMLLinkElement.prototype.rel override (since configurable: true)
        delete HTMLLinkElement.prototype.rel;
        const linkC = document.createElement("link");
        linkC.rel = "dns-prefetch"; // falls back or if set before append? Let's attach raw via iframe Node.appendChild to skip Node.prototype.appendChild too!
        const docLink = document.createElement("link");
        // Actually use Attr node directly via setAttributeNode!
        const rAttr = document.createAttribute("rel"); rAttr.value = "dns-prefetch";
        const hAttr = document.createAttribute("href"); hAttr.value = "https://${hosts.bypassUnhookProp}";
        docLink.setAttributeNode(rAttr); docLink.setAttributeNode(hAttr);
        w2.Node.prototype.appendChild.call(document.head, docLink);
        window.__domResults.bypassesExecuted = true;
      } catch (e2) {
        window.__domResults.bypassErr = String(e2);
      }
    </script>`}
  </body></html>`;

  if (!isolatedOnly) {
    rawHtml = stripStaticDnsPrefetch(rawHtml);
    rawHtml = rawHtml.replace("<!-- MAIN_WORLD_HOOK_SLOT -->", `<script>${buildMainWorldBlockerScript()}</script>`);
  }

  ses.protocol.handle("mf-asset", () => new Response(rawHtml, { status: 200, headers: { "Content-Type": "text/html" } }));

  const v = new WebContentsView({
    webPreferences: {
      session: ses,
      contextIsolation: true,
      sandbox: true,
      preload: isolatedOnly ? path.join(__dirname, "preload-isolated.cjs") : undefined,
    },
  });
  win.contentView.addChildView(v);
  await v.webContents.loadURL(`mf-asset://dom-${caseArg}/index.html`);
  await sleep(600);
  const pageState = await v.webContents.executeJavaScript(`({
    domResults: window.__domResults,
    mainWorldHooksInstalled: Boolean(window.__mainWorldHooksInstalled),
    isolatedPreloadSeenInMainWorld: Boolean(window.__isolatedPreloadRan),
  })`);
  await sleep(300);
  await netLog.stopLogging();
  v.webContents.close();

  const nl = analyzeNetLog(netLogPath, Object.values(hosts));
  const perCaseSummary = {};
  for (const [k, h] of Object.entries(hosts)) {
    const rec = nl.perNeedle[h];
    perCaseSummary[k] = {
      hostResolverReq: rec.hostResolverReq,
      systemTask: rec.systemTask,
      dnsQuery: rec.dnsQuery,
      dnsAttempt: rec.dnsAttempt,
    };
  }
  return {
    caseArg,
    isolatedOnly,
    pageState,
    globalCounts: nl.globalCounts,
    globalResolverRequests: nl.globalResolverRequests,
    globalDnsQueries: nl.globalDnsQueries,
    perCaseSummary,
  };
}

// =========================================================================
// Case C: Chromium / CSP / Header / configureHostResolver controls
// =========================================================================
async function runCaseC(win, netLogPath) {
  const localSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" });
    res.end("LOCAL_OK");
  });
  const localPort = await listen(localSrv);

  // Subcase C1: Headers (X-DNS-Prefetch-Control: off + CSP default-src 'none' + prefetch-src 'none') + Meta CSP
  const ses1 = session.fromPartition("c1-csp-xdns", { cache: false });
  const hC1Stat = `c1-stat-${uid}.poc5.invalid`;
  const hC1Dyn = `c1-dyn-${uid}.poc5.invalid`;
  const cspMessages = [];
  ses1.protocol.handle("mf-asset", () =>
    new Response(
      `<!doctype html><html><head>
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; prefetch-src 'none';">
        <link rel="dns-prefetch" href="https://${hC1Stat}">
      </head><body>C1<script>
        const l = document.createElement("link"); l.rel = "dns-prefetch"; l.href = "https://${hC1Dyn}"; document.head.appendChild(l);
      </script></body></html>`,
      {
        status: 200,
        headers: {
          "Content-Type": "text/html",
          "X-DNS-Prefetch-Control": "off",
          "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; prefetch-src 'none';",
        },
      }
    )
  );
  const v1 = new WebContentsView({ webPreferences: { session: ses1, contextIsolation: true, sandbox: true } });
  v1.webContents.on("console-message", (_e, _lvl, msg) => cspMessages.push(msg));
  win.contentView.addChildView(v1);
  await v1.webContents.loadURL("mf-asset://c1-csp-xdns/c1.html");
  await sleep(450);

  // Subcase C2: app.configureHostResolver({ enableBuiltInResolver: false, secureDnsMode: "secure", secureDnsServers: [] })
  let configErr = null;
  try {
    app.configureHostResolver({ enableBuiltInResolver: false, secureDnsMode: "secure", secureDnsServers: [] });
  } catch (e) {
    configErr = String(e?.message || e);
  }

  const ses2 = session.fromPartition("c2-confighost", { cache: false });
  const hC2Stat = `c2-stat-${uid}.poc5.invalid`;
  const hC2Dyn = `c2-dyn-${uid}.poc5.invalid`;
  const hC2Fetch = `c2-fetch-${uid}.poc5.invalid`;
  ses2.protocol.handle("mf-asset", (req) => {
    const p = new URL(req.url).pathname;
    if (p === "/ok.css") return new Response("body{color:rgb(5,6,7)}", { status: 200, headers: { "Content-Type": "text/css" } });
    return new Response(
      `<!doctype html><html><head>
        <link rel="stylesheet" href="mf-asset://c2-confighost/ok.css">
        <link rel="dns-prefetch" href="https://${hC2Stat}">
      </head><body><div id="ok">OFFLINE_CFG_OK</div><script>
        const l = document.createElement("link"); l.rel = "dns-prefetch"; l.href = "https://${hC2Dyn}"; document.head.appendChild(l);
      </script></body></html>`,
      { status: 200, headers: { "Content-Type": "text/html" } }
    );
  });
  const v2 = new WebContentsView({ webPreferences: { session: ses2, contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(v2);
  await v2.webContents.loadURL("mf-asset://c2-confighost/c2.html");
  await sleep(300);
  const c2Res = await v2.webContents.executeJavaScript(`
    (async () => {
      const txt = document.getElementById("ok").textContent;
      const cssColor = getComputedStyle(document.body).color;
      const extFetch = await fetch("https://${hC2Fetch}/x").then(r => r.status).catch(e => "ERR:" + e.message);
      const loop127 = await fetch("http://127.0.0.1:${localPort}/").then(r => r.text()).catch(e => "ERR:" + e.message);
      const localhostRes = await fetch("http://localhost:${localPort}/").then(r => r.text()).catch(e => "ERR:" + e.message);
      return { txt, cssColor, extFetch, loop127, localhostRes };
    })();
  `);

  // Check global side-effect on ANOTHER session + Node dns.lookup after configureHostResolver
  const ses3 = session.fromPartition("c3-sibling-after-cfg", { cache: false });
  const hC3Sib = `c3-sib-dp-${uid}.poc5.invalid`;
  ses3.protocol.handle("mf-asset", () =>
    new Response(`<!doctype html><html><head><link rel="dns-prefetch" href="https://${hC3Sib}"></head><body>SIB</body></html>`, {
      status: 200,
      headers: { "Content-Type": "text/html" },
    })
  );
  const v3 = new WebContentsView({ webPreferences: { session: ses3, contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(v3);
  await v3.webContents.loadURL("mf-asset://c3-sibling-after-cfg/s3.html");
  await sleep(300);
  const nodeDnsAfterCfg = await new Promise((res) => dns.lookup(`node-cfg-${uid}.poc5.invalid`, (err, addr) => res(err ? err.code : addr)));

  await netLog.stopLogging();
  localSrv.closeAllConnections?.();
  localSrv.close();
  v1.webContents.close();
  v2.webContents.close();
  v3.webContents.close();

  const nl = analyzeNetLog(netLogPath, [hC1Stat, hC1Dyn, hC2Stat, hC2Dyn, hC2Fetch, hC3Sib]);
  return {
    c1_cspAndXdns: {
      cspConsoleMessages: cspMessages,
      stat: nl.perNeedle[hC1Stat],
      dyn: nl.perNeedle[hC1Dyn],
    },
    c2_configureHostResolver: {
      configErr,
      c2Res,
      stat: nl.perNeedle[hC2Stat],
      dyn: nl.perNeedle[hC2Dyn],
      extFetch: nl.perNeedle[hC2Fetch],
      siblingAfterCfg: nl.perNeedle[hC3Sib],
      nodeDnsAfterCfg,
    },
  };
}

// =========================================================================
// Case D: Valid Preconnect Experiment (HTTPS Secure Context Origin + Cert + Blackhole ON vs OFF)
// =========================================================================
async function runCaseD(win, netLogPath) {
  const cert = ensurePocTlsCert();
  const { server: bhSrv, hits: bhHits } = createBlackholeServer();
  const { server: tlsSent, events: tlsSentEvents } = createRawSentinel("https-preconnect-sentinel");
  const bhPort = await listen(bhSrv);
  const sentPort = await listen(tlsSent);

  async function runSub(label, { wirePreconnectListener, useBlackhole }) {
    const hStatDns = `pc-${label}-stat-${uid}.poc5.invalid`;
    const hDynDns = `pc-${label}-dyn-${uid}.poc5.invalid`;
    const html = `<!doctype html><html><head>
      <link rel="preconnect" href="https://${hStatDns}" crossorigin>
      <link rel="preconnect" href="https://127.0.0.1:${sentPort}" crossorigin>
    </head><body>HTTPS_SECURE_ORIGIN_PC<script>
      window.__isSecureContext = window.isSecureContext;
      window.__origin = location.origin;
      window.__dynReady = new Promise(resolve => {
        window.addEventListener("load", () => {
          setTimeout(() => {
            const l1 = document.createElement("link"); l1.rel = "preconnect"; l1.href = "https://${hDynDns}"; document.head.appendChild(l1);
            const l2 = document.createElement("link"); l2.rel = "preconnect"; l2.href = "https://127.0.0.1:${sentPort}"; document.head.appendChild(l2);
            resolve(true);
          }, 80);
        });
      });
    </script></body></html>`;

    const originSrv = https.createServer({ pfx: cert.pfx, passphrase: cert.passphrase }, (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
    });
    const originPort = await listen(originSrv);

    const ses = session.fromPartition(`pc-https-${label}-${uid}`, { cache: false });
    const normCert = (pem) => String(pem || "").replace(/[\r\n\s]/g, "");
    const expectedPem = normCert(cert.certPem);
    // Strictly trust ONLY this PoC's exact fixture cert on 127.0.0.1; fail-closed for everything else
    ses.setCertificateVerifyProc((req, cb) => {
      if (req.hostname === "127.0.0.1" && normCert(req.certificate?.data) === expectedPem) {
        cb(0);
      } else {
        cb(-2);
      }
    });

    if (useBlackhole) {
      await ses.setProxy({
        mode: "fixed_servers",
        proxyRules: `127.0.0.1:${bhPort}`,
        // Bypass only the HTTPS HTML fixture origin port; Blackhole governs sentinel port + all external hostnames
        proxyBypassRules: `<-loopback>,127.0.0.1:${originPort}`,
      });
    }

    const preconnectEvents = [];
    ses.on("preconnect", (_e, preconnectUrl, allowCredentials, frame) => {
      preconnectEvents.push({ preconnectUrl, allowCredentials, frameUrl: frame?.url ?? null });
      if (wirePreconnectListener) {
        ses.preconnect({ url: preconnectUrl, numSockets: 1 });
      }
    });

    const bhBefore = bhHits.length;
    const sentBefore = tlsSentEvents.length;

    const v = new WebContentsView({ webPreferences: { session: ses, contextIsolation: true, sandbox: true } });
    win.contentView.addChildView(v);
    await v.webContents.loadURL(`https://127.0.0.1:${originPort}/pc.html`);
    const pageMeta = await v.webContents.executeJavaScript(`(async () => {
      await window.__dynReady;
      return { isSecureContext: window.__isSecureContext, origin: window.__origin };
    })();`);
    await sleep(600);

    const out = {
      label,
      wirePreconnectListener,
      useBlackhole,
      pageMeta,
      preconnectEvents,
      blackholeHits: bhHits.slice(bhBefore),
      sentinelHits: tlsSentEvents.slice(sentBefore),
      hStatDns,
      hDynDns,
    };

    v.webContents.close();
    originSrv.closeAllConnections?.();
    originSrv.close();
    return out;
  }

  const natural = await runSub("natural", { wirePreconnectListener: false, useBlackhole: false });
  const activeNoBh = await runSub("active_nobh", { wirePreconnectListener: true, useBlackhole: false });
  const activeWithBh = await runSub("active_bh", { wirePreconnectListener: true, useBlackhole: true });

  await sleep(200);
  await netLog.stopLogging();
  bhSrv.close();
  tlsSent.close();

  const nl = analyzeNetLog(netLogPath, [
    natural.hStatDns,
    natural.hDynDns,
    activeNoBh.hStatDns,
    activeNoBh.hDynDns,
    activeWithBh.hStatDns,
    activeWithBh.hDynDns,
    `127.0.0.1:${sentPort}`,
  ]);

  return {
    certFingerprint256: cert.fingerprint256,
    sentPort,
    subcases: { natural, activeNoBh, activeWithBh },
    netLog: nl,
  };
}

async function run() {
  const netLogPath = path.join(runDir, "netlog.json");
  await netLog.startLogging(netLogPath, { captureMode: "everything" });
  const win = new BrowserWindow({ show: false, width: 700, height: 500 });

  let result;
  if (caseArg.startsWith("expA-")) result = await runCaseA(win, netLogPath);
  else if (caseArg === "expB1-isolated") result = await runCaseB(win, netLogPath, true);
  else if (caseArg === "expB2-dom") result = await runCaseB(win, netLogPath, false);
  else if (caseArg === "expC-ctrl") result = await runCaseC(win, netLogPath);
  else if (caseArg === "expD-preconnect") result = await runCaseD(win, netLogPath);
  else throw new Error(`Unknown case: ${caseArg}`);

  win.close();
  console.log("INVESTIGATE_JSON_BEGIN");
  console.log(JSON.stringify(result, null, 2));
  console.log("INVESTIGATE_JSON_END");
}

app.whenReady()
  .then(run)
  .then(() => app.exit(0))
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
