import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import {
  DEFAULT_EGRESS_TIMEOUT_MS,
  MAX_EGRESS_FILE_BYTES,
  MAX_EGRESS_REDIRECT_HOPS,
  type EgressSnapshotCorsStatus,
  type ExternalSnapshotResourceType,
  type ProjectExternalAllowlistEntry,
} from "../../shared/egressContracts.js";
import {
  EgressPolicyError,
  evaluateUrlAgainstAllowlist,
  SessionQuotaLedger,
} from "../security/egressPolicyEngine.js";
import {
  isPinnedIpMatched,
  resolveAndPinPublicHost,
  type DnsLookupAllFn,
} from "../security/pinnedDnsResolver.js";

const CHROMIUM_MODERN_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

const BLOCKED_SCRIPT_MIME_RE =
  /^(?:text\/javascript|application\/javascript|application\/x-javascript|application\/ecmascript|text\/ecmascript|application\/wasm)$/i;

export interface FetchExternalSnapshotOptions {
  rawUrl: string;
  resourceType: ExternalSnapshotResourceType;
  allowlist: ReadonlyArray<ProjectExternalAllowlistEntry>;
  quotaLedger: SessionQuotaLedger;
  maxFileBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  strictCors?: boolean;
  /** Strictly for isolated loopback/test harnesses */
  allowLocalHttpForTest?: boolean;
  dnsLookupAll?: DnsLookupAllFn;
  caForTest?: string | Buffer | Array<string | Buffer>;
}

export interface FetchExternalSnapshotOutcome {
  sourceUrl: string;
  finalUrl: string;
  resourceType: ExternalSnapshotResourceType;
  mimeType: string;
  suggestedExt: string;
  corsStatus: EgressSnapshotCorsStatus;
  data: Buffer;
  sha256: string;
  wireBytes: number;
  decompressedBytes: number;
}

