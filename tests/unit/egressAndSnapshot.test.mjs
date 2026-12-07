import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import test from "node:test";
import { ConsentLedgerService } from "../../dist/main/security/consentLedgerService.js";
import {
  computeAllowlistDigestSha256,
  EgressPolicyError,
  evaluateUrlAgainstAllowlist,
  SessionQuotaLedger,
} from "../../dist/main/security/egressPolicyEngine.js";
import { fetchExternalSnapshotAsset } from "../../dist/main/snapshots/snapshotFetcher.js";
import {
  discoverExternalPassiveRefs,
  materializeExternalSnapshots,
} from "../../dist/main/snapshots/snapshotMaterializer.js";
import { validateCompositionPreflight } from "../../dist/main/validation/hostPreflightValidator.js";

const PNG_MAGIC_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(24, 0),
]);
const WOFF2_MAGIC_BYTES = Buffer.concat([Buffer.from("wOF2", "ascii"), Buffer.alloc(32, 1)]);

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-10d-unit-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test("EgressPolicyEngine rejects wildcards, non-HTTPS, private/internal hosts, scripts, and external SVG", () => {
  const allowlist = [
    {
      hostname: "fonts.googleapis.com",
      scheme: "https:",
      port: 443,
      allowedResourceTypes: ["stylesheet"],
      userApprovedAtIso: "2026-12-06T00:00:00.000Z",
    },
    {
      hostname: "cdn.example.com",
      scheme: "https:",
      port: 443,
      allowedResourceTypes: ["image"],
      userApprovedAtIso: "2026-12-06T00:00:00.000Z",
    },
  ];

  assert.throws(
    () => computeAllowlistDigestSha256([{ ...allowlist[0], hostname: "*.googleapis.com" }]),
    /wildcard/i
  );

  for (const bad of [
    { url: "http://fonts.googleapis.com/css2", rt: "stylesheet", code: "ERR_EGRESS_NON_HTTPS" },
    { url: "https://fonts.googleapis.com:8443/css2", rt: "stylesheet", code: "ERR_EGRESS_INVALID_URL" },
    { url: "https://user:pass@fonts.googleapis.com/css2", rt: "stylesheet", code: "ERR_EGRESS_INVALID_URL" },
    { url: "https://127.0.0.1/x.css", rt: "stylesheet", code: "ERR_EGRESS_PRIVATE_IP" },
    { url: "https://metadata.internal/a.png", rt: "image", code: "ERR_EGRESS_PRIVATE_IP" },
    { url: "https://cdn.example.com/icon.svg", rt: "image", code: "ERR_EGRESS_EXTERNAL_SVG_BLOCKED" },
    { url: "https://cdn.example.com/lib.js", rt: "image", code: "ERR_EGRESS_EXTERNAL_SCRIPT_BLOCKED" },
    { url: "https://fonts.googleapis.com/a.png", rt: "image", code: "ERR_EGRESS_RESOURCE_TYPE_DENIED" },
    { url: "https://evil.example.org/a.png", rt: "image", code: "ERR_EGRESS_UNLISTED_HOST" },
  ]) {
    assert.throws(
      () =>
        evaluateUrlAgainstAllowlist({
          rawUrl: bad.url,
          resourceType: bad.rt,
          allowlist,
        }),
      (err) => err instanceof EgressPolicyError && err.code === bad.code,
      `Expected ${bad.code} for ${bad.url}`
    );
  }
});

