import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import {
  EXPORT_RUNTIME_CSP_VALUE,
  EXPORT_WORKER_SCRIPT_HTTP_CSP,
} from "../../shared/workerSecurityContracts.js";

export interface ExportHttpCspTelemetry {
  injectedScriptCspCount: number;
  injectedHtmlCspCount: number;
  injectedWasmMimeCount: number;
}

interface ExportHttpCspContext {
  active: boolean;
  telemetry: ExportHttpCspTelemetry;
}

const exportCspContextStorage = new AsyncLocalStorage<ExportHttpCspContext>();
const serverContextMap = new WeakMap<http.Server, ExportHttpCspContext>();

const HOOK_INSTALLED_SYMBOL = Symbol.for("mf.exportHttpCspHookInstalled");
const WRITE_HEAD_WRAPPED_SYMBOL = Symbol.for("mf.exportHttpCspWriteHeadWrapped");

const WORKER_SCRIPT_EXTS = new Set([".js", ".mjs", ".cjs"]);
const HTML_EXTS = new Set([".html", ".htm"]);
const WASM_EXT = ".wasm";

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function resolveRequestPolicyHeaders(rawUrl: string | undefined): {
  kind: "script" | "html" | "wasm" | null;
  cspValue: string | null;
  contentType: string | null;
} {
  const cleanUrl = (rawUrl ?? "/").split(/[?#]/, 1)[0] || "/";
  const normalizedPath = cleanUrl === "/" ? "/index.html" : cleanUrl;
  const ext = path.posix.extname(normalizedPath).toLowerCase();

  if (WORKER_SCRIPT_EXTS.has(ext)) {
    return { kind: "script", cspValue: EXPORT_WORKER_SCRIPT_HTTP_CSP, contentType: null };
  }
  if (HTML_EXTS.has(ext)) {
    return { kind: "html", cspValue: EXPORT_RUNTIME_CSP_VALUE, contentType: null };
  }
  if (ext === WASM_EXT) {
    return { kind: "wasm", cspValue: null, contentType: "application/wasm" };
  }
  return { kind: null, cspValue: null, contentType: null };
}

function stripConflictingHeaderKeys(
  headersObj: http.OutgoingHttpHeaders | http.OutgoingHttpHeader[],
  overrideContentType: boolean
): http.OutgoingHttpHeaders | http.OutgoingHttpHeader[] {
  const blockedLower = new Set([
    "content-security-policy",
    "cache-control",
    "x-content-type-options",
  ]);
  if (overrideContentType) {
    blockedLower.add("content-type");
  }
  if (Array.isArray(headersObj)) {
    const filtered: string[] = [];
    for (let i = 0; i + 1 < headersObj.length; i += 2) {
      const k = String(headersObj[i]);
      if (!blockedLower.has(k.toLowerCase())) {
        filtered.push(k, String(headersObj[i + 1]));
      }
    }
    return filtered;
  }
  const copy: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headersObj)) {
    if (!blockedLower.has(k.toLowerCase())) {
      copy[k] = v;
    }
  }
  return copy;
}

function applySecurityHeadersToResponse(
  res: http.ServerResponse,
  cspValue: string | null,
  contentTypeOverride: string | null,
  argHeaders?: http.OutgoingHttpHeaders | http.OutgoingHttpHeader[]
): http.OutgoingHttpHeaders | http.OutgoingHttpHeader[] | undefined {
  for (const existingKey of res.getHeaderNames()) {
    const low = existingKey.toLowerCase();
    if (
      (cspValue && low === "content-security-policy") ||
      (contentTypeOverride && low === "content-type") ||
      low === "cache-control" ||
      low === "x-content-type-options"
    ) {
      res.removeHeader(existingKey);
    }
  }

  if (!argHeaders) {
    if (cspValue) res.setHeader("Content-Security-Policy", cspValue);
    if (contentTypeOverride) res.setHeader("Content-Type", contentTypeOverride);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return undefined;
  }

  const cleaned = stripConflictingHeaderKeys(argHeaders, Boolean(contentTypeOverride));
  if (Array.isArray(cleaned)) {
    if (cspValue) cleaned.push("Content-Security-Policy", cspValue);
    if (contentTypeOverride) cleaned.push("Content-Type", contentTypeOverride);
    cleaned.push("Cache-Control", "no-store", "X-Content-Type-Options", "nosniff");
    return cleaned;
  }

  if (cspValue) cleaned["Content-Security-Policy"] = cspValue;
  if (contentTypeOverride) cleaned["Content-Type"] = contentTypeOverride;
  cleaned["Cache-Control"] = "no-store";
  cleaned["X-Content-Type-Options"] = "nosniff";
  return cleaned;
}

