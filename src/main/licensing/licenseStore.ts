import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ADMIN_WHATSAPP_DISPLAY,
  verifyLicenseCode,
  type LicenseKind,
  type VerifyLicenseResult,
} from "../../shared/licenseCodec.js";
import { EMBEDDED_LICENSE_PUBLIC_KEY_PEM } from "./embeddedPublicKey.js";
import { resolveDeviceMachineCode } from "./machineFingerprint.js";

export const LICENSE_STORAGE_FILENAME = "studio-license-v2.dat" as const;
export const CLOCK_ANCHOR_FILENAME = "studio-clock-anchor-v2.dat" as const;
const CLOCK_ROLLBACK_TOLERANCE_SEC = 60;
const CLOCK_HWM_PERSIST_INTERVAL_SEC = 30;

export interface LicenseDpapiAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(cipherText: Buffer): string;
}

export interface StoredLicenseFileEnvelope {
  schemaVersion: 1;
  encoding: "dpapi_b64" | "plain_test";
  payload: string;
  integritySha256: string;
}

export interface StoredLicensePayload {
  licenseCode: string;
  machineCode: string;
  activatedAtIso: string;
  lastSeenUnixSec?: number;
}

interface StoredClockAnchorPayload {
  machineCode: string;
  maxSeenUnixSec: number;
}

export interface LicenseStoreStatus {
  licensed: boolean;
  machineCode: string;
  activatedAtIso: string | null;
  adminWhatsapp: string;
  licenseKind?: LicenseKind | null;
  validDays?: number | null;
  expiresAtIso?: string | null;
  remainingMs?: number | null;
  expired?: boolean;
  expiredReason?: "expired" | "clock_rollback" | null;
}

export interface LicenseStoreOptions {
  baseDir: string;
  anchorDir?: string;
  dpapi?: LicenseDpapiAdapter | null;
  publicKeyPem?: string;
  machineCodeOverride?: string;
  allowPlaintextForTest?: boolean;
  nowMsProvider?: () => number;
}

export class OfflineLicenseStore {
  private readonly filePath: string;
  private readonly anchorPath: string | null;
  private readonly dpapi: LicenseDpapiAdapter | null;
  private readonly publicKeyPem: string;
  private readonly machineCode: string;
  private readonly allowPlaintextForTest: boolean;
  private readonly nowMsProvider: () => number;

  constructor(options: LicenseStoreOptions) {
    this.filePath = path.join(options.baseDir, LICENSE_STORAGE_FILENAME);
    this.anchorPath = options.anchorDir
      ? path.join(options.anchorDir, CLOCK_ANCHOR_FILENAME)
      : null;
    this.dpapi = options.dpapi ?? null;
    this.publicKeyPem = options.publicKeyPem ?? EMBEDDED_LICENSE_PUBLIC_KEY_PEM;
    this.machineCode = options.machineCodeOverride ?? resolveDeviceMachineCode();
    this.allowPlaintextForTest = Boolean(options.allowPlaintextForTest);
    this.nowMsProvider = options.nowMsProvider ?? (() => Date.now());
  }

  getMachineCode(): string {
    return this.machineCode;
  }