test("SessionQuotaLedger & DPAPI-HMAC ConsentLedgerService enforce quota atomicity and tamper detection", async () => {
  const ledger = new SessionQuotaLedger(1024);
  assert.equal(ledger.tryReserve(600), true);
  assert.equal(ledger.tryReserve(500), false);
  assert.equal(ledger.getRemainingBytes(), 424);
  ledger.release(200);
  assert.equal(ledger.tryReserve(500), true);
  assert.equal(ledger.getConsumedBytes(), 900);

  await withTempDir(async (dir) => {
    const hmacKey = crypto.randomBytes(32);
    const service = new ConsentLedgerService({
      ledgerDir: dir,
      keyProvider: { getOrCreateHmacKey: () => hmacKey },
    });
    const allow = [
      {
        hostname: "fonts.googleapis.com",
        scheme: "https:",
        port: 443,
        allowedResourceTypes: ["stylesheet"],
        userApprovedAtIso: "2026-12-06T00:00:00.000Z",
      },
    ];
    const rec = service.recordPersistedConsent({
      archiveKey: "mfproj:abc123",
      allowlist: allow,
    });
    assert.equal(rec.persistedToDisk, true);
    assert.equal(service.hasValidConsent("mfproj:abc123", allow), true);

    // Reload fresh service with empty session memory & verify disk HMAC succeeds, then fail after tampering
    const service2 = new ConsentLedgerService({
      ledgerDir: dir,
      keyProvider: { getOrCreateHmacKey: () => hmacKey },
    });
    assert.equal(service2.hasValidConsent("mfproj:abc123", allow), true);

    const raw = JSON.parse(fs.readFileSync(service.ledgerFilePath, "utf8"));
    raw.entries[0].macHex = "0".repeat(64);
    fs.writeFileSync(service.ledgerFilePath, JSON.stringify(raw), "utf8");
    const service3 = new ConsentLedgerService({
      ledgerDir: dir,
      keyProvider: { getOrCreateHmacKey: () => hmacKey },
    });
    assert.equal(service3.hasValidConsent("mfproj:abc123", allow), false);
  });
});