function wrapServerResponseWriteHead(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: ExportHttpCspContext
): void {
  const flaggedRes = res as unknown as Record<symbol, boolean | undefined>;
  if (flaggedRes[WRITE_HEAD_WRAPPED_SYMBOL]) return;
  flaggedRes[WRITE_HEAD_WRAPPED_SYMBOL] = true;

  const method = (req.method ?? "").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return;
  if (!isLoopbackAddress(req.socket?.localAddress)) return;

  const policy = resolveRequestPolicyHeaders(req.url);
  if (!policy.kind || (!policy.cspValue && !policy.contentType)) return;
  const cspValue = policy.cspValue;
  const contentTypeOverride = policy.contentType;
  const kind = policy.kind;

  const origWriteHead = res.writeHead.bind(res);
  let counted = false;

  res.writeHead = function patchedWriteHead(
    statusCode: number,
    statusMessageOrHeaders?:
      | string
      | http.OutgoingHttpHeaders
      | http.OutgoingHttpHeader[],
    maybeHeaders?: http.OutgoingHttpHeaders | http.OutgoingHttpHeader[]
  ): http.ServerResponse {
    const isSuccessOrNotModified =
      (statusCode >= 200 && statusCode < 300) || statusCode === 304;

    if (!isSuccessOrNotModified || !ctx.active) {
      if (typeof statusMessageOrHeaders === "string") {
        return origWriteHead(statusCode, statusMessageOrHeaders, maybeHeaders);
      }
      return origWriteHead(statusCode, statusMessageOrHeaders);
    }

    if (!counted) {
      counted = true;
      if (kind === "script") ctx.telemetry.injectedScriptCspCount += 1;
      else if (kind === "html") ctx.telemetry.injectedHtmlCspCount += 1;
      else if (kind === "wasm") ctx.telemetry.injectedWasmMimeCount += 1;
    }

    if (typeof statusMessageOrHeaders === "string") {
      const updated = applySecurityHeadersToResponse(res, cspValue, contentTypeOverride, maybeHeaders);
      return updated
        ? origWriteHead(statusCode, statusMessageOrHeaders, updated)
        : origWriteHead(statusCode, statusMessageOrHeaders);
    }

    const updated = applySecurityHeadersToResponse(
      res,
      cspValue,
      contentTypeOverride,
      statusMessageOrHeaders
    );
    return updated ? origWriteHead(statusCode, updated) : origWriteHead(statusCode);
  } as typeof res.writeHead;
}

/**
 * Installs an idempotent, AsyncLocalStorage-scoped HTTP server hook on Node's `node:http`
 * `Server.prototype` (plus `http.createServer` ESM export sync) so @hyperframes/producer's
 * internal Hono/node-server instance sends strict CSP headers on `.js`/`.mjs`/`.cjs`/`.html`
 * during Export jobs without modifying `node_modules/`.
 */
export function installExportHttpCspHook(): void {
  const proto = http.Server.prototype as unknown as Record<symbol, boolean | undefined> &
    http.Server;
  if (proto[HOOK_INSTALLED_SYMBOL]) return;
  proto[HOOK_INSTALLED_SYMBOL] = true;

  const origCreateServer = http.createServer;
  http.createServer = function patchedCreateServer(
    this: unknown,
    ...args: Parameters<typeof http.createServer>
  ): http.Server {
    const server = origCreateServer.apply(this, args as never);
    const activeCtx = exportCspContextStorage.getStore();
    if (activeCtx && activeCtx.active) {
      serverContextMap.set(server, activeCtx);
    }
    return server;
  } as typeof http.createServer;

  const origListen = proto.listen;
  proto.listen = function patchedListen(
    this: http.Server,
    ...args: unknown[]
  ): http.Server {
    const activeCtx = exportCspContextStorage.getStore();
    if (activeCtx && activeCtx.active) {
      serverContextMap.set(this, activeCtx);
    }
    return origListen.apply(this, args as never);
  } as typeof proto.listen;

  const origEmit = proto.emit;
  proto.emit = function patchedEmit(
    this: http.Server,
    event: string | symbol,
    ...args: unknown[]
  ): boolean {
    if (event === "request" && args.length >= 2) {
      const ctx = serverContextMap.get(this) ?? exportCspContextStorage.getStore();
      if (ctx && ctx.active) {
        const req = args[0] as http.IncomingMessage;
        const res = args[1] as http.ServerResponse;
        wrapServerResponseWriteHead(req, res, ctx);
      }
    }
    return origEmit.apply(this, [event, ...args] as never);
  };

  try {
    syncBuiltinESMExports();
  } catch {
    // Non-fatal if frozen in specialized harnesses; prototype hooks still apply independently of ESM binding order.
  }
}

export async function withExportHttpCspContext<T>(
  fn: (telemetry: ExportHttpCspTelemetry) => Promise<T>
): Promise<{ result: T; telemetry: ExportHttpCspTelemetry }> {
  installExportHttpCspHook();
  const ctx: ExportHttpCspContext = {
    active: true,
    telemetry: {
      injectedScriptCspCount: 0,
      injectedHtmlCspCount: 0,
      injectedWasmMimeCount: 0,
    },
  };

  try {
    const result = await exportCspContextStorage.run(ctx, () => fn(ctx.telemetry));
    return { result, telemetry: ctx.telemetry };
  } finally {
    ctx.active = false;
  }
}
