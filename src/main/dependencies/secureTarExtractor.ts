import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import { applyReadOnlyAttributeSync, purgeSessionDirectorySync } from "../import/sessionFsUtils.js";

export const MAX_TAR_DOWNLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_TAR_UNCOMPRESSED_BYTES = 60 * 1024 * 1024;
export const MAX_TAR_ENTRY_BYTES = 20 * 1024 * 1024;
export const MAX_TAR_ENTRIES = 500;
export const MAX_TAR_COMPRESSION_RATIO = 100;
export const DEFAULT_RATIO_MIN_CHECK_BYTES = 64 * 1024;

export interface TarSecurityLimits {
  maxDownloadBytes: number;
  maxUncompressedBytes: number;
  maxEntryBytes: number;
  maxEntries: number;
  maxCompressionRatio: number;
  ratioMinOutputBytes: number;
}

export const DEFAULT_TAR_SECURITY_LIMITS: TarSecurityLimits = {
  maxDownloadBytes: MAX_TAR_DOWNLOAD_BYTES,
  maxUncompressedBytes: MAX_TAR_UNCOMPRESSED_BYTES,
  maxEntryBytes: MAX_TAR_ENTRY_BYTES,
  maxEntries: MAX_TAR_ENTRIES,
  maxCompressionRatio: MAX_TAR_COMPRESSION_RATIO,
  ratioMinOutputBytes: DEFAULT_RATIO_MIN_CHECK_BYTES,
};

const FORBIDDEN_TAR_EXT_RE = /\.(?:wasm|node|dll|exe|com|bat|cmd|ps1|sh|so|dylib|msi|vbs|scr)$/i;
const ALLOWED_TAR_EXT_RE = /\.(?:js|mjs|cjs|json|md|txt|map|license)$/i;
const RESERVED_WIN_NAMES_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export type SecureTarErrorCode =
  | "TAR_LIMIT_EXCEEDED"
  | "TAR_UNSAFE_PATH"
  | "TAR_FORBIDDEN_ENTRY_TYPE"
  | "TAR_DUPLICATE_PATH"
  | "TAR_FORBIDDEN_ARTIFACT"
  | "TAR_MALFORMED";

export class SecureTarError extends Error {
  readonly code: SecureTarErrorCode;

  constructor(code: SecureTarErrorCode, message: string) {
    super(message);
    this.name = "SecureTarError";
    this.code = code;
  }
}

export interface ExtractedTarResult {
  targetDir: string;
  fileCount: number;
  totalBytes: number;
  sha256ByRelPath: Record<string, string>;
}

export interface ExtractTarOptions {
  stripPackagePrefix?: boolean;
  allowedRelPathFilter?: (relPosix: string) => boolean;
  limits?: Partial<TarSecurityLimits>;
  /** Test-only mid-extraction fault injector (triggers after N written files) */
  simulateFailureAfterFilesForTest?: number;
}

function resolveTarLimits(partial?: Partial<TarSecurityLimits>): TarSecurityLimits {
  return {
    maxDownloadBytes: partial?.maxDownloadBytes ?? DEFAULT_TAR_SECURITY_LIMITS.maxDownloadBytes,
    maxUncompressedBytes: partial?.maxUncompressedBytes ?? DEFAULT_TAR_SECURITY_LIMITS.maxUncompressedBytes,
    maxEntryBytes: partial?.maxEntryBytes ?? DEFAULT_TAR_SECURITY_LIMITS.maxEntryBytes,
    maxEntries: partial?.maxEntries ?? DEFAULT_TAR_SECURITY_LIMITS.maxEntries,
    maxCompressionRatio: partial?.maxCompressionRatio ?? DEFAULT_TAR_SECURITY_LIMITS.maxCompressionRatio,
    ratioMinOutputBytes: partial?.ratioMinOutputBytes ?? DEFAULT_TAR_SECURITY_LIMITS.ratioMinOutputBytes,
  };
}