test("SnapshotFetcher & SnapshotMaterializer enforce redirects, gzip cap, anti-SVG, strict CORS, and recursive two-host CSS snapshots", async () => {
  const srvHits = [];
  const server = http.createServer((req, res) => {
    const reqPath = req.url || "/";
    srvHits.push({ host: req.headers.host, url: reqPath });

    if (reqPath.startsWith("/hop/")) {
      const n = Number(reqPath.slice(5));
      if (n < 5) {
        res.writeHead(302, { Location: `/hop/${n + 1}` });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "image/png", "Access-Control-Allow-Origin": "*" });
      res.end(PNG_MAGIC_BYTES);
      return;
    }

    if (reqPath === "/bounce-evil") {
      res.writeHead(302, { Location: "http://evil-unlisted.example/a.png" });
      res.end();
      return;
    }

    if (reqPath === "/gzip-bomb.png") {
      const gz = zlib.gzipSync(Buffer.alloc(4096, 0x41));
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Encoding": "gzip",
      });
      res.end(gz);
      return;
    }

    if (reqPath === "/fake-svg.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
      return;
    }

    if (reqPath === "/html-as.css") {
      res.writeHead(200, { "Content-Type": "text/css" });
      res.end("<!doctype html><html><script>1</script></html>");
      return;
    }

    if (reqPath === "/fonts.css") {
      res.writeHead(200, { "Content-Type": "text/css", "Access-Control-Allow-Origin": "*" });
      res.end(`@font-face { font-family: 'SnapFont'; src: url('http://127.0.0.1:${port}/font.woff2') format('woff2'); }`);
      return;
    }

    if (reqPath === "/font.woff2") {
      res.writeHead(200, { "Content-Type": "font/woff2", "Access-Control-Allow-Origin": "*" });
      res.end(WOFF2_MAGIC_BYTES);
      return;
    }

    if (reqPath === "/banner.png") {
      res.writeHead(200, { "Content-Type": "image/png" }); // intentional missing_acao
      res.end(PNG_MAGIC_BYTES);
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    const allowLocal = [
      {
        hostname: "127.0.0.1",
        scheme: "https:",
        port: 443,
        allowedResourceTypes: ["stylesheet", "font", "image"],
        userApprovedAtIso: "2026-12-06T00:00:00.000Z",
      },
    ];

    // Redirect > 3 hops blocked
    await assert.rejects(
      () =>
        fetchExternalSnapshotAsset({
          rawUrl: `http://127.0.0.1:${port}/hop/1`,
          resourceType: "image",
          allowlist: allowLocal,
          quotaLedger: new SessionQuotaLedger(),
          allowLocalHttpForTest: true,
        }),
      (err) => err instanceof EgressPolicyError && err.code === "ERR_EGRESS_REDIRECT_BLOCKED"
    );

    // Redirect to unlisted host blocked
    await assert.rejects(
      () =>
        fetchExternalSnapshotAsset({
          rawUrl: `http://127.0.0.1:${port}/bounce-evil`,
          resourceType: "image",
          allowlist: allowLocal,
          quotaLedger: new SessionQuotaLedger(),
          allowLocalHttpForTest: true,
        }),
      (err) => err instanceof EgressPolicyError && err.code === "ERR_EGRESS_REDIRECT_BLOCKED"
    );

    // Gzip decompression bomb blocked at decompressed byte limit
    await assert.rejects(
      () =>
        fetchExternalSnapshotAsset({
          rawUrl: `http://127.0.0.1:${port}/gzip-bomb.png`,
          resourceType: "image",
          allowlist: allowLocal,
          quotaLedger: new SessionQuotaLedger(),
          maxFileBytes: 1024,
          allowLocalHttpForTest: true,
        }),
      (err) => err instanceof EgressPolicyError && err.code === "ERR_EGRESS_FILE_LIMIT_EXCEEDED"
    );

    // SVG payload masquerading as image/png blocked
    await assert.rejects(
      () =>
        fetchExternalSnapshotAsset({
          rawUrl: `http://127.0.0.1:${port}/fake-svg.png`,
          resourceType: "image",
          allowlist: allowLocal,
          quotaLedger: new SessionQuotaLedger(),
          allowLocalHttpForTest: true,
        }),
      (err) => err instanceof EgressPolicyError && err.code === "ERR_EGRESS_EXTERNAL_SVG_BLOCKED"
    );

    // HTML masquerading as CSS blocked
    await assert.rejects(
      () =>
        fetchExternalSnapshotAsset({
          rawUrl: `http://127.0.0.1:${port}/html-as.css`,
          resourceType: "stylesheet",
          allowlist: allowLocal,
          quotaLedger: new SessionQuotaLedger(),
          allowLocalHttpForTest: true,
        }),
      (err) => err instanceof EgressPolicyError && err.code === "ERR_EGRESS_MIME_SNIFF_MISMATCH"
    );

    // strictCors fails on missing_acao banner.png
    await assert.rejects(
      () =>
        fetchExternalSnapshotAsset({
          rawUrl: `http://127.0.0.1:${port}/banner.png`,
          resourceType: "image",
          allowlist: allowLocal,
          quotaLedger: new SessionQuotaLedger(),
          strictCors: true,
          allowLocalHttpForTest: true,
        }),
      (err) => err instanceof EgressPolicyError && err.code === "ERR_EGRESS_CORS_REQUIRED"
    );

    // Materializer test: partial allowlist (`stylesheet`+`image` without `font`) stops BEFORE fetching /font.woff2
    await withTempDir(async (stageDir) => {
      fs.writeFileSync(
        path.join(stageDir, "index.html"),
        `<!doctype html><html><head>
          <link rel="stylesheet" href="http://127.0.0.1:${port}/fonts.css" />
        </head><body>
          <canvas id="c" width="128" height="128"></canvas>
          <img src="http://127.0.0.1:${port}/banner.png" />
          <script>window.__timelines={main:{duration:()=>1,seek:()=>{}}};</script>
        </body></html>`,
        "utf8"
      );

      const disc = discoverExternalPassiveRefs(stageDir, "index.html");
      assert.equal(disc.candidates.length, 1);
      assert.ok(disc.candidates[0].resourceTypes.includes("stylesheet"));
      assert.ok(disc.candidates[0].resourceTypes.includes("image"));

      srvHits.length = 0;
      await assert.rejects(
        () =>
          materializeExternalSnapshots({
            stageDir,
            entryFile: "index.html",
            allowlist: [
              {
                hostname: "127.0.0.1",
                scheme: "https:",
                port: 443,
                allowedResourceTypes: ["stylesheet", "image"], // font missing!
                userApprovedAtIso: "2026-12-06T00:00:00.000Z",
              },
            ],
            allowLocalHttpForTest: true,
          }),
        (err) => err instanceof EgressPolicyError && err.code === "ERR_EGRESS_RESOURCE_TYPE_DENIED"
      );
      assert.equal(srvHits.some((h) => h.url === "/font.woff2"), false);

      // Full allowlist succeeds, materializes .mf-snapshots/, passes offline preflight, and emits EXTERNAL_CORS_TAINT_WARNING
      const matRes = await materializeExternalSnapshots({
        stageDir,
        entryFile: "index.html",
        allowlist: allowLocal,
        allowLocalHttpForTest: true,
      });
      assert.equal(matRes.ok, true);
      assert.equal(matRes.lockFile.records.length, 3);
      assert.ok(matRes.missingAcaoUrls.some((u) => u.endsWith("/banner.png")));

      const postPreflight = validateCompositionPreflight(stageDir, { entryFile: "index.html" });
      assert.equal(postPreflight.ok, true, JSON.stringify(postPreflight.blockers));
      assert.ok(postPreflight.warnings.some((w) => w.code === "EXTERNAL_CORS_TAINT_WARNING"));
    });

    // Regression test: Google Fonts `<link rel="preconnect">` & `<link rel="dns-prefetch">` must NOT be fetched via GET (would 404 on `/`)
    // and must be stripped cleanly from HTML upon materialization.
    await withTempDir(async (stageDir) => {
      fs.writeFileSync(
        path.join(stageDir, "index.html"),
        `<!doctype html><html><head>
          <link rel="preconnect" href="http://127.0.0.1:${port}" />
          <link rel="preconnect" href="http://127.0.0.1:${port}/" crossorigin />
          <link rel="dns-prefetch" href="http://127.0.0.1:${port}" />
          <link rel="stylesheet" href="http://127.0.0.1:${port}/fonts.css" />
        </head><body>
          <div style="font-family:'TestFont',sans-serif">Hello</div>
          <script>window.__timelines={main:{duration:()=>1,seek:()=>{}}};</script>
        </body></html>`,
        "utf8"
      );

      const disc = discoverExternalPassiveRefs(stageDir, "index.html");
      assert.equal(disc.refs.length, 1, "Only stylesheet href must be queued for fetch, not preconnect/dns-prefetch");
      assert.equal(disc.refs[0].resourceType, "stylesheet");

      srvHits.length = 0;
      const matRes = await materializeExternalSnapshots({
        stageDir,
        entryFile: "index.html",
        allowlist: [
          {
            hostname: "127.0.0.1",
            scheme: "https:",
            port: 443,
            allowedResourceTypes: ["stylesheet", "font"],
            userApprovedAtIso: "2026-12-07T00:00:00.000Z",
          },
        ],
        allowLocalHttpForTest: true,
      });
      assert.equal(matRes.ok, true);
      assert.equal(srvHits.some((h) => h.url === "/"), false, "Must NEVER send GET / to preconnect origin");
      const rewrittenHtml = fs.readFileSync(path.join(stageDir, "index.html"), "utf8");
      assert.equal(/preconnect|dns-prefetch/i.test(rewrittenHtml), false, "Preconnect/dns-prefetch tags must be stripped");

      const postPreflight = validateCompositionPreflight(stageDir, { entryFile: "index.html" });
      assert.equal(postPreflight.ok, true, JSON.stringify(postPreflight.blockers));
    });

    // Opsi B test: Google Fonts stylesheet surfaces companion `fonts.gstatic.com [font]` upfront for 1-click consent
    await withTempDir(async (stageDir) => {
      fs.writeFileSync(
        path.join(stageDir, "index.html"),
        `<!doctype html><html><head>
          <link rel="preconnect" href="https://fonts.googleapis.com" />
          <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
          <link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@700&display=swap" rel="stylesheet" />
        </head><body>
          <script>window.__timelines={main:{duration:()=>1,seek:()=>{}}};</script>
        </body></html>`,
        "utf8"
      );
      const disc = discoverExternalPassiveRefs(stageDir, "index.html");
      const byHost = new Map(disc.candidates.map((c) => [c.hostname, c]));
      assert.equal(byHost.has("fonts.googleapis.com"), true);
      assert.equal(byHost.get("fonts.googleapis.com").resourceTypes.includes("stylesheet"), true);
      assert.equal(byHost.has("fonts.gstatic.com"), true);
      assert.equal(byHost.get("fonts.gstatic.com").resourceTypes.includes("font"), true);
    });
  } finally {
    server.close();
  }
});
