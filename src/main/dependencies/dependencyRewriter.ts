import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DiagnosticCodeDiffPreview } from "../../shared/previewContracts.js";
import { buildUnifiedSnippetDiff } from "../analysis/codeDiffEngine.js";
import { computeBufferSha256 } from "../import/sessionFsUtils.js";

export interface DependencyHtmlRewritePlan {
  planId: string;
  entryFile: string;
  title: string;
  beforeContent: string;
  afterContent: string;
  expectedBeforeSha256: string;
  preview: DiagnosticCodeDiffPreview;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toLocalRelUrl(relPath: string): string {
  const clean = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return `./${clean}`;
}

/**
 * Generates a reviewable HTML/importmap rewrite replacing external CDN references
 * with localized `.mf-deps/...` paths without changing original files on disk.
 */
export function buildDependencyRewritePlan(params: {
  stageDir: string;
  entryFile: string;
  packageName: string;
  version: string;
  originalReferences: string[];
  localEntryRelPath: string;
  companionScriptRelPaths?: string[];
  importMapPrefixMapping?: { prefixKey: string; targetRelDir: string };
}): DependencyHtmlRewritePlan {
  const realRoot = fs.realpathSync(params.stageDir);
  const absEntry = path.resolve(realRoot, ...params.entryFile.split("/"));
  const beforeBuf = fs.readFileSync(absEntry);
  const beforeContent = beforeBuf.toString("utf8");
  const expectedBeforeSha256 = computeBufferSha256(beforeBuf);
  const localUrl = toLocalRelUrl(params.localEntryRelPath);

  let afterContent = beforeContent;

  // 1. Update <script type="importmap"> JSON cleanly via JSON.parse if present
  afterContent = afterContent.replace(
    /(<script\b[^>]*type\s*=\s*["']?importmap["']?[^>]*>)([\s\S]*?)(<\/script>)/gi,
    (full, openTag: string, body: string, closeTag: string) => {
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return full;
        let changed = false;

        const updateMapObj = (obj: Record<string, unknown>): void => {
          for (const [k, v] of Object.entries(obj)) {
            if (typeof v !== "string") continue;
            if (params.originalReferences.includes(v)) {
              obj[k] = k.endsWith("/") && params.importMapPrefixMapping
                ? toLocalRelUrl(params.importMapPrefixMapping.targetRelDir) + "/"
                : localUrl;
              changed = true;
            }
            if (
              params.importMapPrefixMapping &&
              k === params.importMapPrefixMapping.prefixKey &&
              typeof v === "string"
            ) {
              obj[k] = `${toLocalRelUrl(params.importMapPrefixMapping.targetRelDir)}/`;
              changed = true;
            }
          }
        };

        if (parsed.imports && typeof parsed.imports === "object" && !Array.isArray(parsed.imports)) {
          updateMapObj(parsed.imports as Record<string, unknown>);
        }
        if (parsed.scopes && typeof parsed.scopes === "object" && !Array.isArray(parsed.scopes)) {
          for (const scopeVal of Object.values(parsed.scopes)) {
            if (scopeVal && typeof scopeVal === "object" && !Array.isArray(scopeVal)) {
              updateMapObj(scopeVal as Record<string, unknown>);
            }
          }
        }

        if (!changed) return full;
        return `${openTag}\n${JSON.stringify(parsed, null, 2)}\n  ${closeTag}`;
      } catch {
        return full;
      }
    }
  );

  // 2. Replace exact CDN references inside <script src="..."> or ESM static import strings
  for (const rawRef of params.originalReferences) {
    if (!rawRef) continue;
    if (params.importMapPrefixMapping && rawRef.endsWith(".js") && params.packageName === "three") {
      // If inline ES module imported direct URL for GLTFLoader, replace exact URL cleanly
      const subRel = `${toLocalRelUrl(params.importMapPrefixMapping.targetRelDir)}/${rawRef.split("/examples/jsm/")[1] ?? ""}`;
      if (rawRef.includes("/examples/jsm/")) {
        afterContent = afterContent.replace(new RegExp(escapeRegExp(rawRef), "g"), subRel);
        continue;
      }
    }
    afterContent = afterContent.replace(new RegExp(escapeRegExp(rawRef), "g"), localUrl);
  }

  // Append companion CSP-safe polyfill scripts (e.g. PixiJS v8 unsafe-eval polyfill) right after the main local script tag
  if (params.companionScriptRelPaths && params.companionScriptRelPaths.length > 0) {
    const companionTags = params.companionScriptRelPaths
      .map((cp) => toLocalRelUrl(cp))
      .filter((cu) => !afterContent.includes(cu))
      .map((cu) => `<script src="${cu}"></script>`)
      .join("\n        ");
    if (companionTags) {
      const escapedLocalScriptRe = new RegExp(
        `(<script\\b[^>]*src\\s*=\\s*["']${escapeRegExp(localUrl)}["'][^>]*>\\s*</script>)`,
        "i"
      );
      if (escapedLocalScriptRe.test(afterContent)) {
        afterContent = afterContent.replace(escapedLocalScriptRe, `$1\n        ${companionTags}`);
      }
    }
  }

  // 3. If user attached a local script not yet referenced in HTML, inject `<script src="...">` cleanly before </head>
  if (afterContent === beforeContent && !beforeContent.includes(localUrl)) {
    const tag = `  <script src="${localUrl}"></script>\n`;
    if (/<\/head>/i.test(afterContent)) {
      afterContent = afterContent.replace(/<\/head>/i, `${tag}</head>`);
    } else if (/<body\b[^>]*>/i.test(afterContent)) {
      afterContent = afterContent.replace(/<body\b([^>]*)>/i, `<body$1>\n${tag}`);
    } else {
      afterContent = `${tag}${afterContent}`;
    }
  }

  const diff = buildUnifiedSnippetDiff(params.entryFile, beforeContent, afterContent);
  const title = `Resolve ${params.packageName}@${params.version} to offline ${localUrl}`;

  return {
    planId: crypto.randomUUID(),
    entryFile: params.entryFile,
    title,
    beforeContent,
    afterContent,
    expectedBeforeSha256,
    preview: {
      proposalId: crypto.randomUUID(),
      title,
      targetFile: params.entryFile,
      expectedBeforeSha256,
      beforeSnippet: diff.beforeSnippet,
      afterSnippet: diff.afterSnippet,
      diffText: diff.diffText,
    },
  };
}