function normalizeMimeHeader(rawHeader: string | string[] | undefined): string {
  const val = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  return (val ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function normalizeAcaoStatus(rawHeader: string | string[] | undefined): EgressSnapshotCorsStatus {
  const val = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader)?.trim() ?? "";
  if (val === "*") return "acao_allowed";
  return "missing_acao";
}

function hasPrefixAscii(buf: Buffer, asciiPrefix: string, offset = 0): boolean {
  if (buf.length < offset + asciiPrefix.length) return false;
  return buf.subarray(offset, offset + asciiPrefix.length).toString("ascii") === asciiPrefix;
}

function stripLeadingBomAndWs(buf: Buffer): string {
  return buf.subarray(0, Math.min(buf.length, 512)).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
}

export function inspectExternalAssetPayload(params: {
  url: string;
  resourceType: ExternalSnapshotResourceType;
  mimeHeader: string;
  data: Buffer;
}): { canonicalMime: string; suggestedExt: string } {
  const { resourceType, mimeHeader, data, url } = params;
  const headText = stripLeadingBomAndWs(data);

  // Absolute block on remote scripts or WASM inside Phase 10D snapshot channel
  if (BLOCKED_SCRIPT_MIME_RE.test(mimeHeader)) {
    throw new EgressPolicyError(
      "ERR_EGRESS_EXTERNAL_SCRIPT_BLOCKED",
      `Remote executable content ("${mimeHeader}") blocked at "${url}".`
    );
  }

  // Absolute block on SVG / XML vector payloads regardless of tag/extension
  if (
    mimeHeader === "image/svg+xml" ||
    mimeHeader === "application/svg+xml" ||
    mimeHeader === "text/xml" ||
    mimeHeader === "application/xml" ||
    /^<svg\b|^<\?xml\b/i.test(headText)
  ) {
    throw new EgressPolicyError(
      "ERR_EGRESS_EXTERNAL_SVG_BLOCKED",
      `External SVG/XML payload is strictly blocked by Phase 10D policy: "${url}".`
    );
  }

  if (resourceType === "stylesheet") {
    if (mimeHeader && mimeHeader !== "text/css" && mimeHeader !== "text/plain") {
      throw new EgressPolicyError(
        "ERR_EGRESS_MIME_SNIFF_MISMATCH",
        `Expected text/css for stylesheet "${url}" but got "${mimeHeader}".`
      );
    }
    if (/^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<script\b)/i.test(headText)) {
      throw new EgressPolicyError(
        "ERR_EGRESS_MIME_SNIFF_MISMATCH",
        `HTML masquerading as stylesheet rejected at "${url}".`
      );
    }
    return { canonicalMime: "text/css", suggestedExt: ".css" };
  }

  if (resourceType === "font") {
    const allowedFontMimes = new Set([
      "",
      "font/woff2",
      "font/woff",
      "font/ttf",
      "font/otf",
      "application/font-woff2",
      "application/font-woff",
      "application/font-sfnt",
      "application/x-font-woff",
      "application/x-font-ttf",
      "application/x-font-otf",
      "application/vnd.ms-fontobject",
      "application/octet-stream",
    ]);
    if (!allowedFontMimes.has(mimeHeader)) {
      throw new EgressPolicyError(
        "ERR_EGRESS_MIME_SNIFF_MISMATCH",
        `Disallowed font Content-Type "${mimeHeader}" at "${url}".`
      );
    }
    if (hasPrefixAscii(data, "wOF2")) return { canonicalMime: "font/woff2", suggestedExt: ".woff2" };
    if (hasPrefixAscii(data, "wOFF")) return { canonicalMime: "font/woff", suggestedExt: ".woff" };
    if (hasPrefixAscii(data, "OTTO")) return { canonicalMime: "font/otf", suggestedExt: ".otf" };
    if (
      data.length >= 4 &&
      ((data[0] === 0x00 && data[1] === 0x01 && data[2] === 0x00 && data[3] === 0x00) ||
        hasPrefixAscii(data, "true"))
    ) {
      return { canonicalMime: "font/ttf", suggestedExt: ".ttf" };
    }
    throw new EgressPolicyError(
      "ERR_EGRESS_MIME_SNIFF_MISMATCH",
      `Font payload failed binary magic-byte inspection (expected WOFF2/WOFF/TTF/OTF) at "${url}".`
    );
  }

  if (resourceType === "image") {
    const allowedImageMimes = new Set([
      "",
      "image/png",
      "image/jpeg",
      "image/jpg",
      "image/webp",
      "image/gif",
      "image/avif",
    ]);
    if (!allowedImageMimes.has(mimeHeader)) {
      throw new EgressPolicyError(
        "ERR_EGRESS_MIME_SNIFF_MISMATCH",
        `Disallowed image Content-Type "${mimeHeader}" at "${url}".`
      );
    }
    if (
      data.length >= 8 &&
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47 &&
      data[4] === 0x0d &&
      data[5] === 0x0a &&
      data[6] === 0x1a &&
      data[7] === 0x0a
    ) {
      return { canonicalMime: "image/png", suggestedExt: ".png" };
    }
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
      return { canonicalMime: "image/jpeg", suggestedExt: ".jpg" };
    }
    if (hasPrefixAscii(data, "GIF87a") || hasPrefixAscii(data, "GIF89a")) {
      return { canonicalMime: "image/gif", suggestedExt: ".gif" };
    }
    if (hasPrefixAscii(data, "RIFF", 0) && hasPrefixAscii(data, "WEBP", 8)) {
      return { canonicalMime: "image/webp", suggestedExt: ".webp" };
    }
    if (hasPrefixAscii(data, "ftyp", 4) && (hasPrefixAscii(data, "avif", 8) || hasPrefixAscii(data, "avis", 8))) {
      return { canonicalMime: "image/avif", suggestedExt: ".avif" };
    }
    throw new EgressPolicyError(
      "ERR_EGRESS_MIME_SNIFF_MISMATCH",
      `Image payload failed magic-byte verification (PNG/JPEG/WEBP/GIF/AVIF) at "${url}".`
    );
  }

  // resourceType === "media"
  const allowedMediaMimes = new Set([
    "",
    "video/mp4",
    "video/webm",
    "audio/mpeg",
    "audio/mp4",
    "audio/ogg",
    "audio/wav",
    "audio/wave",
    "audio/webm",
    "application/ogg",
  ]);
  if (!allowedMediaMimes.has(mimeHeader)) {
    throw new EgressPolicyError(
      "ERR_EGRESS_MIME_SNIFF_MISMATCH",
      `Disallowed media Content-Type "${mimeHeader}" at "${url}".`
    );
  }
  if (hasPrefixAscii(data, "ftyp", 4)) {
    const ext = mimeHeader.startsWith("audio/") ? ".m4a" : ".mp4";
    return { canonicalMime: mimeHeader || "video/mp4", suggestedExt: ext };
  }
  if (data.length >= 4 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) {
    return { canonicalMime: mimeHeader || "video/webm", suggestedExt: ".webm" };
  }
  if (hasPrefixAscii(data, "OggS", 0)) {
    return { canonicalMime: "audio/ogg", suggestedExt: ".ogg" };
  }
  if (hasPrefixAscii(data, "RIFF", 0) && hasPrefixAscii(data, "WAVE", 8)) {
    return { canonicalMime: "audio/wav", suggestedExt: ".wav" };
  }
  if (
    hasPrefixAscii(data, "ID3", 0) ||
    (data.length >= 2 && data[0] === 0xff && (data[1]! & 0xe0) === 0xe0)
  ) {
    return { canonicalMime: "audio/mpeg", suggestedExt: ".mp3" };
  }
  throw new EgressPolicyError(
    "ERR_EGRESS_MIME_SNIFF_MISMATCH",
    `Media payload failed binary signature check (MP4/WebM/MP3/OGG/WAV) at "${url}".`
  );
}

