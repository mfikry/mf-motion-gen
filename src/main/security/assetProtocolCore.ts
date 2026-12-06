import fs from "node:fs";
import { promises as fsPromises } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import {
  buildPreviewEntryCsp,
  buildPreviewWorkerScriptCsp,
  injectHtmlHeadPrefix,
  isValidWasmHeaderBytes,
  MAX_WASM_FILE_BYTES,
  WORKER_LOCKDOWN_SCRIPT_TAG,
} from "../../shared/workerSecurityContracts.js";

export { buildPreviewEntryCsp, buildPreviewWorkerScriptCsp };

export const PREVIEW_ASSET_MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".json": "application/json; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".wasm": "application/wasm",
};

export interface ParsedAssetUrlResult {
  url: URL;
  segments: string[];
  decodedPath: string;
}

const BLOCKED_RAW_ESCAPE_RE = /%(2e|2f|5c|25|00|3a)/i;

/**
 * Validates and percent-encodes relative path segments into a canonical `mf-asset://` URL
 * matching Chromium's WHATWG URL pathname normalization (e.g. spaces -> `%20`, Unicode -> UTF-8 `%XX`).
 */
export function buildPreviewAssetUrl(
  sessionId: string,
  relPathOrSegments: string | readonly string[]
): {
  segments: string[];
  decodedPath: string;
  encodedPath: string;
  origin: string;
  url: string;
} {
  if (!sessionId || /[/?#@:\\\s\0]/.test(sessionId)) {
    throw new Error(`Invalid preview sessionId for mf-asset:// URL: "${sessionId}"`);
  }
  const rawSegments =
    typeof relPathOrSegments === "string"
      ? relPathOrSegments.replace(/\\/g, "/").split("/").filter(Boolean)
      : Array.from(relPathOrSegments);
  if (rawSegments.length === 0) {
    throw new Error("Entry path cannot be empty when building mf-asset:// URL");
  }
  for (const seg of rawSegments) {
    if (
      seg === "" ||
      seg === "." ||
      seg === ".." ||
      seg.includes(":") ||
      seg.includes("\\") ||
      seg.includes("\0") ||
      /[. ]$/.test(seg)
    ) {
      throw new Error(`Unsafe relative path segment in mf-asset:// URL: "${seg}"`);
    }
  }

  const origin = `mf-asset://${sessionId}`;
  const rawEncodedPath = "/" + rawSegments.map((seg) => encodeURIComponent(seg)).join("/");
  const parsed = new URL(rawEncodedPath, origin);
  return {
    segments: rawSegments,
    decodedPath: "/" + rawSegments.join("/"),
    encodedPath: parsed.pathname,
    origin,
    url: parsed.href,
  };
}

/**
 * Validates raw `mf-asset://` URLs with strict pre-parse checks, standard URL parsing,
 * single-pass percent decoding (forbidding `%25` double-encoding), and segment containment validation.
 */
export function validateAndParseAssetUrl(
  rawUrlString: string
): ({ ok: true } & ParsedAssetUrlResult) | { ok: false; reason: string } {
  if (!rawUrlString) {
    return { ok: false, reason: "Malformed Asset URL: empty URL" };
  }
  if (rawUrlString.includes("\0") || rawUrlString.includes("\\")) {
    return { ok: false, reason: "Access Denied: Null bytes or backslashes are prohibited in mf-asset:// URLs" };
  }

  const match = /^mf-asset:\/\/([^/?#]+)(\/[^?#]*)?(?:[?#].*)?$/i.exec(rawUrlString);
  if (!match) {
    return { ok: false, reason: `Malformed Asset URL: invalid mf-asset:// syntax` };
  }

  const rawAuthority = match[1];
  const rawPath = match[2] ?? "/";

  if (rawAuthority.includes("@") || rawAuthority.includes(":")) {
    return { ok: false, reason: "Access Denied: Userinfo or port prohibited in mf-asset:// authority" };
  }

  if (BLOCKED_RAW_ESCAPE_RE.test(rawPath)) {
    return {
      ok: false,
      reason: "Access Denied: Blocked escape sequence or double-encoding (%2e/%2f/%5c/%25/%00/%3a)",
    };
  }

  if (rawPath.includes("//") || rawPath.includes(":")) {
    return { ok: false, reason: "Access Denied: Double slash or colon/ADS pattern prohibited in path" };
  }

  // Reject raw unencoded dot traversal segments BEFORE WHATWG new URL() collapses them!
  const rawSegments = rawPath.slice(1).split("/");
  if (rawSegments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return { ok: false, reason: "Access Denied: Raw path traversal or empty segment prohibited before URL parsing" };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrlString);
  } catch (err: unknown) {
    return {
      ok: false,
      reason: `Malformed Asset URL: ${err instanceof Error ? err.message : "URL parse failed"}`,
    };
  }

  if (parsedUrl.protocol !== "mf-asset:" || parsedUrl.port !== "" || parsedUrl.username !== "" || parsedUrl.password !== "") {
    return { ok: false, reason: "Access Denied: Disallowed URL components in mf-asset:// request" };
  }

  if (BLOCKED_RAW_ESCAPE_RE.test(parsedUrl.pathname)) {
    return { ok: false, reason: "Access Denied: Normalized pathname contains prohibited escape sequence" };
  }

  // Decode pathname exact ONCE before filesystem segment resolution (never double-decode)
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsedUrl.pathname);
  } catch {
    return { ok: false, reason: "Malformed Asset URL: invalid UTF-8 percent-encoding in pathname" };
  }

  if (
    !decodedPath.startsWith("/") ||
    decodedPath.includes("\0") ||
    decodedPath.includes("\\") ||
    decodedPath.includes("//") ||
    decodedPath.includes(":")
  ) {
    return { ok: false, reason: "Access Denied: Unsafe characters decoded in pathname" };
  }

  const segments = decodedPath.slice(1).split("/");
  if (
    segments.some(
      (seg) =>
        seg === "" ||
        seg === "." ||
        seg === ".." ||
        seg.includes(":") ||
        /[. ]$/.test(seg)
    )
  ) {
    return { ok: false, reason: "Access Denied: Path traversal, empty segment, ADS colon, or trailing dot/space" };
  }

  return { ok: true, url: parsedUrl, segments, decodedPath: "/" + segments.join("/") };
}