function sanitizeTarRelPath(rawName: string, stripLeadingPackagePrefix: boolean): string[] {
  let clean = rawName.replace(/\0.*$/, "");
  if (stripLeadingPackagePrefix && clean.startsWith("package/")) {
    clean = clean.slice("package/".length);
  }
  if (!clean || clean.includes("\0") || clean.includes("\\") || clean.includes(":")) {
    throw new SecureTarError("TAR_UNSAFE_PATH", `Unsafe TAR entry path: "${rawName}"`);
  }
  if (clean.startsWith("/") || /^[A-Za-z]:/.test(clean) || clean.startsWith("//")) {
    throw new SecureTarError("TAR_UNSAFE_PATH", `Absolute or UNC TAR path prohibited: "${rawName}"`);
  }
  const normalized = clean.replace(/\/+$/, "");
  if (!normalized) return [];
  const segs = normalized.split("/");
  for (const s of segs) {
    if (
      !s ||
      s === "." ||
      s === ".." ||
      s.includes(":") ||
      /[. ]$/.test(s) ||
      RESERVED_WIN_NAMES_RE.test(s)
    ) {
      throw new SecureTarError("TAR_UNSAFE_PATH", `Illegal path segment "${s}" in TAR entry "${rawName}"`);
    }
  }
  return segs;
}

function parsePaxRecords(buf: Buffer): Record<string, string> {
  const pax: Record<string, string> = {};
  const txt = buf.toString("utf8");
  let pos = 0;
  while (pos < txt.length) {
    const sp = txt.indexOf(" ", pos);
    if (sp < 0) break;
    const len = Number.parseInt(txt.slice(pos, sp), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > txt.length) {
      throw new SecureTarError("TAR_MALFORMED", "Malformed PAX extended header length in TAR");
    }
    const record = txt.slice(sp + 1, pos + len - 1);
    const eq = record.indexOf("=");
    if (eq > 0) {
      pax[record.slice(0, eq)] = record.slice(eq + 1);
    }
    pos += len;
  }
  return pax;
}

/**
 * Incremental TAR block & entry stream consumer enforcing limits per chunk during
 * decompression so bombs/oversized entries abort immediately without full-archive buffering.
 */
class IncrementalTarConsumer {
  private readonly limits: TarSecurityLimits;
  private readonly stripPackagePrefix: boolean;
  private readonly realDestDir: string;
  private readonly allowedRelPathFilter?: (relPosix: string) => boolean;
  private readonly simulateFailureAfterFiles?: number;

  private readonly seenLowerPaths = new Set<string>();
  readonly sha256ByRelPath: Record<string, string> = {};
  fileCount = 0;
  totalExtractedBytes = 0;

  private tail: Buffer = Buffer.alloc(0);
  private entryCount = 0;
  private paxHeaders: Record<string, string> = {};
  private gnuLongName: string | null = null;
  private gnuLongLink: string | null = null;
  private endedAtZeroHeader = false;

  private activeEntry: {
    kind: "file" | "meta";
    typeFlag: string;
    relPosix: string;
    expectedSize: number;
    remainingBytes: number;
    paddingRemaining: number;
    fd: number | null;
    hash: crypto.Hash | null;
    metaChunks: Buffer[];
    skipWrite: boolean;
  } | null = null;

  constructor(params: {
    realDestDir: string;
    limits: TarSecurityLimits;
    stripPackagePrefix: boolean;
    allowedRelPathFilter?: (relPosix: string) => boolean;
    simulateFailureAfterFiles?: number;
  }) {
    this.realDestDir = params.realDestDir;
    this.limits = params.limits;
    this.stripPackagePrefix = params.stripPackagePrefix;
    this.allowedRelPathFilter = params.allowedRelPathFilter;
    this.simulateFailureAfterFiles = params.simulateFailureAfterFiles;
  }

