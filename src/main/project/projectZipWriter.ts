import crypto from "node:crypto";
import fs from "node:fs";
import { promises as fsPromises } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { ProjectArchiveError } from "../../shared/projectContracts.js";
import {
  MAX_ZIP_COMPRESSION_RATIO,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_UNCOMPRESSED_BYTES,
} from "../import/secureZipExtractor.js";

export interface ZipWriterSourceEntry {
  archiveRelPath: string;
  sourcePath?: string;
  buffer?: Buffer;
}

export interface ZipWriteResult {
  entryCount: number;
  totalUncompressedBytes: number;
  totalCompressedBytes: number;
  zipSizeBytes: number;
  fileSha256ByRelPath: Record<string, string>;
}

interface WrittenCdRecord {
  nameBuf: Buffer;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(crc: number, buf: Buffer): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function assertValidZipArchiveEntryPath(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  if (
    !norm ||
    norm.startsWith("/") ||
    norm.includes(":") ||
    norm.includes("\0") ||
    norm.includes("//")
  ) {
    throw new ProjectArchiveError("PROJECT_UNSAFE_PATH", `Invalid archive entry path: "${relPath}"`);
  }
  const segs = norm.split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || /[. ]$/.test(s))) {
    throw new ProjectArchiveError("PROJECT_UNSAFE_PATH", `Unsafe archive path segment: "${relPath}"`);
  }
  return norm;
}

function buildLocalFileHeader(params: {
  nameBuf: Buffer;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
}): Buffer {
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4); // Version needed to extract (2.0)
  lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
  lfh.writeUInt16LE(params.compressionMethod, 8);
  lfh.writeUInt16LE(0, 10); // Deterministic mtime
  lfh.writeUInt16LE(0x5421, 12); // Deterministic mdate
  lfh.writeUInt32LE(params.crc32 >>> 0, 14);
  lfh.writeUInt32LE(params.compressedSize >>> 0, 18);
  lfh.writeUInt32LE(params.uncompressedSize >>> 0, 22);
  lfh.writeUInt16LE(params.nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);
  return lfh;
}

function buildCentralDirectoryHeader(rec: WrittenCdRecord): Buffer {
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(0x031e, 4); // Unix/Zip version made by
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
  cdh.writeUInt16LE(rec.compressionMethod, 10);
  cdh.writeUInt16LE(0, 12);
  cdh.writeUInt16LE(0x5421, 14);
  cdh.writeUInt32LE(rec.crc32 >>> 0, 16);
  cdh.writeUInt32LE(rec.compressedSize >>> 0, 20);
  cdh.writeUInt32LE(rec.uncompressedSize >>> 0, 24);
  cdh.writeUInt16LE(rec.nameBuf.length, 28);
  cdh.writeUInt16LE(0, 30);
  cdh.writeUInt16LE(0, 32);
  cdh.writeUInt16LE(0, 34);
  cdh.writeUInt16LE(0, 36);
  // External attribute: standard regular file mode 0o100644 in upper 16 bits
  cdh.writeUInt32LE(((0o100644 << 16) >>> 0), 38);
  cdh.writeUInt32LE(rec.localHeaderOffset >>> 0, 42);
  return cdh;
}

async function writeAllAt(
  fh: fsPromises.FileHandle,
  buf: Buffer,
  fileOffset: number
): Promise<number> {
  let written = 0;
  while (written < buf.length) {
    const res = await fh.write(buf, written, buf.length - written, fileOffset + written);
    written += res.bytesWritten;
  }
  return written;
}

async function streamStoredPayload(
  source: ZipWriterSourceEntry,
  outFh: fsPromises.FileHandle,
  dataStartOffset: number
): Promise<{ crc32: number; sha256: string; uncompressedSize: number }> {
  const sha = crypto.createHash("sha256");
  let crc = 0;
  let totalBytes = 0;

  if (source.buffer) {
    totalBytes = source.buffer.length;
    crc = updateCrc32(0, source.buffer);
    sha.update(source.buffer);
    await writeAllAt(outFh, source.buffer, dataStartOffset);
    return { crc32: crc, sha256: sha.digest("hex"), uncompressedSize: totalBytes };
  }

  const inFh = await fsPromises.open(source.sourcePath!, "r");
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let readPos = 0;
    while (true) {
      const { bytesRead } = await inFh.read(chunk, 0, chunk.length, readPos);
      if (bytesRead === 0) break;
      const slice = chunk.subarray(0, bytesRead);
      crc = updateCrc32(crc, slice);
      sha.update(slice);
      await writeAllAt(outFh, slice, dataStartOffset + totalBytes);
      readPos += bytesRead;
      totalBytes += bytesRead;
    }
    return { crc32: crc, sha256: sha.digest("hex"), uncompressedSize: totalBytes };
  } finally {
    await inFh.close().catch(() => {});
  }
}

