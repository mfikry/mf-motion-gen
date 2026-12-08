import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";
import {
  formatMachineCodeFromDigest,
  MACHINE_DIGEST_BYTES,
} from "../../shared/licenseCodec.js";

let cachedMachineCode: string | null = null;

function readWindowsMachineGuidSync(): string | null {
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync(
      "reg",
      ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 2500,
      }
    );
    const match = /MachineGuid\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    const guid = match?.[1]?.trim();
    return guid && guid.length >= 8 ? guid.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function computeMachineCodeFromSeed(seed: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(`MF2-HWID-V1:${seed}`, "utf8")
    .digest()
    .subarray(0, MACHINE_DIGEST_BYTES);
  return formatMachineCodeFromDigest(digest);
}

/**
 * Computes a deterministic, persistent node-locked Machine Code for this Windows device
 * (`MF2-XXXX-XXXX-XXXX-XXXX`). Cached in-process after first resolution.
 */
export function resolveDeviceMachineCode(overrideSeed?: string): string {
  if (overrideSeed) {
    return computeMachineCodeFromSeed(overrideSeed);
  }
  if (cachedMachineCode) {
    return cachedMachineCode;
  }
  const guid = readWindowsMachineGuidSync();
  const cpuModel = os.cpus()[0]?.model ?? "unknown-cpu";
  const signal = guid
    ? `win-guid:${guid}`
    : `fallback:${os.platform()}|${os.arch()}|${os.hostname()}|${cpuModel}`;
  cachedMachineCode = computeMachineCodeFromSeed(signal);
  return cachedMachineCode;
}