  pushChunk(chunk: Buffer): void {
    if (this.endedAtZeroHeader || chunk.length === 0) return;

    const combined = this.tail.length > 0 ? Buffer.concat([this.tail, chunk]) : chunk;
    let offset = 0;

    while (offset < combined.length && !this.endedAtZeroHeader) {
      if (this.activeEntry) {
        const entry = this.activeEntry;
        if (entry.remainingBytes > 0) {
          const take = Math.min(entry.remainingBytes, combined.length - offset);
          const slice = combined.subarray(offset, offset + take);
          offset += take;
          entry.remainingBytes -= take;

          if (entry.kind === "meta") {
            entry.metaChunks.push(Buffer.from(slice));
          } else if (!entry.skipWrite && entry.fd !== null && entry.hash) {
            this.totalExtractedBytes += slice.length;
            if (this.totalExtractedBytes > this.limits.maxUncompressedBytes) {
              throw new SecureTarError(
                "TAR_LIMIT_EXCEEDED",
                `Extracted TAR payload exceeds uncompressed limit (${this.limits.maxUncompressedBytes} B)`
              );
            }
            fs.writeSync(entry.fd, slice);
            entry.hash.update(slice);
          }

          if (entry.remainingBytes === 0 && entry.fd !== null) {
            fs.closeSync(entry.fd);
            entry.fd = null;
          }
          continue;
        }

        if (entry.paddingRemaining > 0) {
          const skip = Math.min(entry.paddingRemaining, combined.length - offset);
          offset += skip;
          entry.paddingRemaining -= skip;
          if (entry.paddingRemaining > 0) continue;
        }

        this.finalizeActiveEntry();
        continue;
      }

      if (combined.length - offset < 512) {
        break;
      }

      const hdr = combined.subarray(offset, offset + 512);
      offset += 512;
      if (hdr.every((b) => b === 0)) {
        this.endedAtZeroHeader = true;
        break;
      }

      this.beginHeader(hdr);
    }

    this.tail = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
  }

  finish(): void {
    if (this.activeEntry) {
      if (this.activeEntry.remainingBytes > 0) {
        throw new SecureTarError("TAR_MALFORMED", `Truncated TAR entry "${this.activeEntry.relPosix}"`);
      }
      this.finalizeActiveEntry();
    }
  }

  closeOpenHandles(): void {
    if (this.activeEntry?.fd !== null && this.activeEntry?.fd !== undefined) {
      try {
        fs.closeSync(this.activeEntry.fd);
      } catch {
        // Ignore close error during rollback
      }
      this.activeEntry.fd = null;
    }
  }

  private beginHeader(hdr: Buffer): void {
    this.entryCount += 1;
    if (this.entryCount > this.limits.maxEntries) {
      throw new SecureTarError(
        "TAR_LIMIT_EXCEEDED",
        `TAR entry count exceeds limit (${this.limits.maxEntries})`
      );
    }

    const rawName = hdr.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = hdr.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const typeFlag = String.fromCharCode(hdr[156] || 48);
    const sizeOctal = hdr.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = sizeOctal ? Number.parseInt(sizeOctal, 8) : 0;
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new SecureTarError("TAR_MALFORMED", `Invalid TAR entry byte size for "${rawName}"`);
    }

    const paddingRemaining = (512 - (size % 512)) % 512;

    if (typeFlag === "x" || typeFlag === "g" || typeFlag === "L" || typeFlag === "K") {
      if (size > 256 * 1024) {
        throw new SecureTarError("TAR_LIMIT_EXCEEDED", "TAR metadata header exceeds safe size limit");
      }
      this.activeEntry = {
        kind: "meta",
        typeFlag,
        relPosix: rawName,
        expectedSize: size,
        remainingBytes: size,
        paddingRemaining,
        fd: null,
        hash: null,
        metaChunks: [],
        skipWrite: true,
      };
      if (size === 0 && paddingRemaining === 0) {
        this.finalizeActiveEntry();
      }
      return;
    }

    const fullRawName = this.paxHeaders.path || this.gnuLongName || (prefix ? `${prefix}/${rawName}` : rawName);
    this.paxHeaders = {};
    this.gnuLongName = null;
    const hadLongLink = Boolean(this.gnuLongLink);
    this.gnuLongLink = null;

    if (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "5") {
      throw new SecureTarError(
        "TAR_FORBIDDEN_ENTRY_TYPE",
        `Forbidden TAR entry type '${typeFlag}' (symlink/hardlink/special prohibited): "${fullRawName}"`
      );
    }
    if (hadLongLink) {
      throw new SecureTarError("TAR_FORBIDDEN_ENTRY_TYPE", "TAR link target prohibited");
    }

    const segments = sanitizeTarRelPath(fullRawName, this.stripPackagePrefix);
    if (segments.length === 0) {
      this.activeEntry = {
        kind: "file",
        typeFlag,
        relPosix: "",
        expectedSize: size,
        remainingBytes: size,
        paddingRemaining,
        fd: null,
        hash: null,
        metaChunks: [],
        skipWrite: true,
      };
      if (size === 0 && paddingRemaining === 0) this.finalizeActiveEntry();
      return;
    }

