import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveShowcasePaths, type RuntimePathOptions } from "../../shared/runtimePaths.js";

export const DEFAULT_SHOWCASE_FILENAME = "default_preview.html" as const;

export interface ShowcaseItemSummary {
  fileName: string;
  stem: string;
  title: string;
  isDefault: boolean;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fpsLabel: string | null;
  hasPreMaterialized: boolean;
}

export interface ShowcaseManifestEntry {
  fileName: string;
  stem: string;
  title: string;
  isDefault: boolean;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  fpsLabel: string | null;
  sourceSha256: string;
  preMaterialized: boolean;
}

interface ShowcaseManifestFile {
  manifestVersion: 1;
  generatedAtIso: string;
  items: ShowcaseManifestEntry[];
}

export function extractHtmlShowcaseMeta(
  html: string,
  fileName: string
): Omit<ShowcaseItemSummary, "hasPreMaterialized"> {
  const stem = path.basename(fileName, path.extname(fileName));
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawTitle = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : "";
  const title = rawTitle || stem;

  const parseNumAttr = (name: string): number | null => {
    const m = html.match(new RegExp(`data-${name}\\s*=\\s*["']([^"']+)["']`, "i"));
    if (!m) return null;
    const n = Number(m[1].trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const fpsMatch = html.match(/data-fps\s*=\s*["']([^"']+)["']/i);
  const fpsLabel = fpsMatch ? fpsMatch[1].trim() : null;

  return {
    fileName,
    stem,
    title,
    isDefault: fileName.toLowerCase() === DEFAULT_SHOWCASE_FILENAME,
    width: parseNumAttr("width"),
    height: parseNumAttr("height"),
    durationSec: parseNumAttr("duration"),
    fpsLabel,
  };
}

function readPreMaterializedManifest(preDir: string): Map<string, ShowcaseManifestEntry> {
  const out = new Map<string, ShowcaseManifestEntry>();
  const manifestPath = path.join(preDir, "showcase-manifest.json");
  if (!fs.existsSync(manifestPath)) return out;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<ShowcaseManifestFile>;
    if (Array.isArray(parsed?.items)) {
      for (const item of parsed.items) {
        if (item && typeof item.fileName === "string") {
          out.set(item.fileName.toLowerCase(), item);
        }
      }
    }
  } catch {
    // Ignore corrupt optional manifest and fall back to folder inspection
  }
  return out;
}

function sha256File(filePath: string): string {
  const h = crypto.createHash("sha256");
  h.update(fs.readFileSync(filePath));
  return h.digest("hex");
}

function isPreMaterializedReadyForFile(
  preDir: string,
  stem: string,
  rawFilePath: string | null,
  manifestEntry: ShowcaseManifestEntry | undefined
): boolean {
  const entryHtml = path.join(preDir, stem, "index.html");
  if (!fs.existsSync(entryHtml)) return false;
  if (!rawFilePath || rawFilePath.toLowerCase() === entryHtml.toLowerCase()) {
    return true;
  }
  if (!manifestEntry?.sourceSha256) {
    return false;
  }
  try {
    return sha256File(rawFilePath) === manifestEntry.sourceSha256;
  } catch {
    return false;
  }
}

export function listShowcaseItems(options: RuntimePathOptions = {}): {
  defaultItem: ShowcaseItemSummary | null;
  galleryItems: ShowcaseItemSummary[];
  rawDir: string;
  preMaterializedDir: string;
} {
  const { rawDir, preMaterializedDir } = resolveShowcasePaths(options);
  const manifestMap = readPreMaterializedManifest(preMaterializedDir);
  const byFile = new Map<string, ShowcaseItemSummary>();

  if (fs.existsSync(rawDir)) {
    for (const ent of fs.readdirSync(rawDir, { withFileTypes: true })) {
      if (ent.isFile() && /\.(html|htm)$/i.test(ent.name)) {
        const fullPath = path.join(rawDir, ent.name);
        try {
          const html = fs.readFileSync(fullPath, "utf8");
          const meta = extractHtmlShowcaseMeta(html, ent.name);
          const hasPre = isPreMaterializedReadyForFile(
            preMaterializedDir,
            meta.stem,
            fullPath,
            manifestMap.get(ent.name.toLowerCase())
          );
          byFile.set(ent.name.toLowerCase(), { ...meta, hasPreMaterialized: hasPre });
        } catch {
          // Ignore unreadable entry
        }
      } else if (ent.isDirectory() && !ent.name.startsWith(".")) {
        const idx = path.join(rawDir, ent.name, "index.html");
        if (fs.existsSync(idx)) {
          const manifestMatch = Array.from(manifestMap.values()).find(
            (m) => m.stem.toLowerCase() === ent.name.toLowerCase()
          );
          const fileName = manifestMatch?.fileName ?? `${ent.name}.html`;
          if (!byFile.has(fileName.toLowerCase())) {
            const html = fs.readFileSync(idx, "utf8");
            const meta = extractHtmlShowcaseMeta(html, fileName);
            byFile.set(fileName.toLowerCase(), {
              ...meta,
              stem: ent.name,
              title: manifestMatch?.title || meta.title,
              hasPreMaterialized: true,
            });
          }
        }
      }
    }
  }

  for (const [key, m] of manifestMap.entries()) {
    if (!byFile.has(key) && isPreMaterializedReadyForFile(preMaterializedDir, m.stem, null, m)) {
      byFile.set(key, {
        fileName: m.fileName,
        stem: m.stem,
        title: m.title,
        isDefault: m.isDefault,
        width: m.width,
        height: m.height,
        durationSec: m.durationSec,
        fpsLabel: m.fpsLabel,
        hasPreMaterialized: true,
      });
    }
  }

  const all = Array.from(byFile.values()).sort((a, b) =>
    a.fileName.localeCompare(b.fileName, "en", { numeric: true })
  );
  const defaultItem = all.find((x) => x.isDefault) ?? null;
  const galleryItems = all.filter((x) => !x.isDefault);

  return { defaultItem, galleryItems, rawDir, preMaterializedDir };
}

export type ResolvedShowcaseOpenTarget =
  | { kind: "dir"; item: ShowcaseItemSummary; dirPath: string }
  | { kind: "file"; item: ShowcaseItemSummary; filePath: string };

export function resolveShowcaseTargetForOpen(
  requestedFileName: string,
  options: RuntimePathOptions = {}
): ResolvedShowcaseOpenTarget | null {
  const cleanName = path.basename(requestedFileName.trim());
  if (!cleanName || cleanName !== requestedFileName.trim()) {
    return null;
  }
  const catalog = listShowcaseItems(options);
  const candidates = catalog.defaultItem
    ? [catalog.defaultItem, ...catalog.galleryItems]
    : catalog.galleryItems;
  const item = candidates.find((c) => c.fileName.toLowerCase() === cleanName.toLowerCase());
  if (!item) {
    return null;
  }

  const preDir = path.join(catalog.preMaterializedDir, item.stem);
  if (item.hasPreMaterialized && fs.existsSync(path.join(preDir, "index.html"))) {
    return { kind: "dir", item, dirPath: preDir };
  }

  const rawFile = path.join(catalog.rawDir, item.fileName);
  if (fs.existsSync(rawFile) && fs.statSync(rawFile).isFile()) {
    return { kind: "file", item, filePath: rawFile };
  }
  return null;
}
