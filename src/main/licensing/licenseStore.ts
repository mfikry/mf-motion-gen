import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ADMIN_WHATSAPP_DISPLAY,
  verifyLifetimeLicenseCode,
  type VerifyLicenseResult,
} from "../../shared/licenseCodec.js";
import { EMBEDDED_LICENSE_PUBLIC_KEY_PEM } from "./embeddedPublicKey.js";
import { resolveDeviceMachineCode } from "./machineFingerprint.js";

export const LICENSE_STORAGE_FILENAME = "studio-license-v2.dat" as const;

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
}

export interface LicenseStoreStatus {
  licensed: boolean;
  machineCode: string;
  activatedAtIso: string | null;
  adminWhatsapp: string;
}

export interface LicenseStoreOptions {
  baseDir: string;
  dpapi?: LicenseDpapiAdapter | null;
  publicKeyPem?: string;
  machineCodeOverride?: string;
  allowPlaintextForTest?: boolean;
}

export class OfflineLicenseStore {
  private readonly filePath: string;
  private readonly dpapi: LicenseDpapiAdapter | null;
  private readonly publicKeyPem: string;
  private readonly machineCode: string;
  private readonly allowPlaintextForTest: boolean;

  constructor(options: LicenseStoreOptions) {
    this.filePath = path.join(options.baseDir, LICENSE_STORAGE_FILENAME);
    this.dpapi = options.dpapi ?? null;
    this.publicKeyPem = options.publicKeyPem ?? EMBEDDED_LICENSE_PUBLIC_KEY_PEM;
    this.machineCode = options.machineCodeOverride ?? resolveDeviceMachineCode();
    this.allowPlaintextForTest = Boolean(options.allowPlaintextForTest);
  }

  getMachineCode(): string {
    return this.machineCode;
  }

  getStatus(): LicenseStoreStatus {
    const stored = this.readAndVerifyStoredRecord();
    if (!stored) {
      return {
        licensed: false,
        machineCode: this.machineCode,
        activatedAtIso: null,
        adminWhatsapp: ADMIN_WHATSAPP_DISPLAY,
      };
    }
    return {
      licensed: true,
      machineCode: this.machineCode,
      activatedAtIso: stored.activatedAtIso,
      adminWhatsapp: ADMIN_WHATSAPP_DISPLAY,
    };
  }

  activateLicense(rawLicenseCode: string): VerifyLicenseResult & { status: LicenseStoreStatus } {
    const verification = verifyLifetimeLicenseCode({
      licenseCode: rawLicenseCode,
      expectedMachineCode: this.machineCode,
      publicKeyPem: this.publicKeyPem,
    });
    if (!verification.valid || !verification.normalizedLicenseCode) {
      return {
        ...verification,
        status: this.getStatus(),
      };
    }

    const payload: StoredLicensePayload = {
      licenseCode: verification.normalizedLicenseCode,
      machineCode: this.machineCode,
      activatedAtIso: new Date().toISOString(),
    };
    this.writeStoredRecord(payload);

    return {
      ...verification,
      status: {
        licensed: true,
        machineCode: this.machineCode,
        activatedAtIso: payload.activatedAtIso,
        adminWhatsapp: ADMIN_WHATSAPP_DISPLAY,
      },
    };
  }

  private readAndVerifyStoredRecord(): StoredLicensePayload | null {
    if (!fs.existsSync(this.filePath)) {
      return null;
    }
    try {
      const env = JSON.parse(
        fs.readFileSync(this.filePath, "utf8")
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

      const parsed = JSON.parse(jsonStr) as Partial<StoredLicensePayload> | null;
      if (
        !parsed ||
        typeof parsed.licenseCode !== "string" ||
        typeof parsed.activatedAtIso !== "string"
      ) {
        return null;
      }

      const check = verifyLifetimeLicenseCode({
        licenseCode: parsed.licenseCode,
        expectedMachineCode: this.machineCode,
        publicKeyPem: this.publicKeyPem,
      });
      if (!check.valid) {
        return null;
      }
      return {
        licenseCode: check.normalizedLicenseCode!,
        machineCode: this.machineCode,
        activatedAtIso: parsed.activatedAtIso,
      };
    } catch {
      return null;
    }
  }

  private writeStoredRecord(payload: StoredLicensePayload): void {
    const jsonStr = JSON.stringify(payload);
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

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(envelope, null, 2), "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }
}