    const relPosix = segments.join("/");
    const lowerKey = relPosix.toLowerCase();
    if (this.seenLowerPaths.has(lowerKey)) {
      throw new SecureTarError(
        "TAR_DUPLICATE_PATH",
        `Duplicate or case-colliding TAR path rejected: "${relPosix}"`
      );
    }
    this.seenLowerPaths.add(lowerKey);

    if (typeFlag === "5") {
      const dirPath = path.resolve(this.realDestDir, ...segments);
      const rel = path.relative(this.realDestDir, dirPath);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new SecureTarError("TAR_UNSAFE_PATH", `Directory escapes target root: "${relPosix}"`);
      }
      fs.mkdirSync(dirPath, { recursive: true });
      this.activeEntry = {
        kind: "file",
        typeFlag,
        relPosix,
        expectedSize: size,
        remainingBytes: size,
        paddingRemaining,
        fd: null,
        hash: null,
        metaChunks: [],
        skipWrite: true,
      };
      if (size === 0 && paddingRemaining === 0) this.finalizeActiveEntry();
      return;
    }

    if (size > this.limits.maxEntryBytes) {
      throw new SecureTarError(
        "TAR_LIMIT_EXCEEDED",
        `TAR entry "${relPosix}" size (${size} B) exceeds max entry limit (${this.limits.maxEntryBytes} B)`
      );
    }

    if (segments[0] === "node_modules" || FORBIDDEN_TAR_EXT_RE.test(relPosix)) {
      throw new SecureTarError(
        "TAR_FORBIDDEN_ARTIFACT",
        `Prohibited binary/WASM/nested-node_modules artifact in TAR: "${relPosix}"`
      );
    }

    const filterSkipped = Boolean(this.allowedRelPathFilter && !this.allowedRelPathFilter(relPosix));
    if (!filterSkipped) {
      const baseUpper = path.basename(relPosix).toUpperCase();
      if (!ALLOWED_TAR_EXT_RE.test(relPosix) && baseUpper !== "LICENSE") {
        throw new SecureTarError(
          "TAR_FORBIDDEN_ARTIFACT",
          `Unsupported/non-browser artifact extension rejected in TAR: "${relPosix}"`
        );
      }
      if (this.totalExtractedBytes + size > this.limits.maxUncompressedBytes) {
        throw new SecureTarError(
          "TAR_LIMIT_EXCEEDED",
          `Extracted TAR payload exceeds uncompressed limit (${this.limits.maxUncompressedBytes} B)`
        );
      }
    }

    let fd: number | null = null;
    let hash: crypto.Hash | null = null;
    if (!filterSkipped) {
      const outPath = path.resolve(this.realDestDir, ...segments);
      const relOut = path.relative(this.realDestDir, outPath);
      if (!relOut || relOut.startsWith("..") || path.isAbsolute(relOut)) {
        throw new SecureTarError("TAR_UNSAFE_PATH", `File escapes target root: "${relPosix}"`);
      }
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fd = fs.openSync(outPath, "w");
      hash = crypto.createHash("sha256");
    }

    this.activeEntry = {
      kind: "file",
      typeFlag,
      relPosix,
      expectedSize: size,
      remainingBytes: size,
      paddingRemaining,
      fd,
      hash,
      metaChunks: [],
      skipWrite: filterSkipped,
    };

    if (size === 0 && paddingRemaining === 0) {
      this.finalizeActiveEntry();
    }
  }

  private finalizeActiveEntry(): void {
    const entry = this.activeEntry;
    this.activeEntry = null;
    if (!entry) return;

    if (entry.fd !== null) {
      fs.closeSync(entry.fd);
      entry.fd = null;
    }

    if (entry.kind === "meta") {
      const buf = Buffer.concat(entry.metaChunks);
      if (entry.typeFlag === "x" || entry.typeFlag === "g") {
        Object.assign(this.paxHeaders, parsePaxRecords(buf));
      } else if (entry.typeFlag === "L") {
        this.gnuLongName = buf.toString("utf8").replace(/\0.*$/, "");
      } else if (entry.typeFlag === "K") {
        this.gnuLongLink = buf.toString("utf8").replace(/\0.*$/, "");
      }
      return;
    }

    if (!entry.skipWrite && entry.relPosix && entry.hash) {
      this.sha256ByRelPath[entry.relPosix] = entry.hash.digest("hex");
      this.fileCount += 1;
      if (
        this.simulateFailureAfterFiles !== undefined &&
        this.fileCount >= this.simulateFailureAfterFiles
      ) {
        throw new SecureTarError(
          "TAR_MALFORMED",
          `Simulated mid-extraction failure after ${this.fileCount} file(s)`
        );
      }
    }
  }
}

