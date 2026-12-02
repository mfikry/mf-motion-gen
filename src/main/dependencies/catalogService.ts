import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CatalogArtifactFileSpec,
  CatalogManifest,
  CatalogPackageEntry,
} from "../../shared/dependencyContracts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ALLOWLISTED_ON_DEMAND_CDN_HOSTS = new Set<string>([
  "cdn.jsdelivr.net",
  "unpkg.com",
  "registry.npmjs.org",
]);

export interface CuratedAllowlistedArtifact {
  id: string;
  packageName: string;
  version: string;
  displayName: string;
  license: string;
  parityStatus: "verified" | "requires_parity_gate";
  entryRelPath: string;
  files: Array<{
    subpath: string;
    expectedSha256: string;
    expectedSizeBytes: number;
    candidateUrls: string[];
  }>;
}

export function resolveDefaultCatalogDir(): string {
  const candidates = [
    path.resolve(process.cwd(), "resources", "deps-catalog"),
    path.resolve(__dirname, "..", "..", "..", "resources", "deps-catalog"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "catalog-manifest.json"))) {
      return dir;
    }
  }
  return candidates[0];
}

export class CatalogService {
  readonly catalogDir: string;

  constructor(catalogDir?: string) {
    this.catalogDir = catalogDir ?? resolveDefaultCatalogDir();
  }

  loadManifest(): CatalogManifest {
    const manifestPath = path.join(this.catalogDir, "catalog-manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Bundled dependency catalog manifest missing at "${manifestPath}"`);
    }
    const raw = fs.readFileSync(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as CatalogManifest;
    if (!parsed || parsed.manifestVersion !== 1 || !Array.isArray(parsed.packages)) {
      throw new Error("Invalid bundled dependency catalog manifest format");
    }
    return parsed;
  }

  readThirdPartyNotices(): string {
    const noticesPath = path.join(this.catalogDir, "THIRD_PARTY_NOTICES.txt");
    if (!fs.existsSync(noticesPath)) return "";
    return fs.readFileSync(noticesPath, "utf8");
  }

  findBundledPackage(packageName: string, exactVersion: string): CatalogPackageEntry | null {
    const manifest = this.loadManifest();
    return (
      manifest.packages.find(
        (p) =>
          p.distributionMode === "bundled" &&
          p.packageName === packageName &&
          p.version === exactVersion
      ) ?? null
    );
  }

  findCuratedOnDemandPolicy(
    packageName: string,
    exactVersion: string,
    requestedSubpath?: string | null
  ): CuratedAllowlistedArtifact | null {
    // Explicit Sprint 9 deferral guard
    if (packageName === "gsap") return null;
    if (requestedSubpath && /OrbitControls/i.test(requestedSubpath)) return null;
    if (!/^\d+\.\d+\.\d+$/.test(exactVersion)) return null;

    const normalizedRequestedSubpath = requestedSubpath
      ? requestedSubpath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase()
      : null;

    const manifest = this.loadManifest();
    const matched = manifest.packages.find(
      (p) =>
        p.distributionMode === "curated_on_demand" &&
        p.packageName === packageName &&
        p.version === exactVersion &&
        (!normalizedRequestedSubpath || p.defaultEntrySubpath.toLowerCase() === normalizedRequestedSubpath)
    );
    if (!matched) return null;

    return {
      id: matched.id,
      packageName: matched.packageName,
      version: matched.version,
      displayName: matched.displayName,
      license: matched.license,
      parityStatus: matched.parityStatus,
      entryRelPath: matched.defaultEntrySubpath,
      files: matched.files.map((f) => ({
        subpath: f.targetRelPath,
        expectedSha256: f.sha256,
        expectedSizeBytes: f.sizeBytes,
        candidateUrls: [
          `https://cdn.jsdelivr.net/npm/${matched.packageName}@${matched.version}/${f.targetRelPath}`,
          `https://unpkg.com/${matched.packageName}@${matched.version}/${f.targetRelPath}`,
        ],
      })),
    };
  }

  /**
   * Selects ONLY the minimal runtime artifact subset needed by the composition
   * (avoiding dumping unused bundles or full multi-thousand file package trees).
   */
  selectRuntimeSubset(
    entry: CatalogPackageEntry,
    mode: "esm" | "umd" | "auto" = "auto"
  ): { entryFile: CatalogArtifactFileSpec; files: CatalogArtifactFileSpec[] } {
    const hasEsm = Boolean(entry.esmEntrySubpath);
    const hasUmd = Boolean(entry.umdEntrySubpath);
    const chosenFormat: "esm" | "umd" =
      mode === "esm" && hasEsm
        ? "esm"
        : mode === "umd" && hasUmd
          ? "umd"
          : entry.defaultEntrySubpath === entry.esmEntrySubpath && hasEsm
            ? "esm"
            : "umd";

    const chosenSubpath =
      chosenFormat === "esm" && entry.esmEntrySubpath
        ? entry.esmEntrySubpath
        : entry.umdEntrySubpath ?? entry.defaultEntrySubpath;

    const entryFile = entry.files.find((f) => f.targetRelPath === chosenSubpath) ?? entry.files[0];
    const selected = entry.files.filter((f) => {
      if (f.targetRelPath === entryFile.targetRelPath) return true;
      if (f.role === "core" || f.role === "license" || f.role === "notice" || f.role === "addon") {
        return true;
      }
      return false;
    });

    return { entryFile, files: selected };
  }

  /**
   * Reads and verifies SHA-256 hashes of catalog files on disk before materialization.
   */
  readVerifiedCatalogFiles(
    specs: CatalogArtifactFileSpec[]
  ): Array<{ spec: CatalogArtifactFileSpec; data: Buffer }> {
    const out: Array<{ spec: CatalogArtifactFileSpec; data: Buffer }> = [];
    for (const spec of specs) {
      const safeRelParts = spec.sourceRelPath.split("/").filter(Boolean);
      const absPath = path.resolve(this.catalogDir, ...safeRelParts);
      const realCatalogDir = fs.realpathSync(this.catalogDir);
      const realFile = fs.realpathSync(absPath);
      const rel = path.relative(realCatalogDir, realFile);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`Catalog file escapes catalog root: "${spec.sourceRelPath}"`);
      }
      const data = fs.readFileSync(realFile);
      const actualSha = crypto.createHash("sha256").update(data).digest("hex");
      if (actualSha !== spec.sha256) {
        throw new Error(
          `Bundled catalog integrity mismatch on "${spec.sourceRelPath}" (expected ${spec.sha256}, got ${actualSha})`
        );
      }
      out.push({ spec, data });
    }
    return out;
  }
}
