import crypto from "node:crypto";

/**
 * Crockford Base32 alphabet (excludes ambiguous I, L, O, U) for offline manual typing + copy-paste.
 */
const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CROCKFORD_DECODE_MAP = (() => {
  const m = new Map<string, number>();
  for (let i = 0; i < CROCKFORD_ALPHABET.length; i++) {
    m.set(CROCKFORD_ALPHABET[i], i);
  }
  m.set("O", 0);
  m.set("I", 1);
  m.set("L", 1);
  return m;
})();

export const MACHINE_CODE_PREFIX = "MF2" as const;
export const LICENSE_CODE_PREFIX = "MF2L" as const;
export const MACHINE_DIGEST_BYTES = 10 as const; // 80 bits -> 16 Crockford Base32 chars
export const LICENSE_PAYLOAD_MAGIC = 0x02 as const;
export const LICENSE_KIND_LIFETIME = 0x01 as const;
export const LICENSE_KIND_TIMED_DAYS = 0x02 as const;
export const MAX_CUSTOM_LICENSE_DAYS = 65535 as const;
export const MS_PER_DAY = 86_400_000 as const;
export const ADMIN_WHATSAPP_DISPLAY = "085157522768" as const;
export const ADMIN_WHATSAPP_WA_URL = "https://wa.me/6285157522768" as const;

export type LicenseKind = "lifetime" | "timed_days";

const LIFETIME_PAYLOAD_BYTES = 13;
const TIMED_PAYLOAD_BYTES = 19;
const ED25519_SIG_BYTES = 64;
const LIFETIME_TOKEN_BYTES = LIFETIME_PAYLOAD_BYTES + ED25519_SIG_BYTES; // 77 B -> 124 Base32 chars
const TIMED_TOKEN_BYTES = TIMED_PAYLOAD_BYTES + ED25519_SIG_BYTES; // 83 B -> 133 Base32 chars
const LIFETIME_B32_CHARS = 124;
const TIMED_B32_CHARS = 133;

function writeUIntBE40(buf: Buffer, offset: number, val: number): void {
  const rounded = Math.max(0, Math.floor(val));
  const hi = Math.floor(rounded / 0x1_0000_0000);
  const lo = rounded >>> 0;
  buf[offset] = hi & 0xff;
  buf.writeUInt32BE(lo, offset + 1);
}

function readUIntBE40(buf: Buffer, offset: number): number {
  const hi = buf[offset];
  const lo = buf.readUInt32BE(offset + 1);
  return hi * 0x1_0000_0000 + lo;
}

export function encodeCrockfordBase32(bytes: Buffer | Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += CROCKFORD_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function decodeCrockfordBase32(input: string, expectedByteLength?: number): Buffer {
  const clean = input.toUpperCase().replace(/[\s\-_]/g, "");
  if (!clean) {
    throw new Error("Base32 input is empty");
  }
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const digit = CROCKFORD_DECODE_MAP.get(ch);
    if (digit === undefined) {
      throw new Error(`Karakter tidak valid dalam kode: "${ch}"`);
    }
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) {
    throw new Error("Format bit akhir kode tidak valid (kemungkinan salah ketik di karakter terakhir).");
  }
  const buf = Buffer.from(out);
  if (expectedByteLength !== undefined) {
    if (buf.length < expectedByteLength) {
      throw new Error("Panjang kode tidak mencukupi");
    }
    if (buf.length > expectedByteLength) {
      throw new Error("Panjang kode melebihi batas valid");
    }
  }
  return buf;
}

export function formatMachineCodeFromDigest(digest10: Buffer | Uint8Array): string {
  if (digest10.length !== MACHINE_DIGEST_BYTES) {
    throw new Error(`Expected ${MACHINE_DIGEST_BYTES}-byte machine digest`);
  }
  const b32 = encodeCrockfordBase32(digest10); // 16 chars
  const groups = b32.match(/.{1,4}/g) ?? [];
  return `${MACHINE_CODE_PREFIX}-${groups.join("-")}`;
}

export function parseMachineCodeToDigest(rawMachineCode: string): Buffer {
  const trimmed = rawMachineCode.trim().toUpperCase().replace(/[\s\-_]/g, "");
  const body = trimmed.startsWith(MACHINE_CODE_PREFIX)
    ? trimmed.slice(MACHINE_CODE_PREFIX.length)
    : trimmed;
  if (body.length !== 16) {
    throw new Error("Format Kode Mesin tidak valid (harus 16 karakter setelah MF2-, contoh: MF2-XXXX-XXXX-XXXX-XXXX).");
  }
  return decodeCrockfordBase32(body, MACHINE_DIGEST_BYTES);
}

export function normalizeMachineCodeDisplay(rawMachineCode: string): string {
  return formatMachineCodeFromDigest(parseMachineCodeToDigest(rawMachineCode));
}

export function buildLicensePayload(machineDigest10: Buffer): Buffer {
  if (machineDigest10.length !== MACHINE_DIGEST_BYTES) {
    throw new Error("Invalid machine digest byte length");
  }
  const payload = Buffer.alloc(LIFETIME_PAYLOAD_BYTES);
  payload[0] = LICENSE_PAYLOAD_MAGIC;
  payload[1] = LICENSE_KIND_LIFETIME;
  machineDigest10.copy(payload, 2);
  payload[12] = 0x00;
  return payload;
}

