import crypto from "node:crypto";
import {
  ALLOWLISTED_ON_DEMAND_CDN_HOSTS,
  CatalogService,
  type CuratedAllowlistedArtifact,
} from "./catalogService.js";
import type { MainDependencyCache, MaterializeInputFile } from "./mainDependencyCache.js";

export const DEFAULT_RESOLVER_TIMEOUT_MS = 15_000;
export const MAX_RESOLVER_ARTIFACT_BYTES = 10 * 1024 * 1024;

const ALLOWED_RESPONSE_MIME_RE =
  /^(?:application\/javascript|text\/javascript|application\/json|text\/plain|application\/x-javascript)/i;

export interface OnDemandDownloadRequest {
  packageName: string;
  exactVersion: string;
  subpath?: string | null;
  /** Optional explicit source URL requested/claimed by composition; validated simultaneously with package & version. */
  sourceUrl?: string | null;
  userApproved: boolean;
  fetchImpl?: typeof fetch;
  /** Test-only override for hermetic local mock HTTPS/HTTP server testing */
  overrideSourceUrlsForTest?: Record<string, string[]>;
  allowLocalHttpForTest?: boolean;
  timeoutMs?: number;
}

export interface OnDemandResolveOutcome {
  ok: true;
  packageName: string;
  version: string;
  license: string;
  entrySubpath: string;
  sourceOrigin: string;
  fromCache: boolean;
  files: MaterializeInputFile[];
}

