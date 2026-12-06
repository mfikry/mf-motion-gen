import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { ProjectExternalAllowlistEntry } from "../../shared/egressContracts.js";
import { computeAllowlistDigestSha256 } from "./egressPolicyEngine.js";

const require = createRequire(import.meta.url);

export interface ConsentLedgerEntry {
  archiveKey: string;
  allowlistDigestSha256: string;
  allowlist: ProjectExternalAllowlistEntry[];
  grantedAtIso: string;
  macHex: string;
}

export interface ConsentLedgerFile {
  ledgerVersion: 1;
  entries: ConsentLedgerEntry[];
}

export interface ConsentKeyProvider {
  getOrCreateHmacKey(): Buffer | null;
}

export function resolveDefaultConsentLedgerDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir()
): string {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(homedir, "AppData", "Local");
    return path.join(localAppData, "MF Motion Gen");
  }
  if (platform === "darwin") {
    return path.join(homedir, "Library", "Application Support", "MF Motion Gen");
  }
  const xdgState = env.XDG_STATE_HOME?.trim() || path.join(homedir, ".local", "state");
  return path.join(xdgState, "mf-motion-gen");
}

/**
 * Default key provider backed by Electron `safeStorage` (Windows DPAPI) sealing
 * a random 32-byte per-machine HMAC key so edited consent JSON files fail HMAC
 * verification cleanly. Returns `null` when running outside Electron without DPAPI.
 */
export function createElectronDpapiKeyProvider(keyFilePath: string): ConsentKeyProvider {
  return {
    getOrCreateHmacKey(): Buffer | null {
      try {
        const electron = require("electron") as {
          safeStorage?: {
            isEncryptionAvailable(): boolean;
            encryptString(plainText: string): Buffer;
            decryptString(encrypted: Buffer): string;
          };
        };
        const ss = electron?.safeStorage;
        if (!ss || !ss.isEncryptionAvailable()) {
          return null;
        }
        if (fs.existsSync(keyFilePath)) {
          const enc = fs.readFileSync(keyFilePath);
          const hex = ss.decryptString(enc).trim();
          const buf = Buffer.from(hex, "hex");
          return buf.length === 32 ? buf : null;
        }
        fs.mkdirSync(path.dirname(keyFilePath), { recursive: true });
        const fresh = crypto.randomBytes(32);
        const enc = ss.encryptString(fresh.toString("hex"));
        const tmp = `${keyFilePath}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, enc);
        fs.renameSync(tmp, keyFilePath);
        return fresh;
      } catch {
        return null;
      }
    },
  };
}

function signConsentPayload(
  hmacKey: Buffer,
  archiveKey: string,
  allowlistDigestSha256: string,
  grantedAtIso: string
): string {
  return crypto
    .createHmac("sha256", hmacKey)
    .update(`mf-consent-v1|${archiveKey}|${allowlistDigestSha256}|${grantedAtIso}`)
    .digest("hex");
}

function timingSafeHexEquals(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

/**
 * Manages persisted DPAPI-HMAC host allowlist consents on the local machine plus
 * isolated in-memory fallback for non-Electron unit tests or environments without
 * OS credential encryption.
 */
export class ConsentLedgerService {
  readonly ledgerFilePath: string;
  private readonly keyProvider: ConsentKeyProvider;
  private readonly sessionMemoryConsents = new Set<string>();

  constructor(options?: { ledgerDir?: string; keyProvider?: ConsentKeyProvider }) {
    const dir = options?.ledgerDir ?? resolveDefaultConsentLedgerDir();
    this.ledgerFilePath = path.join(dir, "consent-ledger.json");
    this.keyProvider =
      options?.keyProvider ??
      createElectronDpapiKeyProvider(path.join(dir, "consent-hmac.key.bin"));
  }

  grantSessionOnlyConsent(archiveKey: string, allowlist: ReadonlyArray<ProjectExternalAllowlistEntry>): string {
    const digest = computeAllowlistDigestSha256(allowlist);
    this.sessionMemoryConsents.add(`${archiveKey}:${digest}`);
    return digest;
  }

  revokeInMemoryConsentsForKey(archiveKey: string): void {
    for (const k of [...this.sessionMemoryConsents]) {
      if (k.startsWith(`${archiveKey}:`)) {
        this.sessionMemoryConsents.delete(k);
      }
    }
  }

  recordPersistedConsent(params: {
    archiveKey: string;
    allowlist: ReadonlyArray<ProjectExternalAllowlistEntry>;
    grantedAtIso?: string;
  }): { allowlistDigestSha256: string; persistedToDisk: boolean } {
    const digest = computeAllowlistDigestSha256(params.allowlist);
    this.sessionMemoryConsents.add(`${params.archiveKey}:${digest}`);

    const hmacKey = this.keyProvider.getOrCreateHmacKey();
    if (!hmacKey) {
      return { allowlistDigestSha256: digest, persistedToDisk: false };
    }

    const grantedAtIso = params.grantedAtIso ?? new Date().toISOString();
    const macHex = signConsentPayload(hmacKey, params.archiveKey, digest, grantedAtIso);
    const current = this.readLedgerRaw();
    const filtered = current.entries.filter((e) => e.archiveKey !== params.archiveKey);
    filtered.push({
      archiveKey: params.archiveKey,
      allowlistDigestSha256: digest,
      allowlist: [...params.allowlist],
      grantedAtIso,
      macHex,
    });

    this.writeLedgerAtomic({ ledgerVersion: 1, entries: filtered });
    return { allowlistDigestSha256: digest, persistedToDisk: true };
  }

  hasValidConsent(
    archiveKey: string,
    allowlist: ReadonlyArray<ProjectExternalAllowlistEntry>
  ): boolean {
    if (allowlist.length === 0) return true;
    const digest = computeAllowlistDigestSha256(allowlist);
    if (this.sessionMemoryConsents.has(`${archiveKey}:${digest}`)) {
      return true;
    }

    const hmacKey = this.keyProvider.getOrCreateHmacKey();
    if (!hmacKey) {
      return false;
    }

    const current = this.readLedgerRaw();
    const entry = current.entries.find(
      (e) => e.archiveKey === archiveKey && e.allowlistDigestSha256 === digest
    );
    if (!entry) return false;

    const expectedMac = signConsentPayload(
      hmacKey,
      entry.archiveKey,
      entry.allowlistDigestSha256,
      entry.grantedAtIso
    );
    return timingSafeHexEquals(entry.macHex, expectedMac);
  }

  private readLedgerRaw(): ConsentLedgerFile {
    if (!fs.existsSync(this.ledgerFilePath)) {
      return { ledgerVersion: 1, entries: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.ledgerFilePath, "utf8")) as ConsentLedgerFile;
      if (!parsed || parsed.ledgerVersion !== 1 || !Array.isArray(parsed.entries)) {
        return { ledgerVersion: 1, entries: [] };
      }
      return parsed;
    } catch {
      return { ledgerVersion: 1, entries: [] };
    }
  }

  private writeLedgerAtomic(ledger: ConsentLedgerFile): void {
    fs.mkdirSync(path.dirname(this.ledgerFilePath), { recursive: true });
    const tmp = `${this.ledgerFilePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2), "utf8");
    fs.renameSync(tmp, this.ledgerFilePath);
  }
}
