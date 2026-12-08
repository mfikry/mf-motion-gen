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
export const ADMIN_WHATSAPP_DISPLAY = "085157522768" as const;
export const ADMIN_WHATSAPP_WA_URL = "https://wa.me/6285157522768" as const;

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
      // Allow trailing 0-padding byte only if expectedByteLength exact bits fit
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
  const payload = Buffer.alloc(13);
  payload[0] = LICENSE_PAYLOAD_MAGIC;
  payload[1] = LICENSE_KIND_LIFETIME;
  machineDigest10.copy(payload, 2);
  payload[12] = 0x00;
  return payload;
}

export function formatLicenseTokenString(rawTokenBytes: Buffer): string {
  const b32 = encodeCrockfordBase32(rawTokenBytes);
  const groups = b32.match(/.{1,5}/g) ?? [];
  return `${LICENSE_CODE_PREFIX}-${groups.join("-")}`;
}

export function issueLifetimeLicenseCode(params: {
  machineCode: string;
  privateKeyPem: string;
}): string {
  const digest10 = parseMachineCodeToDigest(params.machineCode);
  const payload = buildLicensePayload(digest10);
  const signature = crypto.sign(null, payload, params.privateKeyPem);
  if (signature.length !== 64) {
    throw new Error(`Unexpected Ed25519 signature size: ${signature.length}`);
  }
  const tokenBytes = Buffer.concat([payload, signature]); // 13 + 64 = 77 bytes -> 124 Base32 chars
  return formatLicenseTokenString(tokenBytes);
}

export interface VerifyLicenseResult {
  valid: boolean;
  reasonCode?:
    | "EMPTY"
    | "MALFORMED"
    | "UNSUPPORTED_VERSION"
    | "INVALID_SIGNATURE"
    | "MACHINE_MISMATCH";
  reasonMessage?: string;
  normalizedLicenseCode?: string;
  machineCode?: string;
}

export function verifyLifetimeLicenseCode(params: {
  licenseCode: string;
  expectedMachineCode: string;
  publicKeyPem: string;
}): VerifyLicenseResult {
  const clean = params.licenseCode.trim().toUpperCase().replace(/[\s\-_]/g, "");
  if (!clean) {
    return { valid: false, reasonCode: "EMPTY", reasonMessage: "Masukkan kode lisensi terlebih dahulu." };
  }
  const body = clean.startsWith(LICENSE_CODE_PREFIX)
    ? clean.slice(LICENSE_CODE_PREFIX.length)
    : clean;

  let tokenBytes: Buffer;
  try {
    // 77 bytes = 616 bits -> 124 Base32 chars (exact canonical encoding is 124 chars)
    if (body.length !== 124) {
      return {
        valid: false,
        reasonCode: "MALFORMED",
        reasonMessage: "Format atau panjang Kode Lisensi tidak lengkap. Pastikan seluruh kode MF2L-... tersalin utuh.",
      };
    }
    tokenBytes = decodeCrockfordBase32(body, 77);
  } catch (err: unknown) {
    return {
      valid: false,
      reasonCode: "MALFORMED",
      reasonMessage: err instanceof Error ? err.message : "Format Kode Lisensi tidak valid.",
    };
  }

  const payload = tokenBytes.subarray(0, 13);
  const signature = tokenBytes.subarray(13, 77);

  if (payload[0] !== LICENSE_PAYLOAD_MAGIC || payload[1] !== LICENSE_KIND_LIFETIME) {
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

  return {
    valid: true,
    normalizedLicenseCode: formatLicenseTokenString(tokenBytes),
    machineCode: formatMachineCodeFromDigest(expectedDigest),
  };
}
