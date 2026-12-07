/**
 * Shared contracts for Phase 10D (Controlled Passive Online Preview &
 * Offline Snapshot Materialization for Deterministic Export).
 */

export type ExternalSnapshotResourceType = "stylesheet" | "font" | "image" | "media";

export type EgressSnapshotCorsStatus = "acao_allowed" | "missing_acao";

export const SNAPSHOT_DIR_NAME = ".mf-snapshots" as const;
export const SNAPSHOT_LOCK_FILENAME = "snapshots.lock.json" as const;

export const MAX_EGRESS_FILE_BYTES = 25 * 1024 * 1024; // 26,214,400 bytes
export const MAX_EGRESS_SESSION_BYTES = 150 * 1024 * 1024; // 157,286,400 bytes
export const DEFAULT_EGRESS_TIMEOUT_MS = 15_000;
export const MAX_EGRESS_REDIRECT_HOPS = 3;

export type EgressErrorCode =
  | "ERR_EGRESS_UNLISTED_HOST"
  | "ERR_EGRESS_RESOURCE_TYPE_DENIED"
  | "ERR_EGRESS_INVALID_URL"
  | "ERR_EGRESS_NON_HTTPS"
  | "ERR_EGRESS_PRIVATE_IP"
  | "ERR_EGRESS_DNS_PIN_MISMATCH"
  | "ERR_EGRESS_REDIRECT_BLOCKED"
  | "ERR_EGRESS_TIMEOUT"
  | "ERR_EGRESS_FILE_LIMIT_EXCEEDED"
  | "ERR_EGRESS_SESSION_QUOTA_EXCEEDED"
  | "ERR_EGRESS_EXTERNAL_SVG_BLOCKED"
  | "ERR_EGRESS_EXTERNAL_SCRIPT_BLOCKED"
  | "ERR_EGRESS_MIME_SNIFF_MISMATCH"
  | "ERR_EGRESS_CORS_REQUIRED"
  | "ERR_EGRESS_CONSENT_REQUIRED"
  | "ERR_EGRESS_FETCH_FAILED";

export interface ProjectExternalAllowlistEntry {
  hostname: string;
  scheme: "https:";
  port: 443;
  allowedResourceTypes: ExternalSnapshotResourceType[];
  pathPrefixes?: string[];
  userApprovedAtIso: string;
}

export interface ExternalSnapshotLockRecord {
  sourceUrl: string;
  finalUrl: string;
  resolvedRelPath: string;
  sha256: string;
  sizeBytes: number;
  decompressedBytes: number;
  mimeType: string;
  resourceType: ExternalSnapshotResourceType;
  corsStatus: EgressSnapshotCorsStatus;
  fetchedAtIso: string;
}

export interface CompositionSnapshotsLockFile {
  lockVersion: 1;
  updatedAtIso: string;
  allowlistDigestSha256: string;
  records: ExternalSnapshotLockRecord[];
}

export interface ExternalDomainCandidateSummary {
  hostname: string;
  resourceTypes: ExternalSnapshotResourceType[];
  urls: string[];
  sourceKinds: string[];
  alreadyAllowlisted: boolean;
}

export interface ExternalConsentState {
  hasExternalAllowlist: boolean;
  consentGranted: boolean;
  allowlistDigestSha256: string | null;
  allowlist: ProjectExternalAllowlistEntry[];
  pendingCandidates: ExternalDomainCandidateSummary[];
  hasSnapshotLock: boolean;
  snapshotCount: number;
  missingAcaoWithCanvasCount: number;
  projectPendingCompositionsCount?: number;
  projectPendingCandidates?: ExternalDomainCandidateSummary[];
}

export function normalizeAllowlistHostname(rawHostname: string): string {
  const clean = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!clean || clean.includes("*") || clean.includes("/") || clean.includes(":")) {
    throw new Error(`Invalid or wildcard hostname disallowed in allowlist: "${rawHostname}"`);
  }
  return new URL(`https://${clean}`).hostname.toLowerCase();
}

/**
 * Produces a canonical JSON-serializable normalization of allowlist entries for
 * stable SHA-256 digest computation across Main and Project Archive layers.
 */
export function canonicalizeExternalAllowlist(
  entries: ReadonlyArray<ProjectExternalAllowlistEntry>
): Array<{
  hostname: string;
  scheme: "https:";
  port: 443;
  allowedResourceTypes: ExternalSnapshotResourceType[];
  pathPrefixes: string[];
}> {
  const merged = new Map<
    string,
    {
      types: Set<ExternalSnapshotResourceType>;
      prefixes: Set<string>;
    }
  >();

  for (const entry of entries) {
    const hostname = normalizeAllowlistHostname(entry.hostname);
    let bucket = merged.get(hostname);
    if (!bucket) {
      bucket = { types: new Set(), prefixes: new Set() };
      merged.set(hostname, bucket);
    }
    for (const rt of entry.allowedResourceTypes) {
      bucket.types.add(rt);
    }
    for (const prefix of entry.pathPrefixes ?? []) {
      const cleanPrefix = prefix.trim();
      if (cleanPrefix) bucket.prefixes.add(cleanPrefix);
    }
  }

  return [...merged.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([hostname, bucket]) => ({
      hostname,
      scheme: "https:" as const,
      port: 443 as const,
      allowedResourceTypes: [...bucket.types].sort(),
      pathPrefixes: [...bucket.prefixes].sort(),
    }));
}
