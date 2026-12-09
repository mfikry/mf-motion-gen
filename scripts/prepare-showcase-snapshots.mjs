import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractHtmlShowcaseMeta } from "../dist/main/showcase/showcaseService.js";
import {
  discoverExternalPassiveRefs,
  materializeExternalSnapshots,
} from "../dist/main/snapshots/snapshotMaterializer.js";
import { validateCompositionPreflight } from "../dist/main/validation/hostPreflightValidator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const rawDir = path.join(repoRoot, "contoh-hasil");
const outDir = path.join(repoRoot, "build-resources", "showcase");
const manifestPath = path.join(outDir, "showcase-manifest.json");

function sha256File(filePath) {
  const h = crypto.createHash("sha256");
  h.update(fs.readFileSync(filePath));
  return h.digest("hex");
}

function readExistingManifest() {
  if (!fs.existsSync(manifestPath)) return new Map();
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const map = new Map();
    if (Array.isArray(parsed?.items)) {
      for (const item of parsed.items) {
        if (item?.fileName) map.set(item.fileName.toLowerCase(), item);
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

async function main() {
  if (!fs.existsSync(rawDir)) {
    console.log("[prepare-showcase] No contoh-hasil folder found; skipping.");
    return;
  }
  fs.mkdirSync(outDir, { recursive: true });
  const prevMap = readExistingManifest();

  const htmlFiles = fs
    .readdirSync(rawDir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && /\.(html|htm)$/i.test(ent.name))
    .map((ent) => ent.name)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));

  const manifestItems = [];

  for (const fileName of htmlFiles) {
    const srcPath = path.join(rawDir, fileName);
    const html = fs.readFileSync(srcPath, "utf8");
    const meta = extractHtmlShowcaseMeta(html, fileName);
    const sourceSha256 = sha256File(srcPath);
    const itemDir = path.join(outDir, meta.stem);
    const entryPath = path.join(itemDir, "index.html");

    const prev = prevMap.get(fileName.toLowerCase());
    if (
      prev &&
      prev.sourceSha256 === sourceSha256 &&
      prev.preMaterialized &&
      fs.existsSync(entryPath) &&
      validateCompositionPreflight(itemDir, { entryFile: "index.html" }).ok
    ) {
      manifestItems.push({ ...meta, sourceSha256, preMaterialized: true });
      continue;
    }

    fs.rmSync(itemDir, { recursive: true, force: true });
    fs.mkdirSync(itemDir, { recursive: true });
    fs.copyFileSync(srcPath, entryPath);

    const extDiscovery = discoverExternalPassiveRefs(itemDir, "index.html");
    if (extDiscovery.candidates.length > 0) {
      const allowlist = extDiscovery.candidates.map((c) => ({
        hostname: c.hostname,
        scheme: "https:",
        port: 443,
        allowedResourceTypes: c.resourceTypes,
        userApprovedAtIso: new Date().toISOString(),
      }));
      try {
        await materializeExternalSnapshots({
          stageDir: itemDir,
          entryFile: "index.html",
          allowlist,
        });
        console.log(
          `[prepare-showcase] Pre-materialized offline snapshots for ${fileName} (${extDiscovery.candidates.map((c) => c.hostname).join(", ")})`
        );
      } catch (err) {
        console.warn(
          `[prepare-showcase] Could not pre-materialize ${fileName} at build time (${err instanceof Error ? err.message : String(err)}); runtime auto-snapshot will handle when online.`
        );
      }
    }

    const preflight = validateCompositionPreflight(itemDir, { entryFile: "index.html" });
    if (!preflight.ok) {
      fs.rmSync(itemDir, { recursive: true, force: true });
      fs.copyFileSync(srcPath, path.join(outDir, fileName));
      manifestItems.push({ ...meta, sourceSha256, preMaterialized: false });
    } else {
      manifestItems.push({ ...meta, sourceSha256, preMaterialized: true });
    }
  }

  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        manifestVersion: 1,
        generatedAtIso: new Date().toISOString(),
        items: manifestItems,
      },
      null,
      2
    ),
    "utf8"
  );
  console.log(`[prepare-showcase] Staged ${manifestItems.length} showcase item(s) cleanly.`);
}

await main();