export function buildTimedLicensePayload(params: {
  machineDigest10: Buffer;
  validDays: number;
  expiresAtSec: number;
}): Buffer {
  if (params.machineDigest10.length !== MACHINE_DIGEST_BYTES) {
    throw new Error("Invalid machine digest byte length");
  }
  if (
    !Number.isInteger(params.validDays) ||
    params.validDays < 1 ||
    params.validDays > MAX_CUSTOM_LICENSE_DAYS
  ) {
    throw new Error(`Jumlah hari lisensi harus bilangan bulat antara 1 sampai ${MAX_CUSTOM_LICENSE_DAYS}.`);
  }
  if (!Number.isFinite(params.expiresAtSec) || params.expiresAtSec <= 0) {
    throw new Error("Timestamp kadaluwarsa lisensi tidak valid.");
  }
  const payload = Buffer.alloc(TIMED_PAYLOAD_BYTES);
  payload[0] = LICENSE_PAYLOAD_MAGIC;
  payload[1] = LICENSE_KIND_TIMED_DAYS;
  params.machineDigest10.copy(payload, 2);
  payload.writeUInt16BE(params.validDays, 12);
  writeUIntBE40(payload, 14, params.expiresAtSec);
  return payload;
}

export function formatLicenseTokenString(rawTokenBytes: Buffer): string {
  const b32 = encodeCrockfordBase32(rawTokenBytes);
  const groups = b32.match(/.{1,5}/g) ?? [];
  return `${LICENSE_CODE_PREFIX}-${groups.join("-")}`;
}

function signPayload(payload: Buffer, privateKeyPem: string): string {
  const signature = crypto.sign(null, payload, privateKeyPem);
  if (signature.length !== ED25519_SIG_BYTES) {
    throw new Error(`Unexpected Ed25519 signature size: ${signature.length}`);
  }
  return formatLicenseTokenString(Buffer.concat([payload, signature]));
}

export function issueLifetimeLicenseCode(params: {
  machineCode: string;
  privateKeyPem: string;
}): string {
  const digest10 = parseMachineCodeToDigest(params.machineCode);
  return signPayload(buildLicensePayload(digest10), params.privateKeyPem);
}

export function issueTimedLicenseCode(params: {
  machineCode: string;
  privateKeyPem: string;
  validDays: number;
  issuedAtMs?: number;
}): {
  licenseCode: string;
  validDays: number;
  expiresAtMs: number;
  expiresAtIso: string;
} {
  const digest10 = parseMachineCodeToDigest(params.machineCode);
  const issuedAtMs = params.issuedAtMs ?? Date.now();
  const validDays = Number(params.validDays);
  const expiresAtMs = issuedAtMs + validDays * MS_PER_DAY;
  const expiresAtSec = Math.floor(expiresAtMs / 1000);
  const payload = buildTimedLicensePayload({
    machineDigest10: digest10,
    validDays,
    expiresAtSec,
  });
  return {
    licenseCode: signPayload(payload, params.privateKeyPem),
    validDays,
    expiresAtMs: expiresAtSec * 1000,
    expiresAtIso: new Date(expiresAtSec * 1000).toISOString(),
  };
}

export function issueLicenseCode(params: {
  machineCode: string;
  privateKeyPem: string;
  mode: LicenseKind;
  validDays?: number;
  issuedAtMs?: number;
}): {
  licenseCode: string;
  kind: LicenseKind;
  validDays: number | null;
  expiresAtIso: string | null;
} {
  if (params.mode === "lifetime") {
    return {
      licenseCode: issueLifetimeLicenseCode({
        machineCode: params.machineCode,
        privateKeyPem: params.privateKeyPem,
      }),
      kind: "lifetime",
      validDays: null,
      expiresAtIso: null,
    };
  }
  const res = issueTimedLicenseCode({
    machineCode: params.machineCode,
    privateKeyPem: params.privateKeyPem,
    validDays: params.validDays ?? 1,
    issuedAtMs: params.issuedAtMs,
  });
  return {
    licenseCode: res.licenseCode,
    kind: "timed_days",
    validDays: res.validDays,
    expiresAtIso: res.expiresAtIso,
  };
}

export interface VerifyLicenseResult {
  valid: boolean;
  reasonCode?:
    | "EMPTY"
    | "MALFORMED"
    | "UNSUPPORTED_VERSION"
    | "INVALID_SIGNATURE"
    | "MACHINE_MISMATCH"
    | "EXPIRED";
  reasonMessage?: string;
  licenseKind?: LicenseKind;
  validDays?: number | null;
  expiresAtIso?: string | null;
  expiresAtMs?: number | null;
  remainingMs?: number | null;
  normalizedLicenseCode?: string;
  machineCode?: string;
}