  getStatus(): LicenseStoreStatus {
    const nowMs = this.nowMsProvider();
    const nowSec = Math.floor(nowMs / 1000);
    const stored = this.readAndVerifyRawPayload();
    const anchor = this.readAnchorRecord();

    const storedHwm = typeof stored?.lastSeenUnixSec === "number" ? stored.lastSeenUnixSec : 0;
    const anchorHwm = anchor?.machineCode === this.machineCode ? anchor.maxSeenUnixSec : 0;
    const maxSeenSec = Math.max(storedHwm, anchorHwm);

    if (!stored) {
      if (nowSec > anchorHwm && anchorHwm > 0) {
        this.writeAnchorRecord({ machineCode: this.machineCode, maxSeenUnixSec: nowSec });
      }
      return {
        licensed: false,
        machineCode: this.machineCode,
        activatedAtIso: null,
        adminWhatsapp: ADMIN_WHATSAPP_DISPLAY,
        licenseKind: null,
        validDays: null,
        expiresAtIso: null,
        remainingMs: null,
        expired: false,
        expiredReason: null,
      };
    }

    const rollbackDetected = maxSeenSec > 0 && nowSec + CLOCK_ROLLBACK_TOLERANCE_SEC < maxSeenSec;
    const effectiveNowMs = rollbackDetected ? Math.max(nowMs, maxSeenSec * 1000) : nowMs;
    const check = verifyLicenseCode({
      licenseCode: stored.licenseCode,
      expectedMachineCode: this.machineCode,
      publicKeyPem: this.publicKeyPem,
      nowMs: effectiveNowMs,
    });

    if (!check.valid) {
      if (check.reasonCode === "EXPIRED") {
        if (nowSec > maxSeenSec) {
          this.persistHighWaterMark(stored, Math.max(maxSeenSec, nowSec));
        }
        return {
          licensed: false,
          machineCode: this.machineCode,
          activatedAtIso: stored.activatedAtIso,
          adminWhatsapp: ADMIN_WHATSAPP_DISPLAY,
          licenseKind: check.licenseKind ?? "timed_days",
          validDays: check.validDays ?? null,
          expiresAtIso: check.expiresAtIso ?? null,
          remainingMs: 0,
          expired: true,
          expiredReason: "expired",
        };
      }
      return {
        licensed: false,
        machineCode: this.machineCode,
        activatedAtIso: null,
        adminWhatsapp: ADMIN_WHATSAPP_DISPLAY,
        licenseKind: null,
        validDays: null,
        expiresAtIso: null,
        remainingMs: null,
        expired: false,
        expiredReason: null,
      };
    }

    // For timed licenses, rollback itself revokes trust immediately so user cannot rewind clock
    if (check.licenseKind === "timed_days" && rollbackDetected) {
      return {
        licensed: false,
        machineCode: this.machineCode,
        activatedAtIso: stored.activatedAtIso,
        adminWhatsapp: ADMIN_WHATSAPP_DISPLAY,
        licenseKind: "timed_days",
        validDays: check.validDays ?? null,
        expiresAtIso: check.expiresAtIso ?? null,
        remainingMs: 0,
        expired: true,
        expiredReason: "clock_rollback",
      };
    }

    const nextHwm = Math.max(maxSeenSec, nowSec);
    if (
      nextHwm - storedHwm >= CLOCK_HWM_PERSIST_INTERVAL_SEC ||
      nextHwm - anchorHwm >= CLOCK_HWM_PERSIST_INTERVAL_SEC
    ) {
      this.persistHighWaterMark(stored, nextHwm);
    }

    return {
      licensed: true,
      machineCode: this.machineCode,
      activatedAtIso: stored.activatedAtIso,
      adminWhatsapp: ADMIN_WHATSAPP_DISPLAY,
      licenseKind: check.licenseKind ?? "lifetime",
      validDays: check.validDays ?? null,
      expiresAtIso: check.expiresAtIso ?? null,
      remainingMs: check.remainingMs ?? null,
      expired: false,
      expiredReason: null,
    };
  }

  activateLicense(rawLicenseCode: string): VerifyLicenseResult & { status: LicenseStoreStatus } {
    const nowMs = this.nowMsProvider();
    const nowSec = Math.floor(nowMs / 1000);
    const stored = this.readAndVerifyRawPayload();
    const anchor = this.readAnchorRecord();
    const maxSeenSec = Math.max(
      typeof stored?.lastSeenUnixSec === "number" ? stored.lastSeenUnixSec : 0,
      anchor?.machineCode === this.machineCode ? anchor.maxSeenUnixSec : 0
    );

    const rollbackDetected = maxSeenSec > 0 && nowSec + CLOCK_ROLLBACK_TOLERANCE_SEC < maxSeenSec;
    const effectiveNowMs = rollbackDetected ? Math.max(nowMs, maxSeenSec * 1000) : nowMs;

    const verification = verifyLicenseCode({
      licenseCode: rawLicenseCode,
      expectedMachineCode: this.machineCode,
      publicKeyPem: this.publicKeyPem,
      nowMs: effectiveNowMs,
    });
    if (!verification.valid || !verification.normalizedLicenseCode) {
      return {
        ...verification,
        status: this.getStatus(),
      };
    }

    if (verification.licenseKind === "timed_days" && rollbackDetected) {
      return {
        valid: false,
        reasonCode: "EXPIRED",
        reasonMessage:
          "Perubahan mundur pada jam sistem terdeteksi. Kembalikan tanggal/jam Windows ke waktu sekarang atau hubungi Admin.",
        licenseKind: "timed_days",
        validDays: verification.validDays ?? null,
        expiresAtIso: verification.expiresAtIso ?? null,
        status: this.getStatus(),
      };
    }

    const nextHwm = Math.max(maxSeenSec, nowSec);
    const payload: StoredLicensePayload = {
      licenseCode: verification.normalizedLicenseCode,
      machineCode: this.machineCode,
      activatedAtIso: new Date(nowMs).toISOString(),
      lastSeenUnixSec: nextHwm,
    };
    this.writeEncryptedEnvelope(this.filePath, payload);
    this.writeAnchorRecord({ machineCode: this.machineCode, maxSeenUnixSec: nextHwm });

    return {
      ...verification,
      status: {
        licensed: true,
        machineCode: this.machineCode,
        activatedAtIso: payload.activatedAtIso,
        adminWhatsapp: ADMIN_WHATSAPP_DISPLAY,
        licenseKind: verification.licenseKind ?? "lifetime",
        validDays: verification.validDays ?? null,
        expiresAtIso: verification.expiresAtIso ?? null,
        remainingMs: verification.remainingMs ?? null,
        expired: false,
        expiredReason: null,
      },
    };
  }