/**
 * True streaming hardened `.tgz` extractor enforcing download size, uncompressed output cap,
 * per-entry size cap, compression ratio bomb threshold, and archive entry safety incrementally
 * during chunk-by-chunk gzip decompression.
 */
export async function extractTarGzStreamSecurely(
  source: Readable | Buffer,
  destDir: string,
  options: ExtractTarOptions = {}
): Promise<ExtractedTarResult> {
  const limits = resolveTarLimits(options.limits);
  const stripPackagePrefix = options.stripPackagePrefix ?? true;

  fs.mkdirSync(destDir, { recursive: true });
  const realDestDir = fs.realpathSync(destDir);
  const consumer = new IncrementalTarConsumer({
    realDestDir,
    limits,
    stripPackagePrefix,
    allowedRelPathFilter: options.allowedRelPathFilter,
    simulateFailureAfterFiles: options.simulateFailureAfterFilesForTest,
  });

  const readableSource: Readable = Buffer.isBuffer(source)
    ? Readable.from(
        (function* () {
          const chunkLen = 16 * 1024;
          for (let off = 0; off < source.length; off += chunkLen) {
            yield source.subarray(off, Math.min(source.length, off + chunkLen));
          }
        })()
      )
    : source;

  const gunzip = zlib.createGunzip({ chunkSize: 16 * 1024 });
  let compressedBytesRead = 0;
  let totalDecompressedBytes = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (rawErr: unknown) => {
        if (settled) return;
        settled = true;
        readableSource.destroy();
        gunzip.destroy();
        const err =
          rawErr instanceof SecureTarError
            ? rawErr
            : new SecureTarError(
                "TAR_MALFORMED",
                `Failed safe streaming gzip extraction: ${rawErr instanceof Error ? rawErr.message : String(rawErr)}`
              );
        reject(err);
      };

      readableSource.on("data", (compChunk: Buffer) => {
        compressedBytesRead += compChunk.length;
        if (compressedBytesRead > limits.maxDownloadBytes) {
          fail(
            new SecureTarError(
              "TAR_LIMIT_EXCEEDED",
              `Compressed archive stream exceeds limit (${limits.maxDownloadBytes} B)`
            )
          );
        }
      });
      readableSource.on("error", fail);

      gunzip.on("data", (decompressedChunk: Buffer) => {
        if (settled) return;
        try {
          totalDecompressedBytes += decompressedChunk.length;
          if (totalDecompressedBytes > limits.maxUncompressedBytes) {
            throw new SecureTarError(
              "TAR_LIMIT_EXCEEDED",
              `Uncompressed TAR stream (${totalDecompressedBytes} B) exceeds ${limits.maxUncompressedBytes} B`
            );
          }

          if (totalDecompressedBytes > limits.ratioMinOutputBytes) {
            const denominator = Math.max(compressedBytesRead, 1);
            const ratio = totalDecompressedBytes / denominator;
            if (ratio > limits.maxCompressionRatio) {
              throw new SecureTarError(
                "TAR_LIMIT_EXCEEDED",
                `TAR streaming decompression ratio (${ratio.toFixed(1)}:1) exceeds bomb threshold (${limits.maxCompressionRatio}:1)`
              );
            }
          }

          consumer.pushChunk(decompressedChunk);
        } catch (err) {
          fail(err);
        }
      });

      gunzip.on("error", fail);
      gunzip.on("end", () => {
        if (settled) return;
        try {
          if (totalDecompressedBytes > limits.ratioMinOutputBytes) {
            const denominator = Math.max(compressedBytesRead, 1);
            const ratio = totalDecompressedBytes / denominator;
            if (ratio > limits.maxCompressionRatio) {
              throw new SecureTarError(
                "TAR_LIMIT_EXCEEDED",
                `TAR decompression ratio (${ratio.toFixed(1)}:1) exceeds bomb threshold (${limits.maxCompressionRatio}:1)`
              );
            }
          }
          consumer.finish();
          settled = true;
          resolve();
        } catch (err) {
          fail(err);
        }
      });

      readableSource.pipe(gunzip);
    });

    applyReadOnlyAttributeSync(realDestDir);
    return {
      targetDir: realDestDir,
      fileCount: consumer.fileCount,
      totalBytes: consumer.totalExtractedBytes,
      sha256ByRelPath: consumer.sha256ByRelPath,
    };
  } catch (err) {
    consumer.closeOpenHandles();
    purgeSessionDirectorySync(realDestDir);
    throw err;
  }
}