/**
 * Legacy boolean/segment-array wrapper preserving compatibility with unit checks.
 */
export function validateRawAssetUrl(rawUrlString: string): string[] | null {
  const parsed = validateAndParseAssetUrl(rawUrlString);
  return parsed.ok ? parsed.segments : null;
}

function normalizeExpectedDecodedEntryPath(expectedEntryPath: string): string {
  if (!expectedEntryPath.includes("%")) {
    return expectedEntryPath;
  }
  try {
    return decodeURIComponent(expectedEntryPath);
  } catch {
    return expectedEntryPath;
  }
}

export type ByteRangeParseResult =
  | { kind: "full" }
  | { kind: "unsatisfiable" }
  | { kind: "partial"; start: number; end: number };

export function parseByteRange(rangeHeader: string | null, totalSize: number): ByteRangeParseResult {
  if (!rangeHeader) return { kind: "full" };

  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) return { kind: "full" };

  const rangeSpec = trimmed.slice(6).trim();
  if (!rangeSpec || rangeSpec === "-" || rangeSpec.includes(",")) {
    return { kind: "full" };
  }

  const parts = /^(\d*)-(\d*)$/.exec(rangeSpec);
  if (!parts) return { kind: "full" };

  const startStr = parts[1];
  const endStr = parts[2];
  if (!startStr && !endStr) return { kind: "full" };

  if (totalSize === 0) return { kind: "unsatisfiable" };

  if (!startStr && endStr) {
    const suffixLength = Number(endStr);
    if (!Number.isSafeInteger(suffixLength) || suffixLength < 0) return { kind: "full" };
    if (suffixLength === 0) return { kind: "unsatisfiable" };
    const start = Math.max(0, totalSize - suffixLength);
    return { kind: "partial", start, end: totalSize - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0) return { kind: "full" };
  if (start >= totalSize) return { kind: "unsatisfiable" };

  if (!endStr) {
    return { kind: "partial", start, end: totalSize - 1 };
  }

  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < 0) return { kind: "full" };
  if (rawEnd < start) return { kind: "full" };

  const clampedEnd = Math.min(rawEnd, totalSize - 1);
  return { kind: "partial", start, end: clampedEnd };
}

/**
 * Checks every intermediate segment from canonicalRoot down to targetPath for symlinks /
 * Windows NTFS junctions before resolving realpathSync().
 */
export function resolveSafeContainedPathSync(
  canonicalRoot: string,
  segments: string[]
): { ok: true; canonicalFilePath: string } | { ok: false; status: 403 | 404; reason: string } {
  let cursor = canonicalRoot;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(cursor);
    } catch {
      return { ok: false, status: 404, reason: "File Not Found" };
    }
    if (lstat.isSymbolicLink()) {
      return { ok: false, status: 403, reason: "Access Denied: Symbolic Links and Junctions Prohibited" };
    }
  }

  let canonicalFilePath: string;
  try {
    canonicalFilePath = fs.realpathSync(cursor);
  } catch {
    return { ok: false, status: 404, reason: "File Not Found" };
  }

  const rel = path.relative(canonicalRoot, canonicalFilePath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, status: 403, reason: "Access Denied: Containment Breach" };
  }

  return { ok: true, canonicalFilePath };
}

export function stripAuthorCspMetaTags(html: string): string {
  return html.replace(
    /<meta\b[^>]*http-equiv\s*=\s*(?:"Content-Security-Policy"|'Content-Security-Policy'|Content-Security-Policy)[^>]*>/gi,
    ""
  );
}

export interface AssetRequestEvaluationInput {
  method: string;
  url: string;
  initiatorOrigin?: string | null;
  rangeHeader?: string | null;
}

