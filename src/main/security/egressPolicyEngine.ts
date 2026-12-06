import crypto from "node:crypto";
import net from "node:net";
import {
  canonicalizeExternalAllowlist,
  MAX_EGRESS_SESSION_BYTES,
  normalizeAllowlistHostname,
  type EgressErrorCode,
  type ExternalSnapshotResourceType,
  type ProjectExternalAllowlistEntry,
} from "../../shared/egressContracts.js";

export interface EgressBlockedCandidateInfo {
  hostname: string;
  resourceType: ExternalSnapshotResourceType;
  url: string;
}

export class EgressPolicyError extends Error {
  readonly code: EgressErrorCode;
  readonly blockedCandidate?: EgressBlockedCandidateInfo;

  constructor(
    code: EgressErrorCode,
    message: string,
    blockedCandidate?: EgressBlockedCandidateInfo
  ) {
    super(message);
    this.name = "EgressPolicyError";
    this.code = code;
    this.blockedCandidate = blockedCandidate;
  }
}

const INTERNAL_HOST_SUFFIX_RE = /\.(?:local|localhost|internal|lan|home|arpa|corp)$/i;
const SVG_URL_EXT_RE = /\.svgz?(?:[?#].*)?$/i;
const SCRIPT_URL_EXT_RE = /\.(?:m?js|cjs)(?:[?#].*)?$/i;

export function computeAllowlistDigestSha256(
  entries: ReadonlyArray<ProjectExternalAllowlistEntry>
): string {
  const canonical = canonicalizeExternalAllowlist(entries);
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export interface EgressUrlEvaluationParams {
  rawUrl: string;
  resourceType: ExternalSnapshotResourceType;
  allowlist: ReadonlyArray<ProjectExternalAllowlistEntry>;
  allowLocalHttpForTest?: boolean;
}

export interface EgressUrlEvaluationResult {
  canonicalUrl: URL;
  hostname: string;
  matchedEntry: ProjectExternalAllowlistEntry;
}

/**
 * Validates scheme, port, host hygiene, path prefixes, and granular resourceType
 * before any DNS lookup or socket connection occurs.
 */
export function evaluateUrlAgainstAllowlist(
  params: EgressUrlEvaluationParams
): EgressUrlEvaluationResult {
  let parsed: URL;
  try {
    parsed = new URL(params.rawUrl.trim());
  } catch {
    throw new EgressPolicyError("ERR_EGRESS_INVALID_URL", `Malformed external URL: "${params.rawUrl}"`);
  }

  if (parsed.username || parsed.password) {
    throw new EgressPolicyError("ERR_EGRESS_INVALID_URL", `Userinfo credentials are forbidden in URL: "${params.rawUrl}"`);
  }

  // Strip fragment for network transport consistency
  parsed.hash = "";

  const host = parsed.hostname.trim().toLowerCase().replace(/\.+$/, "");
  const isLocalTestHost =
    Boolean(params.allowLocalHttpForTest) &&
    parsed.protocol === "http:" &&
    (host === "127.0.0.1" || host === "localhost");

  if (!isLocalTestHost) {
    if (parsed.protocol !== "https:") {
      throw new EgressPolicyError(
        "ERR_EGRESS_NON_HTTPS",
        `Only HTTPS URLs are permitted for external snapshot egress: "${params.rawUrl}"`
      );
    }
    if (parsed.port !== "" && parsed.port !== "443") {
      throw new EgressPolicyError(
        "ERR_EGRESS_INVALID_URL",
        `Non-443 ports are disallowed (${parsed.port}) for external URL: "${params.rawUrl}"`
      );
    }
    if (net.isIP(host) !== 0) {
      throw new EgressPolicyError(
        "ERR_EGRESS_PRIVATE_IP",
        `Raw IP literals are forbidden in external URLs: "${host}"`
      );
    }
    if (
      host === "localhost" ||
      !host.includes(".") ||
      INTERNAL_HOST_SUFFIX_RE.test(host)
    ) {
      throw new EgressPolicyError(
        "ERR_EGRESS_PRIVATE_IP",
        `Internal or single-label hostnames are disallowed: "${host}"`
      );
    }
  }

  if (SVG_URL_EXT_RE.test(parsed.pathname)) {
    throw new EgressPolicyError(
      "ERR_EGRESS_EXTERNAL_SVG_BLOCKED",
      `External SVG assets are blocked by Phase 10D security policy: "${params.rawUrl}"`
    );
  }

  if (SCRIPT_URL_EXT_RE.test(parsed.pathname)) {
    throw new EgressPolicyError(
      "ERR_EGRESS_EXTERNAL_SCRIPT_BLOCKED",
      `External JavaScript URLs must use offline Sprint 9 Catalog / On-Demand / User Attach: "${params.rawUrl}"`
    );
  }

  let matchedEntry: ProjectExternalAllowlistEntry | undefined;
  for (const entry of params.allowlist) {
    let entryHost: string;
    try {
      entryHost = normalizeAllowlistHostname(entry.hostname);
    } catch {
      continue;
    }
    if (entryHost === host) {
      matchedEntry = entry;
      break;
    }
  }

  if (!matchedEntry) {
    throw new EgressPolicyError(
      "ERR_EGRESS_UNLISTED_HOST",
      `Host "${host}" is not approved in project externalAllowlist.`,
      { hostname: host, resourceType: params.resourceType, url: parsed.href }
    );
  }

  if (!matchedEntry.allowedResourceTypes.includes(params.resourceType)) {
    throw new EgressPolicyError(
      "ERR_EGRESS_RESOURCE_TYPE_DENIED",
      `Host "${host}" is not approved for resource type "${params.resourceType}".`,
      { hostname: host, resourceType: params.resourceType, url: parsed.href }
    );
  }

  if (matchedEntry.pathPrefixes && matchedEntry.pathPrefixes.length > 0) {
    const pathMatches = matchedEntry.pathPrefixes.some((prefix) => parsed.pathname.startsWith(prefix));
    if (!pathMatches) {
      throw new EgressPolicyError(
        "ERR_EGRESS_UNLISTED_HOST",
        `Path "${parsed.pathname}" does not match approved pathPrefixes for "${host}".`
      );
    }
  }

  return {
    canonicalUrl: parsed,
    hostname: host,
    matchedEntry,
  };
}

/**
 * Atomic per-session download byte quota ledger preventing concurrent downloads
 * from exceeding the Phase 10D 150 MB session ceiling.
 */
export class SessionQuotaLedger {
  readonly maxTotalBytes: number;
  private reservedBytes = 0;

  constructor(maxTotalBytes: number = MAX_EGRESS_SESSION_BYTES) {
    this.maxTotalBytes = maxTotalBytes;
  }

  getConsumedBytes(): number {
    return this.reservedBytes;
  }

  getRemainingBytes(): number {
    return Math.max(0, this.maxTotalBytes - this.reservedBytes);
  }

  tryReserve(bytes: number): boolean {
    if (!Number.isFinite(bytes) || bytes < 0) return false;
    if (this.reservedBytes + bytes > this.maxTotalBytes) {
      return false;
    }
    this.reservedBytes += bytes;
    return true;
  }

  release(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.reservedBytes = Math.max(0, this.reservedBytes - bytes);
  }
}