  private persistHighWaterMark(stored: StoredLicensePayload, maxSeenUnixSec: number): void {
    try {
      this.writeEncryptedEnvelope(this.filePath, {
        ...stored,
        lastSeenUnixSec: Math.max(stored.lastSeenUnixSec ?? 0, maxSeenUnixSec),
      });
    } catch {
      // Best-effort clock HWM persistence
    }
    this.writeAnchorRecord({
      machineCode: this.machineCode,
      maxSeenUnixSec,
    });
  }

  private readAndVerifyRawPayload(): StoredLicensePayload | null {
    const parsed = this.readEncryptedEnvelope<Partial<StoredLicensePayload>>(this.filePath);
    if (
      !parsed ||
      typeof parsed.licenseCode !== "string" ||
      typeof parsed.activatedAtIso !== "string"
    ) {
      return null;
    }
    if (parsed.machineCode && parsed.machineCode !== this.machineCode) {
      return null;
    }
    return {
      licenseCode: parsed.licenseCode,
      machineCode: this.machineCode,
      activatedAtIso: parsed.activatedAtIso,
      lastSeenUnixSec: typeof parsed.lastSeenUnixSec === "number" ? parsed.lastSeenUnixSec : undefined,
    };
  }

  private readAnchorRecord(): StoredClockAnchorPayload | null {
    if (!this.anchorPath) return null;
    const parsed = this.readEncryptedEnvelope<Partial<StoredClockAnchorPayload>>(this.anchorPath);
    if (
      !parsed ||
      typeof parsed.machineCode !== "string" ||
      typeof parsed.maxSeenUnixSec !== "number" ||
      !Number.isFinite(parsed.maxSeenUnixSec)
    ) {
      return null;
    }
    return {
      machineCode: parsed.machineCode,
      maxSeenUnixSec: parsed.maxSeenUnixSec,
    };
  }

  private writeAnchorRecord(anchor: StoredClockAnchorPayload): void {
    if (!this.anchorPath) return;
    try {
      const existing = this.readAnchorRecord();
      const mergedMax =
        existing && existing.machineCode === anchor.machineCode
          ? Math.max(existing.maxSeenUnixSec, anchor.maxSeenUnixSec)
          : anchor.maxSeenUnixSec;
      this.writeEncryptedEnvelope(this.anchorPath, {
        machineCode: anchor.machineCode,
        maxSeenUnixSec: mergedMax,
      });
    } catch {
      // Best-effort secondary anchor persistence
    }
  }

  private readEncryptedEnvelope<T>(filePath: string): T | null {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    try {
      const env = JSON.parse(
        fs.readFileSync(filePath, "utf8")
      ) as Partial<StoredLicenseFileEnvelope> | null;
      if (!env || env.schemaVersion !== 1 || typeof env.payload !== "string") {
        return null;
      }
      let jsonStr: string;
      if (env.encoding === "dpapi_b64") {
        if (!this.dpapi || !this.dpapi.isEncryptionAvailable()) {
          return null;
        }
        jsonStr = this.dpapi.decryptString(Buffer.from(env.payload, "base64"));
      } else if (env.encoding === "plain_test" && this.allowPlaintextForTest) {
        jsonStr = env.payload;
      } else {
        return null;
      }

      const expectedHash = crypto.createHash("sha256").update(jsonStr, "utf8").digest("hex");
      if (env.integritySha256 !== expectedHash) {
        return null;
      }
      return JSON.parse(jsonStr) as T;
    } catch {
      return null;
    }
  }

  private writeEncryptedEnvelope(filePath: string, payloadObj: unknown): void {
    const jsonStr = JSON.stringify(payloadObj);
    const integritySha256 = crypto.createHash("sha256").update(jsonStr, "utf8").digest("hex");

    let envelope: StoredLicenseFileEnvelope;
    if (this.dpapi && this.dpapi.isEncryptionAvailable()) {
      const encrypted = this.dpapi.encryptString(jsonStr);
      envelope = {
        schemaVersion: 1,
        encoding: "dpapi_b64",
        payload: encrypted.toString("base64"),
        integritySha256,
      };
    } else if (this.allowPlaintextForTest) {
      envelope = {
        schemaVersion: 1,
        encoding: "plain_test",
        payload: jsonStr,
        integritySha256,
      };
    } else {
      throw new Error("Windows DPAPI (safeStorage) unavailable; cannot persist license securely.");
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    fs.writeFileSync(tmpPath, JSON.stringify(envelope, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  }
}
