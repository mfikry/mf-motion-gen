import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import {
  EXPORT_RUNTIME_CSP_VALUE,
  EXPORT_WORKER_SCRIPT_HTTP_CSP,
} from "../../dist/shared/workerSecurityContracts.js";
import {
  installExportHttpCspHook,
  withExportHttpCspContext,
} from "../../dist/worker/security/exportHttpCspInterceptor.js";

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe("Export HTTP CSP Interceptor (Phase 10B Opsi 1A)", () => {
  it("injects strict CSP + Cache-Control headers on @hono/node-server .js/.mjs/.cjs/.html inside Export context even when imported before hook install", async () => {
    // @hono/node-server was imported statically at top BEFORE calling installExportHttpCspHook()
    installExportHttpCspHook();

    const app = new Hono();
    app.get("/", (c) => c.html("<html><body>root</body></html>"));
    app.get("/index.html", (c) =>
      c.html("<html><body>page</body></html>", 200, {
        "Content-Security-Policy": "default-src *",
      })
    );
    app.get("/assets/worker.js", (c) =>
      c.body("self.postMessage(1);", 200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Content-Security-Policy": "worker-src * blob:",
      })
    );
    app.get("/assets/mod.mjs", (c) =>
      c.body("export const x = 1;", 200, {
        "Content-Type": "application/javascript; charset=utf-8",
      })
    );
    app.get("/assets/legacy.cjs", (c) =>
      c.body("module.exports = {};", 200, {
        "Content-Type": "application/javascript; charset=utf-8",
      })
    );
    app.get("/assets/range.js", (c) =>
      c.body("/*chunk*/", 206, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Content-Range": "bytes 0-8/9",
      })
    );
    app.get("/assets/data.json", (c) =>
      c.json({ ok: true })
    );
    app.get("/assets/motion.wasm", (c) =>
      c.body(Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]), 200, {
        "Content-Type": "application/octet-stream",
      })
    );

    const { result, telemetry } = await withExportHttpCspContext(async () => {
      const server = await new Promise((resolve) => {
        const s = serve(
          {
            fetch: app.fetch,
            port: 0,
            hostname: "127.0.0.1",
          },
          () => resolve(s)
        );
      });

      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      assert.ok(port > 0);
      const base = `http://127.0.0.1:${port}`;

      try {
        for (const rel of [
          "/assets/worker.js?v=1",
          "/assets/mod.mjs?t=2#hash",
          "/assets/legacy.cjs",
          "/assets/range.js",
        ]) {
          const res = await fetch(`${base}${rel}`);
          assert.ok(res.status === 200 || res.status === 206, `Expected 200/206 for ${rel}, got ${res.status}`);
          assert.equal(
            res.headers.get("content-security-policy"),
            EXPORT_WORKER_SCRIPT_HTTP_CSP,
            `Script CSP header mismatch for ${rel}`
          );
          assert.equal(res.headers.get("cache-control"), "no-store");
          assert.equal(res.headers.get("x-content-type-options"), "nosniff");
          await res.text();
        }

        const headRes = await fetch(`${base}/assets/worker.js`, { method: "HEAD" });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers.get("content-security-policy"), EXPORT_WORKER_SCRIPT_HTTP_CSP);

        for (const htmlPath of ["/", "/index.html?preview=1"]) {
          const htmlRes = await fetch(`${base}${htmlPath}`);
          assert.equal(htmlRes.status, 200);
          assert.equal(htmlRes.headers.get("content-security-policy"), EXPORT_RUNTIME_CSP_VALUE);
          assert.equal(htmlRes.headers.get("cache-control"), "no-store");
          await htmlRes.text();
        }

        const jsonRes = await fetch(`${base}/assets/data.json`);
        assert.equal(jsonRes.status, 200);
        assert.equal(jsonRes.headers.get("content-security-policy"), null);
        await jsonRes.json();

        const wasmRes = await fetch(`${base}/assets/motion.wasm?v=1`);
        assert.equal(wasmRes.status, 200);
        assert.equal(wasmRes.headers.get("content-type"), "application/wasm");
        assert.equal(wasmRes.headers.get("cache-control"), "no-store");
        assert.equal(wasmRes.headers.get("x-content-type-options"), "nosniff");
        await wasmRes.arrayBuffer();

        return "done";
      } finally {
        await closeServer(server);
      }
    });

    assert.equal(result, "done");
    assert.equal(telemetry.injectedScriptCspCount, 5); // 4 GET + 1 HEAD
    assert.equal(telemetry.injectedHtmlCspCount, 2); // "/" + "/index.html"
    assert.equal(telemetry.injectedWasmMimeCount, 1);
  });

  it("does NOT modify responses for HTTP servers running outside withExportHttpCspContext", async () => {
    installExportHttpCspHook();

    const outsideServer = http.createServer((req, res) => {
      if ((req.url ?? "").endsWith(".wasm")) {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end("self.postMessage('outside');");
    });

    await new Promise((resolve) => outsideServer.listen(0, "127.0.0.1", resolve));
    try {
      const addr = outsideServer.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}/assets/outside.js`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-security-policy"), null);
      await res.text();

      const wRes = await fetch(`http://127.0.0.1:${port}/assets/outside.wasm`);
      assert.equal(wRes.status, 200);
      assert.equal(wRes.headers.get("content-type"), "application/octet-stream");
      await wRes.arrayBuffer();
    } finally {
      await closeServer(outsideServer);
    }
  });
});