/**
 * Synchronous hardened TAR / .tgz buffer extractor implementing Mandate Section 3.2 controls:
 * enforces download, uncompressed size, per-entry size, compression ratio, path safety,
 * duplicate path rejection, and zero partial files on failure.
 */
export function extractTarGzBufferSecurely(
  tgzBuffer: Buffer,
  destDir: string,
  options: ExtractTarOptions = {}
): ExtractedTarResult {
  const limits = resolveTarLimits(options.limits);
  if (tgzBuffer.length > limits.maxDownloadBytes) {
    throw new SecureTarError(
      "TAR_LIMIT_EXCEEDED",
      `Compressed archive (${tgzBuffer.length} B) exceeds limit (${limits.maxDownloadBytes} B)`
    );
  }

  let tarBuf: Buffer;
  try {
    tarBuf = zlib.gunzipSync(tgzBuffer, { maxOutputLength: limits.maxUncompressedBytes });
  } catch (err: unknown) {
    const code = err && typeof err === "object" ? (err as { code?: string }).code : undefined;
    const msg = err instanceof Error ? err.message : String(err);
    if (code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength/i.test(msg)) {
      throw new SecureTarError(
        "TAR_LIMIT_EXCEEDED",
        `Uncompressed TAR output exceeded cap (${limits.maxUncompressedBytes} B)`
      );
    }
    throw new SecureTarError("TAR_MALFORMED", `Failed safe gzip decompression: ${msg}`);
  }

  if (tarBuf.length > limits.maxUncompressedBytes) {
    throw new SecureTarError(
      "TAR_LIMIT_EXCEEDED",
      `Uncompressed TAR (${tarBuf.length} B) exceeds ${limits.maxUncompressedBytes} B`
    );
  }

  const compressionRatio = tgzBuffer.length > 0 ? tarBuf.length / tgzBuffer.length : tarBuf.length;
  if (tarBuf.length > limits.ratioMinOutputBytes && compressionRatio > limits.maxCompressionRatio) {
    throw new SecureTarError(
      "TAR_LIMIT_EXCEEDED",
      `TAR decompression ratio (${compressionRatio.toFixed(1)}:1) exceeds bomb threshold`
    );
  }

  fs.mkdirSync(destDir, { recursive: true });
  const realDestDir = fs.realpathSync(destDir);
  const stripPackagePrefix = options.stripPackagePrefix ?? true;
  const consumer = new IncrementalTarConsumer({
    realDestDir,
    limits,
    stripPackagePrefix,
    allowedRelPathFilter: options.allowedRelPathFilter,
    simulateFailureAfterFiles: options.simulateFailureAfterFilesForTest,
  });

  try {
    const step = 16 * 1024;
    for (let off = 0; off < tarBuf.length; off += step) {
      consumer.pushChunk(tarBuf.subarray(off, Math.min(tarBuf.length, off + step)));
    }
    consumer.finish();
    applyReadOnlyAttributeSync(realDestDir);
    return {
      targetDir: realDestDir,
      fileCount: consumer.fileCount,
      totalBytes: consumer.totalExtractedBytes,
      sha256ByRelPath: consumer.sha256ByRelPath,
    };
  } catch (err) {
    consumer.closeOpenHandles();
    purgeSessionDirectorySync(realDestDir);
    throw err;
  }
}
