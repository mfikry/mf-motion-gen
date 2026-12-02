import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RenderFormat } from "../../shared/renderContracts.js";
import { UI_STRINGS } from "../../shared/uiStrings.js";

export type OutputDirErrorCode =
  | "OUTPUT_DIR_NOT_FOUND"
  | "OUTPUT_DIR_NOT_DIRECTORY"
  | "OUTPUT_DIR_NOT_WRITABLE";

export interface OutputDirectoryValidationResult {
  ok: boolean;
  resolvedDir?: string;
  errorCode?: OutputDirErrorCode;
  error?: string;
}

export interface OutputDirectoryFsProbeOps {
  existsSync?: (p: string) => boolean;
  realpathSync?: (p: string) => string;
  statSync?: (p: string) => fs.Stats;
  writeProbeSync?: (probeFilePath: string) => void;
  unlinkSync?: (p: string) => void;
}

/**
 * Validates that a chosen render output path exists, is a directory (not a file),
 * and permits real file creation + deletion in the OS filesystem.
 */
export function validateWritableOutputDirectory(
  rawDirPath: string,
  ops: OutputDirectoryFsProbeOps = {}
): OutputDirectoryValidationResult {
  const trimmed = typeof rawDirPath === "string" ? rawDirPath.trim() : "";
  if (!trimmed) {
    return {
      ok: false,
      errorCode: "OUTPUT_DIR_NOT_FOUND",
      error: UI_STRINGS.exportPanel.outputDirInaccessible,
    };
  }

  const exists = ops.existsSync ?? fs.existsSync;
  const realpath = ops.realpathSync ?? fs.realpathSync;
  const stat = ops.statSync ?? fs.statSync;
  const unlink = ops.unlinkSync ?? fs.unlinkSync;
  const writeProbe =
    ops.writeProbeSync ??
    ((probePath: string) => {
      const fd = fs.openSync(probePath, "wx");
      fs.closeSync(fd);
    });

  let resolvedDir: string;
  try {
    if (!exists(trimmed)) {
      return {
        ok: false,
        errorCode: "OUTPUT_DIR_NOT_FOUND",
        error: UI_STRINGS.exportPanel.outputDirInaccessible,
      };
    }
    resolvedDir = realpath(trimmed);
    const st = stat(resolvedDir);
    if (!st.isDirectory()) {
      return {
        ok: false,
        errorCode: "OUTPUT_DIR_NOT_DIRECTORY",
        error: UI_STRINGS.exportPanel.outputDirInaccessible,
      };
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      errorCode: code === "EACCES" || code === "EPERM" ? "OUTPUT_DIR_NOT_WRITABLE" : "OUTPUT_DIR_NOT_FOUND",
      error:
        code === "EACCES" || code === "EPERM"
          ? UI_STRINGS.exportPanel.outputDirNotWritable
          : UI_STRINGS.exportPanel.outputDirInaccessible,
    };
  }

  const probePath = path.join(resolvedDir, `.mf-write-probe-${crypto.randomUUID().slice(0, 8)}.tmp`);
  try {
    writeProbe(probePath);
    try {
      unlink(probePath);
    } catch {
      // Ignore best-effort probe cleanup if filesystem already cleaned or locked
    }
    return { ok: true, resolvedDir };
  } catch (err: unknown) {
    try {
      if (exists(probePath)) unlink(probePath);
    } catch {
      // Ignore
    }
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        ok: false,
        errorCode: "OUTPUT_DIR_NOT_FOUND",
        error: UI_STRINGS.exportPanel.outputDirInaccessible,
      };
    }
    return {
      ok: false,
      errorCode: "OUTPUT_DIR_NOT_WRITABLE",
      error: UI_STRINGS.exportPanel.outputDirNotWritable,
    };
  }
}

function formatRenderTimestamp(date: Date): string {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}_` +
    `${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  );
}

/**
 * Produces a safe Windows/POSIX base slug from composition title (stripping .html/.htm).
 */
export function sanitizeRenderTitleSlug(compositionTitle: string): string {
  const withoutHtmlExt = compositionTitle.trim().replace(/\.(html?|htm)$/i, "");
  const cleaned = withoutHtmlExt
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned || "composition";
}

/**
 * Generates an automatic unique output path inside `outputDir`, e.g.:
 * `render_anime-v3_20261130_120000.mp4` (appending `_2`, `_3`, ... on collision
 * against existing disk files or `reservedPaths`). Also registers the returned path
 * into `reservedPaths` if provided so consecutive batch enqueues never collide.
 */
export function buildUniqueRenderOutputPath(options: {
  outputDir: string;
  compositionTitle: string;
  format: RenderFormat;
  now?: Date;
  reservedPaths?: Set<string>;
  existsSync?: (p: string) => boolean;
}): string {
  const exists = options.existsSync ?? fs.existsSync;
  const ext = options.format === "mov" ? "mov" : "mp4";
  const slug = sanitizeRenderTitleSlug(options.compositionTitle);
  const stamp = formatRenderTimestamp(options.now ?? new Date());
  const stem = `render_${slug}_${stamp}`;

  let attempt = 1;
  while (true) {
    const fileName = attempt === 1 ? `${stem}.${ext}` : `${stem}_${attempt}.${ext}`;
    const candidate = path.join(options.outputDir, fileName);
    const key = candidate.toLowerCase();
    if (!exists(candidate) && !options.reservedPaths?.has(key)) {
      options.reservedPaths?.add(key);
      return candidate;
    }
    attempt += 1;
  }
}