function assertAllowedDownloadUrl(rawUrl: string, allowLocalHttpForTest: boolean): URL {
  const parsed = new URL(rawUrl);
  if (allowLocalHttpForTest && parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
    return parsed;
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`On-demand resolver refuses non-HTTPS URL: "${rawUrl}"`);
  }
  if (!ALLOWLISTED_ON_DEMAND_CDN_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Host "${parsed.hostname}" is not in curated allowlisted CDN hosts`);
  }
  return parsed;
}

async function fetchSingleVerifiedArtifact(params: {
  urls: string[];
  expectedSha256: string;
  expectedSizeBytes: number;
  fetchImpl: typeof fetch;
  allowLocalHttpForTest: boolean;
  timeoutMs: number;
}): Promise<{ data: Buffer; sourceUrl: string }> {
  let lastError: string = "No candidate URL succeeded";

  for (const rawUrl of params.urls) {
    let currentUrl = assertAllowedDownloadUrl(rawUrl, params.allowLocalHttpForTest).href;
    let redirects = 0;

    try {
      while (true) {
        const res = await params.fetchImpl(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(params.timeoutMs),
        });

        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get("location");
          if (!loc) {
            throw new Error(`Redirect (${res.status}) missing Location header`);
          }
          redirects += 1;
          if (redirects > 3) {
            throw new Error("Exceeded maximum redirect hops (3)");
          }
          const nextAbs = new URL(loc, currentUrl).href;
          currentUrl = assertAllowedDownloadUrl(nextAbs, params.allowLocalHttpForTest).href;
          continue;
        }

        if (!res.ok) {
          throw new Error(`HTTP ${res.status} downloading "${currentUrl}"`);
        }

        const ct = (res.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
        if (ct && !ALLOWED_RESPONSE_MIME_RE.test(ct)) {
          throw new Error(`Disallowed Content-Type "${ct}" from "${currentUrl}"`);
        }

        const contentLenHeader = res.headers.get("content-length");
        if (contentLenHeader) {
          const declaredLen = Number(contentLenHeader);
          if (Number.isFinite(declaredLen) && declaredLen > MAX_RESOLVER_ARTIFACT_BYTES) {
            throw new Error(`Declared Content-Length (${declaredLen} B) exceeds cap`);
          }
        }

        const ab = await res.arrayBuffer();
        const data = Buffer.from(ab);
        if (data.length === 0 || data.length > MAX_RESOLVER_ARTIFACT_BYTES) {
          throw new Error(`Downloaded payload size (${data.length} B) outside permitted bounds`);
        }

        const actualSha = crypto.createHash("sha256").update(data).digest("hex");
        if (actualSha !== params.expectedSha256) {
          throw new Error(
            `SHA-256 verification failed for "${currentUrl}" (expected ${params.expectedSha256}, got ${actualSha})`
          );
        }

        return { data, sourceUrl: currentUrl };
      }
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  throw new Error(lastError);
}

/**
 * Main-Process-only Allowlisted On-Demand Resolver.
 * Enforces explicit consent, allowlisted package + exact pinned version,
 * non-HTTPS / redirect host rejection, SHA-256 verification, and atomic cache insertion.
 * NEVER resolves arbitrary npm packages, NEVER uses `npm install`, NEVER executes code.
 */
export class OnDemandDependencyResolver {
  constructor(
    private readonly catalog: CatalogService,
    private readonly cache: MainDependencyCache
  ) {}

  describeAllowlistedCandidate(
    packageName: string,
    exactVersion: string,
    subpath?: string | null
  ): CuratedAllowlistedArtifact | null {
    return this.catalog.findCuratedOnDemandPolicy(packageName, exactVersion, subpath);
  }

  async resolveCuratedOnDemand(req: OnDemandDownloadRequest): Promise<OnDemandResolveOutcome> {
    if (req.packageName === "gsap") {
      throw new Error("GSAP is deferred by PO policy; on-demand download is disabled.");
    }
    if (req.subpath && /OrbitControls/i.test(req.subpath)) {
      throw new Error("OrbitControls is out of Sprint 9 catalog scope.");
    }
    if (!/^\d+\.\d+\.\d+$/.test(req.exactVersion)) {
      throw new Error(
        `Version "${req.exactVersion}" is not an exact pinned semver (wildcards, latest, and ranges are prohibited).`
      );
    }

    const allowLocalTest = Boolean(req.allowLocalHttpForTest);
    if (req.sourceUrl) {
      assertAllowedDownloadUrl(req.sourceUrl, allowLocalTest);
    }

    const policy = this.catalog.findCuratedOnDemandPolicy(req.packageName, req.exactVersion, req.subpath);
    if (!policy) {
      throw new Error(
        `Package "${req.packageName}@${req.exactVersion}" (${req.subpath ?? "default"}) is not in the curated Sprint 9 allowlist.`
      );
    }

    // Validate every candidate download URL against allowlisted HTTPS CDN hosts BEFORE cache/network
    for (const fileSpec of policy.files) {
      const urls = req.overrideSourceUrlsForTest?.[fileSpec.subpath] ?? fileSpec.candidateUrls;
      for (const u of urls) {
        assertAllowedDownloadUrl(u, allowLocalTest);
      }
    }

    // Step 1: Check verified Main Dependency Cache first (works completely offline without consent prompt)
    const requiredPaths = policy.files.map((f) => f.subpath);
    const cached = this.cache.verifyAndReadCachedFiles(policy.packageName, policy.version, requiredPaths);
    if (cached.ok) {
      return {
        ok: true,
        packageName: policy.packageName,
        version: policy.version,
        license: policy.license,
        entrySubpath: policy.entryRelPath,
        sourceOrigin: "main_cache",
        fromCache: true,
        files: cached.files,
      };
    }

    // Step 2: Refuse network request cleanly unless explicit user approval was given
    if (!req.userApproved) {
      throw new Error(
        `CONSENT_REQUIRED: Explicit user approval required before downloading curated "${policy.id}".`
      );
    }

    const fetchFn = req.fetchImpl ?? globalThis.fetch;
    const timeoutMs = req.timeoutMs ?? DEFAULT_RESOLVER_TIMEOUT_MS;

    const downloadedFiles: MaterializeInputFile[] = [];
    const originList: string[] = [];

    for (const fileSpec of policy.files) {
      const urls = req.overrideSourceUrlsForTest?.[fileSpec.subpath] ?? fileSpec.candidateUrls;
      const fetched = await fetchSingleVerifiedArtifact({
        urls,
        expectedSha256: fileSpec.expectedSha256,
        expectedSizeBytes: fileSpec.expectedSizeBytes,
        fetchImpl: fetchFn,
        allowLocalHttpForTest: allowLocalTest,
        timeoutMs,
      });
      originList.push(fetched.sourceUrl);
      downloadedFiles.push({
        targetRelPath: fileSpec.subpath,
        data: fetched.data,
        expectedSha256: fileSpec.expectedSha256,
      });
    }

    // Step 3: Commit atomically to Main Cache ONLY after every file in group passed SHA-256 verification
    this.cache.writePackageAtomically({
      packageName: policy.packageName,
      version: policy.version,
      sourceOrigin: originList[0] ?? "on_demand_resolver",
      license: policy.license,
      files: downloadedFiles,
    });

    return {
      ok: true,
      packageName: policy.packageName,
      version: policy.version,
      license: policy.license,
      entrySubpath: policy.entryRelPath,
      sourceOrigin: originList[0] ?? "on_demand_resolver",
      fromCache: false,
      files: downloadedFiles,
    };
  }
}
