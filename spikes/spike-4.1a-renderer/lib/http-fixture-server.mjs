import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
};

export function startReadOnlyFixtureServer({ pocRoot, spikeFixturesRoot }) {
  const absPoc = path.resolve(pocRoot);
  const absFixtures = path.resolve(spikeFixturesRoot);

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(reqUrl.pathname);

    let targetPath = null;
    if (pathname.startsWith("/spike-fixtures/")) {
      const rel = pathname.slice("/spike-fixtures/".length);
      const candidate = path.resolve(absFixtures, rel);
      if (candidate.startsWith(absFixtures + path.sep)) targetPath = candidate;
    } else {
      const rel = pathname.replace(/^\/+/, "");
      const candidate = path.resolve(absPoc, rel);
      if (candidate === absPoc || candidate.startsWith(absPoc + path.sep)) targetPath = candidate;
    }

    if (!targetPath || !fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }

    const ext = path.extname(targetPath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    fs.createReadStream(targetPath).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            server.close(r);
            if (typeof server.closeAllConnections === "function") {
              server.closeAllConnections();
            }
          }),
      });
    });
  });
}