export async function evaluateAssetProtocolRequest(
  req: AssetRequestEvaluationInput,
  activeSessionId: string,
  canonicalSessionRoot: string,
  expectedEntryPath: string
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  const parsed = validateAndParseAssetUrl(req.url);
  if (!parsed.ok) {
    return new Response(parsed.reason, { status: 403 });
  }

  const { url, segments, decodedPath: normalizedLogicalPath } = parsed;
  const canonicalExpectedDecodedPath = normalizeExpectedDecodedEntryPath(expectedEntryPath);

  const expectedOrigin = `mf-asset://${activeSessionId}`;
  if (
    url.protocol !== "mf-asset:" ||
    url.hostname !== activeSessionId ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return new Response("Access Denied: Invalid Session Origin", { status: 403 });
  }

  if (req.initiatorOrigin === undefined) {
    if (normalizedLogicalPath !== canonicalExpectedDecodedPath) {
      return new Response("Access Denied: Browser-Started Non-Entry Request Prohibited", {
        status: 403,
      });
    }
  } else {
    if (
      req.initiatorOrigin === null ||
      req.initiatorOrigin === "null" ||
      req.initiatorOrigin === "" ||
      req.initiatorOrigin !== expectedOrigin
    ) {
      return new Response("Access Denied: Invalid, Empty, or Opaque Initiator Origin", {
        status: 403,
      });
    }
  }

  const contained = resolveSafeContainedPathSync(canonicalSessionRoot, segments);
  if (!contained.ok) {
    return new Response(contained.reason, { status: contained.status });
  }

  const ext = path.extname(contained.canonicalFilePath).toLowerCase();
  const mimeType = PREVIEW_ASSET_MIME_MAP[ext];
  if (!mimeType) {
    return new Response("Unsupported Media Type", { status: 415 });
  }

  const fileHandle = await fsPromises.open(contained.canonicalFilePath, "r");
  let fileStats: fs.Stats;
  try {
    fileStats = await fileHandle.stat();
    if (!fileStats.isFile()) {
      await fileHandle.close();
      return new Response("Access Denied: Not a Regular File", { status: 403 });
    }
    if (ext === ".wasm") {
      if (fileStats.size > MAX_WASM_FILE_BYTES) {
        await fileHandle.close();
        return new Response("Payload Too Large: WASM artifact exceeds 25 MB Phase 10C cap", {
          status: 413,
        });
      }
      const headerBuf = Buffer.alloc(8);
      const { bytesRead } = await fileHandle.read(headerBuf, 0, 8, 0);
      if (!isValidWasmHeaderBytes(headerBuf.subarray(0, bytesRead))) {
        await fileHandle.close();
        return new Response("Unsupported Media Type: Invalid WebAssembly binary header", {
          status: 415,
        });
      }
    }
  } catch (err) {
    await fileHandle.close();
    throw err;
  }

  const isEntryDocument =
    normalizedLogicalPath === canonicalExpectedDecodedPath && (ext === ".html" || ext === ".htm");

  let transformedBody: Buffer | null = null;
  if (isEntryDocument) {
    const rawHtml = await fileHandle.readFile({ encoding: "utf8" });
    const sanitizedHtml = injectHtmlHeadPrefix(
      stripAuthorCspMetaTags(rawHtml),
      WORKER_LOCKDOWN_SCRIPT_TAG
    );
    transformedBody = Buffer.from(sanitizedHtml, "utf8");
  }

  const totalSize = transformedBody ? transformedBody.length : fileStats.size;

  const baseHeaders: Record<string, string> = {
    "Content-Type": mimeType,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Accept-Ranges": "bytes",
  };

  if (isEntryDocument) {
    baseHeaders["Content-Security-Policy"] = buildPreviewEntryCsp(expectedOrigin);
  } else if (ext === ".js" || ext === ".mjs") {
    baseHeaders["Content-Security-Policy"] = buildPreviewWorkerScriptCsp(expectedOrigin);
  }

  if (req.method === "HEAD") {
    await fileHandle.close();
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, "Content-Length": String(totalSize) },
    });
  }

  const rangeResult = parseByteRange(req.rangeHeader ?? null, totalSize);
  if (rangeResult.kind === "unsatisfiable") {
    await fileHandle.close();
    return new Response("Range Not Satisfiable", {
      status: 416,
      headers: { "Content-Range": `bytes */${totalSize}` },
    });
  }

  if (totalSize === 0) {
    await fileHandle.close();
    return new Response(new Uint8Array(0), {
      status: 200,
      headers: { ...baseHeaders, "Content-Length": "0" },
    });
  }

  const start = rangeResult.kind === "partial" ? rangeResult.start : 0;
  const end = rangeResult.kind === "partial" ? rangeResult.end : totalSize - 1;
  const status = rangeResult.kind === "partial" ? 206 : 200;

  if (rangeResult.kind === "partial") {
    baseHeaders["Content-Range"] = `bytes ${start}-${end}/${totalSize}`;
  }
  baseHeaders["Content-Length"] = String(end - start + 1);

  if (transformedBody) {
    await fileHandle.close();
    return new Response(new Uint8Array(transformedBody.subarray(start, end + 1)), {
      status,
      headers: baseHeaders,
    });
  }

  const nodeStream = fileHandle.createReadStream({ start, end, autoClose: true });
  const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream;
  return new Response(webStream, { status, headers: baseHeaders });
}