async function readBoundedStreamWithDecompression(params: {
  res: http.IncomingMessage;
  maxWireBytes: number;
  maxDecompressedBytes: number;
  quotaLedger: SessionQuotaLedger;
}): Promise<{ data: Buffer; wireBytes: number }> {
  const { res, maxWireBytes, maxDecompressedBytes, quotaLedger } = params;
  const contentLenRaw = res.headers["content-length"];
  const parsedLen = typeof contentLenRaw === "string" && /^\d+$/.test(contentLenRaw.trim())
    ? Number(contentLenRaw.trim())
    : null;
  if (parsedLen !== null && parsedLen > maxWireBytes) {
    res.destroy();
    throw new EgressPolicyError(
      "ERR_EGRESS_FILE_LIMIT_EXCEEDED",
      `Response Content-Length (${parsedLen} bytes) exceeds 25 MB limit (${maxWireBytes} bytes).`
    );
  }

  const encoding = (typeof res.headers["content-encoding"] === "string"
    ? res.headers["content-encoding"]
    : ""
  ).trim().toLowerCase();

  let wireBytes = 0;
  const wireChunks: Buffer[] = [];

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      res.destroy();
      reject(err);
    };

    res.on("data", (chunk: Buffer) => {
      if (!quotaLedger.tryReserve(chunk.length)) {
        fail(
          new EgressPolicyError(
            "ERR_EGRESS_SESSION_QUOTA_EXCEEDED",
            `Session egress quota (${quotaLedger.maxTotalBytes} bytes) exceeded while downloading.`
          )
        );
        return;
      }
      wireBytes += chunk.length;
      if (wireBytes > maxWireBytes) {
        fail(
          new EgressPolicyError(
            "ERR_EGRESS_FILE_LIMIT_EXCEEDED",
            `Download wire size exceeded ${maxWireBytes} bytes.`
          )
        );
        return;
      }
      wireChunks.push(chunk);
    });

    res.once("end", () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });
    res.once("error", (err) => fail(err));
    res.once("aborted", () =>
      fail(new EgressPolicyError("ERR_EGRESS_FETCH_FAILED", "Upstream connection aborted mid-stream."))
    );
  });

  const wireBuf = Buffer.concat(wireChunks, wireBytes);
  if (!encoding || encoding === "identity") {
    return { data: wireBuf, wireBytes };
  }

  let decompressor: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress;
  if (encoding === "gzip" || encoding === "x-gzip") {
    decompressor = zlib.createGunzip();
  } else if (encoding === "deflate") {
    decompressor = zlib.createInflate();
  } else if (encoding === "br") {
    decompressor = zlib.createBrotliDecompress();
  } else {
    throw new EgressPolicyError(
      "ERR_EGRESS_FETCH_FAILED",
      `Unsupported Content-Encoding "${encoding}" from external origin.`
    );
  }

  const outChunks: Buffer[] = [];
  let outBytes = 0;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      decompressor.destroy();
      reject(err);
    };

    decompressor.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > maxDecompressedBytes) {
        fail(
          new EgressPolicyError(
            "ERR_EGRESS_FILE_LIMIT_EXCEEDED",
            `Decompressed payload exceeded ${maxDecompressedBytes} bytes (compression bomb guard).`
          )
        );
        return;
      }
      outChunks.push(chunk);
    });
    decompressor.once("error", (err) => fail(err));
    decompressor.once("end", () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });
    decompressor.end(wireBuf);
  });

  // Charge any decompression expansion excess beyond wireBytes only if larger, bounded atomically
  if (outBytes > wireBytes && !quotaLedger.tryReserve(outBytes - wireBytes)) {
    throw new EgressPolicyError(
      "ERR_EGRESS_SESSION_QUOTA_EXCEEDED",
      `Session egress quota exceeded after decompression (${outBytes} bytes).`
    );
  }

  return { data: Buffer.concat(outChunks, outBytes), wireBytes };
}

