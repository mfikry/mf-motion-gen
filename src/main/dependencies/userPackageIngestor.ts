import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { extractZipSecurely } from "../import/secureZipExtractor.js";
import { purgeSessionDirectorySync } from "../import/sessionFsUtils.js";
import type { MaterializeInputFile } from "./mainDependencyCache.js";

export const MAX_USER_PACKAGE_FILE_BYTES = 25 * 1024 * 1024;
const ALLOWED_USER_FILE_EXT_RE = /\.(?:js|mjs|json|md|txt|license)$/i;

export interface PreparedUserPackage {
  packageName: string;
  version: string;
  license: string;
  entrySubpath: string;
  files: MaterializeInputFile[];
}

function inferPackageNameFromFile(fileName: string, requestedPkg?: string): string {
  if (requestedPkg && requestedPkg.trim()) {
    return requestedPkg.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "-");
  }
  const base = fileName.replace(/\.(?:min\.)?(?:m?js|zip)$/i, "").toLowerCase();
  if (base.includes("gsap") || base.includes("scrolltrigger") || base.includes("splittext")) return "gsap";
  if (base.includes("anime")) return "animejs";
  if (base.includes("lottie")) return "lottie-web";
  if (base.includes("three")) return "three";
  if (base.includes("pixi")) return "pixi.js";
  return base.replace(/[^a-z0-9._-]/g, "-") || "user-lib";
}

function inferVersionFromBanner(codeText: string): string {
  const m = /(?:GSAP|VERSION|@version)\s*[:=]?\s*v?(\d+\.\d+\.\d+)/i.exec(codeText.slice(0, 1200));
  return m?.[1] ?? "local-user";
}

/**
 * Passively reads and validates a user-provided `.js`, `.mjs`, or `.zip` package
 * without executing any JS, without invoking npm, and rejecting traversal / symlinks / WASM / native binaries.
 */
export async function prepareUserProvidedPackage(params: {
  filePath: string;
  targetPackageName?: string;
}): Promise<PreparedUserPackage> {
  if (!params.filePath || !fs.existsSync(params.filePath)) {
    throw new Error("Selected local package file does not exist");
  }
  const lstat = fs.lstatSync(params.filePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error("User-provided package cannot be a symbolic link or directory");
  }
  if (lstat.size === 0 || lstat.size > MAX_USER_PACKAGE_FILE_BYTES) {
    throw new Error(`User-provided package size must be between 1 B and ${MAX_USER_PACKAGE_FILE_BYTES} B`);
  }

  const realSource = fs.realpathSync(params.filePath);
  const baseName = path.basename(realSource);
  const ext = path.extname(baseName).toLowerCase();

  if (ext === ".js" || ext === ".mjs") {
    const data = fs.readFileSync(realSource);
    const headerStr = data.subarray(0, 1600).toString("utf8");
    const packageName = inferPackageNameFromFile(baseName, params.targetPackageName);
    const version = inferVersionFromBanner(headerStr);
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    return {
      packageName,
      version,
      license: "User-Provided Local Package",
      entrySubpath: baseName,
      files: [{ targetRelPath: baseName, data, expectedSha256: sha256 }],
    };
  }

  if (ext === ".zip") {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-user-pkg-"));
    try {
      const extracted = await extractZipSecurely(realSource, tempDir);
      const files: MaterializeInputFile[] = [];
      let entryCandidate: string | null = null;

      for (const rel of Object.keys(extracted.fileSha256ByRelPath).sort()) {
        const fileBaseUpper = path.basename(rel).toUpperCase();
        if (!ALLOWED_USER_FILE_EXT_RE.test(rel) && fileBaseUpper !== "LICENSE") {
          throw new Error(`Unsupported or dangerous file inside user package ZIP: "${rel}"`);
        }
        const abs = path.join(extracted.targetDir, ...rel.split("/"));
        const buf = fs.readFileSync(abs);
        files.push({
          targetRelPath: rel,
          data: buf,
          expectedSha256: extracted.fileSha256ByRelPath[rel],
        });
        if (!entryCandidate && /\.(?:min\.)?m?js$/i.test(rel)) {
          entryCandidate = rel;
        }
      }

      if (!entryCandidate || files.length === 0) {
        throw new Error("ZIP package contains no valid browser .js or .mjs entrypoint");
      }

      const packageName = inferPackageNameFromFile(baseName, params.targetPackageName);
      const entryBuf = files.find((f) => f.targetRelPath === entryCandidate)?.data;
      const version = entryBuf ? inferVersionFromBanner(entryBuf.toString("utf8")) : "local-user";

      return {
        packageName,
        version,
        license: "User-Provided Local ZIP Package",
        entrySubpath: entryCandidate,
        files,
      };
    } finally {
      purgeSessionDirectorySync(tempDir);
    }
  }

  throw new Error(`Unsupported user package format "${ext}". Only .js, .mjs, or .zip packages are allowed.`);
}
