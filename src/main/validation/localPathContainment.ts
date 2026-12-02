import fs from "node:fs";
import path from "node:path";
import type { PreflightFinding } from "../../shared/renderContracts.js";

export const FONT_EXT_RE = /\.(woff2?|ttf|otf|eot)$/i;
export const EXTERNAL_URL_RE = /^(?:https?:)?\/\//i;
export const FONT_HOST_RE = /fonts\.(?:googleapis|gstatic)\.com|use\.typekit\.net|fonts\.cdnfonts\.com/i;
export const SKIP_SCHEME_RE = /^(?:data:|blob:|about:|javascript:|mailto:|tel:|#)/i;

export function cleanRefPath(rawRef: string): string {
  const noQuery = rawRef.split(/[?#]/, 1)[0] ?? "";
  return noQuery.trim();
}

export function containsUnsafeColonOrAds(rawSegment: string): boolean {
  if (rawSegment.includes("\0")) return true;
  if (rawSegment.includes(":")) return true;
  if (/%3a/i.test(rawSegment)) return true;
  return false;
}

/**
 * Resolves a candidate local path strictly relative to `baseDir` and verifies
 * Windows ADS safety, URL decoding safety, non-escape containment under `realStageDir`,
 * intermediate symlink/junction absence, and regular-file existence.
 */
export function resolveContainedLocalFile(
  realStageDir: string,
  baseDir: string,
  rawRef: string
): { ok: true; resolvedPath: string } | { ok: false; finding: PreflightFinding } {
  const cleaned = cleanRefPath(rawRef);
  if (!cleaned) {
    return {
      ok: false,
      finding: {
        code: "UNSAFE_ASSET_PATH",
        severity: "error",
        message: `Empty local asset reference "${rawRef}"`,
        reference: rawRef,
      },
    };
  }

  if (/^mf-asset:/i.test(rawRef)) {
    return {
      ok: false,
      finding: {
        code: "HARDCODED_MF_ASSET_DISALLOWED",
        severity: "error",
        message: `Hardcoded mf-asset:// URL is prohibited in authored files (use relative path): "${rawRef}"`,
        reference: rawRef,
      },
    };
  }

  if (/^file:/i.test(rawRef)) {
    return {
      ok: false,
      finding: {
        code: "UNSAFE_ASSET_PATH",
        severity: "error",
        message: `Direct file:// URI is forbidden: "${rawRef}"`,
        reference: rawRef,
      },
    };
  }

  if (containsUnsafeColonOrAds(cleaned)) {
    return {
      ok: false,
      finding: {
        code: "WINDOWS_ADS_REJECTED",
        severity: "error",
        message: `Colon / Windows Alternate Data Stream pattern rejected in path: "${rawRef}"`,
        reference: rawRef,
      },
    };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(cleaned);
  } catch {
    decoded = cleaned;
  }

  if (containsUnsafeColonOrAds(decoded)) {
    return {
      ok: false,
      finding: {
        code: "WINDOWS_ADS_REJECTED",
        severity: "error",
        message: `Encoded colon / ADS pattern rejected in path: "${rawRef}"`,
        reference: rawRef,
      },
    };
  }

  if (path.isAbsolute(decoded) || /^[\\/]/.test(decoded)) {
    return {
      ok: false,
      finding: {
        code: "UNSAFE_ASSET_PATH",
        severity: "error",
        message: `Root-absolute asset paths are disallowed (must be project-relative): "${rawRef}"`,
        reference: rawRef,
      },
    };
  }

  const candidate = path.resolve(baseDir, decoded);
  const relFromStage = path.relative(realStageDir, candidate);
  if (relFromStage.startsWith("..") || path.isAbsolute(relFromStage)) {
    return {
      ok: false,
      finding: {
        code: "UNSAFE_ASSET_PATH",
        severity: "error",
        message: `Path traversal outside composition root rejected: "${rawRef}"`,
        reference: rawRef,
        resolvedPath: candidate,
      },
    };
  }

  const relSegments = relFromStage.split(path.sep).filter(Boolean);
  let walk = realStageDir;
  for (const seg of relSegments) {
    walk = path.join(walk, seg);
    if (!fs.existsSync(walk)) {
      return {
        ok: false,
        finding: {
          code: FONT_EXT_RE.test(cleaned) ? "MISSING_CSS_FONT" : "MISSING_LOCAL_ASSET",
          severity: "error",
          message: `Missing local asset on disk: "${rawRef}"`,
          reference: rawRef,
          resolvedPath: candidate,
        },
      };
    }
    try {
      if (fs.lstatSync(walk).isSymbolicLink()) {
        return {
          ok: false,
          finding: {
            code: "ASSET_SYMLINK_ESCAPE",
            severity: "error",
            message: `Symbolic link or NTFS junction prohibited in asset path: "${rawRef}"`,
            reference: rawRef,
            resolvedPath: walk,
          },
        };
      }
    } catch {
      return {
        ok: false,
        finding: {
          code: "MISSING_LOCAL_ASSET",
          severity: "error",
          message: `Unreadable asset path segment: "${rawRef}"`,
          reference: rawRef,
          resolvedPath: walk,
        },
      };
    }
  }

  if (!fs.existsSync(candidate)) {
    return {
      ok: false,
      finding: {
        code: FONT_EXT_RE.test(cleaned) ? "MISSING_CSS_FONT" : "MISSING_LOCAL_ASSET",
        severity: "error",
        message: `Missing local asset on disk: "${rawRef}"`,
        reference: rawRef,
        resolvedPath: candidate,
      },
    };
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    return {
      ok: false,
      finding: {
        code: "MISSING_LOCAL_ASSET",
        severity: "error",
        message: `Unreadable local asset: "${rawRef}"`,
        reference: rawRef,
        resolvedPath: candidate,
      },
    };
  }

  const relReal = path.relative(realStageDir, realTarget);
  if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
    return {
      ok: false,
      finding: {
        code: "ASSET_SYMLINK_ESCAPE",
        severity: "error",
        message: `Symlink resolves outside stage root: "${rawRef}"`,
        reference: rawRef,
        resolvedPath: realTarget,
      },
    };
  }

  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    return {
      ok: false,
      finding: {
        code: "MISSING_LOCAL_ASSET",
        severity: "error",
        message: `Asset path does not point to a regular file: "${rawRef}"`,
        reference: rawRef,
        resolvedPath: realTarget,
      },
    };
  }

  return { ok: true, resolvedPath: realTarget };
}