/**
 * Fetches one external passive asset via Main Process with strict allowlist enforcement,
 * single-lookup DNS pinning, manual redirects (max 3), anonymous headers (no cookies),
 * timeout guard, compression-bomb protection, and MIME + magic-byte verification.
 */
export async function fetchExternalSnapshotAsset(
  options: FetchExternalSnapshotOptions
): Promise<FetchExternalSnapshotOutcome> {
  const maxFileBytes = options.maxFileBytes ?? MAX_EGRESS_FILE_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_EGRESS_REDIRECT_HOPS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_EGRESS_TIMEOUT_MS;
  const allowLocalHttp = Boolean(options.allowLocalHttpForTest);

  let currentUrl = evaluateUrlAgainstAllowlist({
    rawUrl: options.rawUrl,
    resourceType: options.resourceType,
    allowlist: options.allowlist,
    allowLocalHttpForTest: allowLocalHttp,
  }).canonicalUrl.href;

  let hops = 0;

  while (true) {
    const evalRes = evaluateUrlAgainstAllowlist({
      rawUrl: currentUrl,
      resourceType: options.resourceType,
      allowlist: options.allowlist,
      allowLocalHttpForTest: allowLocalHttp,
    });

    const pinned = await resolveAndPinPublicHost(evalRes.hostname, {
      allowLocalLoopbackForTest: allowLocalHttp,
      dnsLookupAll: options.dnsLookupAll,
    });
    if (!pinned.ok) {
      throw new EgressPolicyError(pinned.code, pinned.message);
    }

    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error, message?: http.IncomingMessage) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else if (message) resolve(message);
      };

      const targetUrl = evalRes.canonicalUrl;
      const isHttps = targetUrl.protocol === "https:";
      const reqOptions: https.RequestOptions = {
        protocol: targetUrl.protocol,
        hostname: evalRes.hostname,
        port: targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: "GET",
        lookup: pinned.lookupFn,
        headers: {
          "User-Agent": CHROMIUM_MODERN_UA,
          Accept:
            options.resourceType === "stylesheet"
              ? "text/css,*/*;q=0.1"
              : options.resourceType === "image"
                ? "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5"
                : "*/*",
          "Accept-Encoding": "gzip, deflate, br",
        },
        ...(isHttps
          ? {
              rejectUnauthorized: true,
              minVersion: "TLSv1.2" as const,
              servername: evalRes.hostname,
              ...(options.caForTest ? { ca: options.caForTest } : {}),
            }
          : {}),
      };

      const req = isHttps
        ? https.request(reqOptions, (incoming) => done(undefined, incoming))
        : http.request(reqOptions, (incoming) => done(undefined, incoming));

      req.setTimeout(timeoutMs, () => {
        req.destroy(new EgressPolicyError("ERR_EGRESS_TIMEOUT", `Request timed out after ${timeoutMs}ms: "${currentUrl}"`));
      });

      req.on("socket", (socket) => {
        const verifyRemote = () => {
          const remoteIp = socket.remoteAddress;
          if (!remoteIp || !isPinnedIpMatched(remoteIp, pinned.addresses)) {
            req.destroy(
              new EgressPolicyError(
                "ERR_EGRESS_DNS_PIN_MISMATCH",
                `Socket connected to unpinned IP "${String(remoteIp)}" for "${evalRes.hostname}".`
              )
            );
          }
        };
        if (socket.remoteAddress) {
          verifyRemote();
        } else {
          socket.once(isHttps ? "secureConnect" : "connect", verifyRemote);
        }
      });

      req.once("error", (err: unknown) => {
        if (err instanceof EgressPolicyError) {
          done(err);
          return;
        }
        const errCode = (err as NodeJS.ErrnoException)?.code;
        if (errCode === "ERR_EGRESS_DNS_PIN_MISMATCH") {
          done(new EgressPolicyError("ERR_EGRESS_DNS_PIN_MISMATCH", (err as Error).message));
          return;
        }
        done(
          new EgressPolicyError(
            "ERR_EGRESS_FETCH_FAILED",
            `External request failed for "${currentUrl}": ${err instanceof Error ? err.message : String(err)}`
          )
        );
      });

      req.end();
    });

    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      res.resume();
      const locHeader = res.headers.location;
      const location = Array.isArray(locHeader) ? locHeader[0] : locHeader;
      if (!location) {
        throw new EgressPolicyError(
          "ERR_EGRESS_REDIRECT_BLOCKED",
          `Redirect (${status}) missing Location header at "${currentUrl}".`
        );
      }
      hops += 1;
      if (hops > maxRedirects) {
        throw new EgressPolicyError(
          "ERR_EGRESS_REDIRECT_BLOCKED",
          `Exceeded maximum redirect hops (${maxRedirects}) starting from "${options.rawUrl}".`
        );
      }
      let nextAbs: URL;
      try {
        nextAbs = new URL(location, currentUrl);
      } catch {
        throw new EgressPolicyError(
          "ERR_EGRESS_REDIRECT_BLOCKED",
          `Malformed redirect target "${location}" from "${currentUrl}".`
        );
      }
      // Validate next redirect hop cleanly via allowlist before fetching
      try {
        evaluateUrlAgainstAllowlist({
          rawUrl: nextAbs.href,
          resourceType: options.resourceType,
          allowlist: options.allowlist,
          allowLocalHttpForTest: allowLocalHttp,
        });
      } catch (hopErr: unknown) {
        const msg = hopErr instanceof Error ? hopErr.message : String(hopErr);
        throw new EgressPolicyError(
          "ERR_EGRESS_REDIRECT_BLOCKED",
          `Redirect hop #${hops} to "${nextAbs.href}" blocked: ${msg}`
        );
      }
      currentUrl = nextAbs.href;
      continue;
    }

    if (status < 200 || status >= 300) {
      res.resume();
      throw new EgressPolicyError(
        "ERR_EGRESS_FETCH_FAILED",
        `Upstream returned HTTP ${status} for "${currentUrl}".`
      );
    }

    const corsStatus = normalizeAcaoStatus(res.headers["access-control-allow-origin"]);
    if (options.strictCors && corsStatus !== "acao_allowed") {
      res.destroy();
      throw new EgressPolicyError(
        "ERR_EGRESS_CORS_REQUIRED",
        `Strict CORS rejected "${currentUrl}" because Access-Control-Allow-Origin: * is missing.`
      );
    }

    const mimeHeader = normalizeMimeHeader(res.headers["content-type"]);
    const { data, wireBytes } = await readBoundedStreamWithDecompression({
      res,
      maxWireBytes: maxFileBytes,
      maxDecompressedBytes: maxFileBytes,
      quotaLedger: options.quotaLedger,
    });

    const verified = inspectExternalAssetPayload({
      url: currentUrl,
      resourceType: options.resourceType,
      mimeHeader,
      data,
    });

    const sha256 = crypto.createHash("sha256").update(data).digest("hex");

    return {
      sourceUrl: options.rawUrl,
      finalUrl: currentUrl,
      resourceType: options.resourceType,
      mimeType: verified.canonicalMime,
      suggestedExt: verified.suggestedExt,
      corsStatus,
      data,
      sha256,
      wireBytes,
      decompressedBytes: data.length,
    };
  }
}