export function verifyLicenseCode(params: {
  licenseCode: string;
  expectedMachineCode: string;
  publicKeyPem: string;
  nowMs?: number;
}): VerifyLicenseResult {
  const clean = params.licenseCode.trim().toUpperCase().replace(/[\s\-_]/g, "");
  if (!clean) {
    return { valid: false, reasonCode: "EMPTY", reasonMessage: "Masukkan kode lisensi terlebih dahulu." };
  }
  const body = clean.startsWith(LICENSE_CODE_PREFIX)
    ? clean.slice(LICENSE_CODE_PREFIX.length)
    : clean;

  let tokenBytes: Buffer;
  let expectedTokenBytes: number;
  let payloadLen: number;
  if (body.length === LIFETIME_B32_CHARS) {
    expectedTokenBytes = LIFETIME_TOKEN_BYTES;
    payloadLen = LIFETIME_PAYLOAD_BYTES;
  } else if (body.length === TIMED_B32_CHARS) {
    expectedTokenBytes = TIMED_TOKEN_BYTES;
    payloadLen = TIMED_PAYLOAD_BYTES;
  } else {
    return {
      valid: false,
      reasonCode: "MALFORMED",
      reasonMessage: "Format atau panjang Kode Lisensi tidak lengkap. Pastikan seluruh kode MF2L-... tersalin utuh.",
    };
  }

  try {
    tokenBytes = decodeCrockfordBase32(body, expectedTokenBytes);
  } catch (err: unknown) {
    return {
      valid: false,
      reasonCode: "MALFORMED",
      reasonMessage: err instanceof Error ? err.message : "Format Kode Lisensi tidak valid.",
    };
  }

  const payload = tokenBytes.subarray(0, payloadLen);
  const signature = tokenBytes.subarray(payloadLen, expectedTokenBytes);

  if (payload[0] !== LICENSE_PAYLOAD_MAGIC) {
    return {
      valid: false,
      reasonCode: "UNSUPPORTED_VERSION",
      reasonMessage: "Versi atau tipe lisensi tidak didukung aplikasi ini.",
    };
  }

  const kindByte = payload[1];
  const expectedKindByte = payloadLen === LIFETIME_PAYLOAD_BYTES ? LICENSE_KIND_LIFETIME : LICENSE_KIND_TIMED_DAYS;
  if (kindByte !== expectedKindByte) {
    return {
      valid: false,
      reasonCode: "UNSUPPORTED_VERSION",
      reasonMessage: "Versi atau tipe lisensi tidak didukung aplikasi ini.",
    };
  }

  let sigOk = false;
  try {
    sigOk = crypto.verify(null, payload, params.publicKeyPem, signature);
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return {
      valid: false,
      reasonCode: "INVALID_SIGNATURE",
      reasonMessage: "Kode Lisensi tidak valid atau ada huruf/angka yang keliru.",
    };
  }

  const tokenMachineDigest = payload.subarray(2, 12);
  const expectedDigest = parseMachineCodeToDigest(params.expectedMachineCode);
  if (!crypto.timingSafeEqual(tokenMachineDigest, expectedDigest)) {
    return {
      valid: false,
      reasonCode: "MACHINE_MISMATCH",
      reasonMessage: "Kode Lisensi ini terdaftar untuk perangkat lain, tidak cocok dengan Kode Mesin perangkat ini.",
    };
  }

  const normalizedLicenseCode = formatLicenseTokenString(tokenBytes);
  const machineCode = formatMachineCodeFromDigest(expectedDigest);

  if (kindByte === LICENSE_KIND_LIFETIME) {
    return {
      valid: true,
      licenseKind: "lifetime",
      validDays: null,
      expiresAtIso: null,
      expiresAtMs: null,
      remainingMs: null,
      normalizedLicenseCode,
      machineCode,
    };
  }

  const validDays = payload.readUInt16BE(12);
  if (validDays < 1) {
    return {
      valid: false,
      reasonCode: "MALFORMED",
      reasonMessage: "Durasi lisensi pada token tidak valid.",
    };
  }
  const expiresAtMs = readUIntBE40(payload, 14) * 1000;
  const expiresAtIso = new Date(expiresAtMs).toISOString();
  const nowMs = params.nowMs ?? Date.now();
  const remainingMs = expiresAtMs - nowMs;

  if (remainingMs <= 0) {
    return {
      valid: false,
      reasonCode: "EXPIRED",
      reasonMessage: `Masa aktif lisensi (${validDays} hari) telah berakhir pada ${new Date(expiresAtMs).toLocaleString("id-ID")}. Hubungi Admin untuk perpanjangan.`,
      licenseKind: "timed_days",
      validDays,
      expiresAtIso,
      expiresAtMs,
      remainingMs: 0,
      normalizedLicenseCode,
      machineCode,
    };
  }

  return {
    valid: true,
    licenseKind: "timed_days",
    validDays,
    expiresAtIso,
    expiresAtMs,
    remainingMs,
    normalizedLicenseCode,
    machineCode,
  };
}

export function verifyLifetimeLicenseCode(params: {
  licenseCode: string;
  expectedMachineCode: string;
  publicKeyPem: string;
  nowMs?: number;
}): VerifyLicenseResult {
  return verifyLicenseCode(params);
}