async function streamDeflatedEntry(
  source: ZipWriterSourceEntry,
  outFh: fsPromises.FileHandle,
  dataStartOffset: number,
  remainingGlobalBudget: number
): Promise<{
  compressionMethod: number;
  crc32: number;
  sha256: string;
  compressedSize: number;
  uncompressedSize: number;
}> {
  const sha = crypto.createHash("sha256");
  let crc = 0;
  let uncompressedSize = 0;
  let compressedSize = 0;
  let currentOutPos = dataStartOffset;

  await new Promise<void>((resolve, reject) => {
    const deflater = zlib.createDeflateRaw({ level: 6 });
    let pendingWriteChain = Promise.resolve();
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      deflater.destroy();
      reject(err);
    };

    deflater.on("data", (chunk: Buffer) => {
      const writeOffset = currentOutPos;
      currentOutPos += chunk.length;
      compressedSize += chunk.length;
      const chunkCopy = Buffer.from(chunk);
      pendingWriteChain = pendingWriteChain.then(() =>
        writeAllAt(outFh, chunkCopy, writeOffset).then(() => undefined)
      );
      pendingWriteChain.catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
    });

    deflater.on("error", (err) => fail(err));
    deflater.on("end", () => {
      pendingWriteChain
        .then(() => {
          if (!settled) {
            settled = true;
            resolve();
          }
        })
        .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
    });

    void (async () => {
      try {
        if (source.buffer) {
          uncompressedSize = source.buffer.length;
          if (uncompressedSize > remainingGlobalBudget) {
            fail(
              new ProjectArchiveError(
                "PROJECT_CONTENT_LIMIT_EXCEEDED",
                `Project content exceeds maximum size limit (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes)`
              )
            );
            return;
          }
          crc = updateCrc32(0, source.buffer);
          sha.update(source.buffer);
          deflater.end(source.buffer);
          return;
        }

        const inFh = await fsPromises.open(source.sourcePath!, "r");
        try {
          const chunk = Buffer.allocUnsafe(64 * 1024);
          let readPos = 0;
          while (!settled) {
            const { bytesRead } = await inFh.read(chunk, 0, chunk.length, readPos);
            if (bytesRead === 0) break;
            uncompressedSize += bytesRead;
            if (uncompressedSize > remainingGlobalBudget) {
              fail(
                new ProjectArchiveError(
                  "PROJECT_CONTENT_LIMIT_EXCEEDED",
                  `Project content exceeds maximum size limit (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes)`
                )
              );
              return;
            }
            const copy = Buffer.from(chunk.subarray(0, bytesRead));
            crc = updateCrc32(crc, copy);
            sha.update(copy);
            readPos += bytesRead;
            if (!deflater.write(copy) && !settled) {
              await new Promise<void>((r) => deflater.once("drain", r));
            }
          }
          if (!settled) deflater.end();
        } finally {
          await inFh.close().catch(() => {});
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });

  const shaHex = sha.digest("hex");

  // Guard against legitimate high-redundancy HTML/SVG compressing above extractor's 100:1 bomb ratio
  if (
    uncompressedSize > 0 &&
    (compressedSize === 0 || uncompressedSize / compressedSize > MAX_ZIP_COMPRESSION_RATIO - 5)
  ) {
    await outFh.truncate(dataStartOffset);
    const stored = await streamStoredPayload(source, outFh, dataStartOffset);
    return {
      compressionMethod: 0,
      crc32: stored.crc32,
      sha256: stored.sha256,
      compressedSize: stored.uncompressedSize,
      uncompressedSize: stored.uncompressedSize,
    };
  }

  return {
    compressionMethod: 8,
    crc32: crc,
    sha256: shaHex,
    compressedSize,
    uncompressedSize,
  };
}

/**
 * Streams a ZIP archive cleanly to an open FileHandle using O(64 KB) per-file I/O
 * and standard non-ZIP64 headers compatible with `extractZipSecurely()`.
 */
export async function writeZipArchiveStreamed(
  entries: ZipWriterSourceEntry[],
  targetZipPath: string
): Promise<ZipWriteResult> {
  if (entries.length === 0) {
    throw new ProjectArchiveError("PROJECT_INVALID_MANIFEST", "Cannot write empty project archive");
  }
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new ProjectArchiveError(
      "PROJECT_CONTENT_LIMIT_EXCEEDED",
      `Archive entry count (${entries.length}) exceeds maximum limit (${MAX_ZIP_ENTRIES})`
    );
  }

  const seenLower = new Set<string>();
  const normalizedEntries = entries.map((e) => {
    const normPath = assertValidZipArchiveEntryPath(e.archiveRelPath);
    const lower = normPath.toLowerCase();
    if (seenLower.has(lower)) {
      throw new ProjectArchiveError(
        "PROJECT_UNSAFE_PATH",
        `Duplicate case-insensitive archive path: "${normPath}"`
      );
    }
    seenLower.add(lower);
    if (!e.buffer && !e.sourcePath) {
      throw new ProjectArchiveError("PROJECT_WRITE_FAILED", `Missing source payload for "${normPath}"`);
    }
    return { ...e, archiveRelPath: normPath };
  });

  const fh = await fsPromises.open(targetZipPath, "wx", 0o600);
  try {
    let cursorOffset = 0;
    let totalUncompressedBytes = 0;
    let totalCompressedBytes = 0;
    const cdRecords: WrittenCdRecord[] = [];
    const fileSha256ByRelPath: Record<string, string> = {};

    for (const entry of normalizedEntries) {
      const nameBuf = Buffer.from(entry.archiveRelPath, "utf8");
      const localHeaderOffset = cursorOffset;
      const placeholder = buildLocalFileHeader({
        nameBuf,
        compressionMethod: 8,
        crc32: 0,
        compressedSize: 0,
        uncompressedSize: 0,
      });
      await writeAllAt(fh, placeholder, localHeaderOffset);
      await writeAllAt(fh, nameBuf, localHeaderOffset + 30);

      const dataStart = localHeaderOffset + 30 + nameBuf.length;
      const remainingBudget = MAX_ZIP_UNCOMPRESSED_BYTES - totalUncompressedBytes;
      const written = await streamDeflatedEntry(entry, fh, dataStart, remainingBudget);

      totalUncompressedBytes += written.uncompressedSize;
      totalCompressedBytes += written.compressedSize;
      if (cursorOffset + 30 + nameBuf.length + written.compressedSize > 0xffffffff) {
        throw new ProjectArchiveError(
          "PROJECT_CONTENT_LIMIT_EXCEEDED",
          "Archive size exceeds non-ZIP64 4 GiB offset limit"
        );
      }

      const finalLfh = buildLocalFileHeader({
        nameBuf,
        compressionMethod: written.compressionMethod,
        crc32: written.crc32,
        compressedSize: written.compressedSize,
        uncompressedSize: written.uncompressedSize,
      });
      await writeAllAt(fh, finalLfh, localHeaderOffset);

      cdRecords.push({
        nameBuf,
        compressionMethod: written.compressionMethod,
        crc32: written.crc32,
        compressedSize: written.compressedSize,
        uncompressedSize: written.uncompressedSize,
        localHeaderOffset,
      });
      fileSha256ByRelPath[entry.archiveRelPath] = written.sha256;
      cursorOffset = dataStart + written.compressedSize;
    }

    const cdOffset = cursorOffset;
    let cdCursor = cdOffset;
    for (const rec of cdRecords) {
      const cdh = buildCentralDirectoryHeader(rec);
      await writeAllAt(fh, cdh, cdCursor);
      await writeAllAt(fh, rec.nameBuf, cdCursor + 46);
      cdCursor += 46 + rec.nameBuf.length;
    }
    const cdSize = cdCursor - cdOffset;

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(cdRecords.length, 8);
    eocd.writeUInt16LE(cdRecords.length, 10);
    eocd.writeUInt32LE(cdSize >>> 0, 12);
    eocd.writeUInt32LE(cdOffset >>> 0, 16);
    eocd.writeUInt16LE(0, 20);
    await writeAllAt(fh, eocd, cdCursor);

    const zipSizeBytes = cdCursor + 22;
    await fh.sync();

    return {
      entryCount: cdRecords.length,
      totalUncompressedBytes,
      totalCompressedBytes,
      zipSizeBytes,
      fileSha256ByRelPath,
    };
  } finally {
    await fh.close().catch(() => {});
  }
}

export interface AtomicWriteHooks {
  writeTempArchive?: (tmpPath: string) => Promise<ZipWriteResult>;
  replaceFile?: (tmpPath: string, targetPath: string) => Promise<void>;
}

/**
 * Writes `.mfproj` to a unique temporary file in the same target directory, fsyncs,
 * verifies existence, and atomically replaces the target path via MoveFileEx/rename.
 * On any write/verify/replace failure, cleans up the temporary file and leaves any
 * pre-existing target file completely untouched.
 */
export async function atomicWriteZipArchive(
  entries: ZipWriterSourceEntry[],
  targetZipPath: string,
  hooks: AtomicWriteHooks = {}
): Promise<ZipWriteResult> {
  const resolvedTarget = path.resolve(targetZipPath);
  const parentDir = path.dirname(resolvedTarget);
  fs.mkdirSync(parentDir, { recursive: true });

  const tmpPath = path.join(
    parentDir,
    `${path.basename(resolvedTarget)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`
  );

  try {
    const result = hooks.writeTempArchive
      ? await hooks.writeTempArchive(tmpPath)
      : await writeZipArchiveStreamed(entries, tmpPath);

    if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size < 22) {
      throw new ProjectArchiveError("PROJECT_WRITE_FAILED", "Temporary project archive missing or truncated");
    }

    if (hooks.replaceFile) {
      await hooks.replaceFile(tmpPath, resolvedTarget);
    } else {
      await fsPromises.rename(tmpPath, resolvedTarget);
    }

    return result;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
    } catch {
      // Best-effort temp file cleanup
    }
    if (err instanceof ProjectArchiveError) throw err;
    throw new ProjectArchiveError(
      "PROJECT_WRITE_FAILED",
      `Failed to save project safely without altering existing target: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
