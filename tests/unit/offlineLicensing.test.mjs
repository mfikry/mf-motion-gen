import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ADMIN_WHATSAPP_DISPLAY,
  issueLicenseCode,
  issueLifetimeLicenseCode,
  issueTimedLicenseCode,
  MS_PER_DAY,
  normalizeMachineCodeDisplay,
  parseMachineCodeToDigest,
  verifyLicenseCode,
  verifyLifetimeLicenseCode,
} from "../../dist/shared/licenseCodec.js";
import {
  EMBEDDED_LICENSE_PUBLIC_KEY_PEM,
  EMBEDDED_LICENSE_PUBLIC_KEY_SHA256,
} from "../../dist/main/licensing/embeddedPublicKey.js";
import {
  computeMachineCodeFromSeed,
  resolveDeviceMachineCode,
} from "../../dist/main/licensing/machineFingerprint.js";
import { OfflineLicenseStore } from "../../dist/main/licensing/licenseStore.js";

test("Offline licensing codec, machine code binding, and DPAPI store enforce Ed25519 security cleanly", () => {
  assert.equal(ADMIN_WHATSAPP_DISPLAY, "085157522768");
  assert.match(EMBEDDED_LICENSE_PUBLIC_KEY_PEM, /BEGIN PUBLIC KEY/);
  assert.equal(EMBEDDED_LICENSE_PUBLIC_KEY_PEM.includes("PRIVATE KEY"), false);
  const actualSha = crypto
    .createHash("sha256")
    .update(EMBEDDED_LICENSE_PUBLIC_KEY_PEM, "utf8")
    .digest("hex");
  assert.equal(EMBEDDED_LICENSE_PUBLIC_KEY_SHA256, actualSha);

  // Machine code stability & Crockford normalization
  const m1 = computeMachineCodeFromSeed("pc-alpha-guid-123");
  const m1Again = computeMachineCodeFromSeed("pc-alpha-guid-123");
  const m2 = computeMachineCodeFromSeed("pc-beta-guid-456");
  assert.equal(m1, m1Again);
  assert.notEqual(m1, m2);
  assert.match(m1, /^MF2-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(normalizeMachineCodeDisplay(m1.toLowerCase().replace(/-/g, " ")), m1);
  assert.equal(parseMachineCodeToDigest(m1).length, 10);
  assert.match(resolveDeviceMachineCode(), /^MF2-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);

  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const issuedForM1 = issueLifetimeLicenseCode({ machineCode: m1, privateKeyPem: privateKey });
  assert.ok(issuedForM1.startsWith("MF2L-"));

  // Valid exact + case/whitespace-insensitive offline verification
  const okM1 = verifyLifetimeLicenseCode({
    licenseCode: issuedForM1.toLowerCase().replace(/-/g, " "),
    expectedMachineCode: m1,
    publicKeyPem: publicKey,
  });
  assert.equal(okM1.valid, true);
  assert.equal(okM1.machineCode, m1);

  // Reject license issued for another machine
  const mismatch = verifyLifetimeLicenseCode({
    licenseCode: issuedForM1,
    expectedMachineCode: m2,
    publicKeyPem: publicKey,
  });
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.reasonCode, "MACHINE_MISMATCH");

  // Reject tampered character in middle AND trailing pad bits
  const charsMid = issuedForM1.split("");
  const midIdx = 25;
  charsMid[midIdx] = charsMid[midIdx] === "A" ? "B" : "A";
  const tampered = verifyLifetimeLicenseCode({
    licenseCode: charsMid.join(""),
    expectedMachineCode: m1,
    publicKeyPem: publicKey,
  });
  assert.equal(tampered.valid, false);
  assert.equal(tampered.reasonCode, "INVALID_SIGNATURE");

  const charsTail = issuedForM1.split("");
  const lastIdx = charsTail.length - 1;
  charsTail[lastIdx] = charsTail[lastIdx] === "0" ? "1" : "0";
  const tamperedTail = verifyLifetimeLicenseCode({
    licenseCode: charsTail.join(""),
    expectedMachineCode: m1,
    publicKeyPem: publicKey,
  });
  assert.equal(tamperedTail.valid, false);

  // Reject wrong public key (cannot forge with a different keypair)
  const roguePair = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const rogueToken = issueLifetimeLicenseCode({ machineCode: m1, privateKeyPem: roguePair.privateKey });
  assert.equal(
    verifyLifetimeLicenseCode({ licenseCode: rogueToken, expectedMachineCode: m1, publicKeyPem: publicKey }).valid,
    false
  );

  // OfflineLicenseStore persistence + encrypted DPAPI mock + cross-machine copy rejection
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-lic-store-"));
  const fakeDpapi = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(Buffer.from(s, "utf8").toString("base64"), "utf8"),
    decryptString: (b) => Buffer.from(b.toString("utf8"), "base64").toString("utf8"),
  };
  try {
    const store1 = new OfflineLicenseStore({
      baseDir: tmpDir,
      dpapi: fakeDpapi,
      publicKeyPem: publicKey,
      machineCodeOverride: m1,
    });
    assert.equal(store1.getStatus().licensed, false);
    assert.equal(store1.activateLicense(charsMid.join("")).valid, false);
    assert.equal(store1.getStatus().licensed, false);

    const activated = store1.activateLicense(issuedForM1);
    assert.equal(activated.valid, true);
    assert.equal(store1.getStatus().licensed, true);

    // Same machine re-open stays unlocked
    const store1Reopen = new OfflineLicenseStore({
      baseDir: tmpDir,
      dpapi: fakeDpapi,
      publicKeyPem: publicKey,
      machineCodeOverride: m1,
    });
    assert.equal(store1Reopen.getStatus().licensed, true);

    // Copying license.dat to machine m2 MUST stay locked!
    const storeOnM2 = new OfflineLicenseStore({
      baseDir: tmpDir,
      dpapi: fakeDpapi,
      publicKeyPem: publicKey,
      machineCodeOverride: m2,
    });
    assert.equal(storeOnM2.getStatus().licensed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Custom N-day timed licenses expire deterministically and dual-anchor DPAPI blocks clock rollback", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const m1 = computeMachineCodeFromSeed("pc-timed-guid-999");

  const t0 = Date.UTC(2026, 11, 8, 6, 0, 0); // 2026-12-08T06:00:00Z
  const issued1Day = issueTimedLicenseCode({
    machineCode: m1,
    privateKeyPem: privateKey,
    validDays: 1,
    issuedAtMs: t0,
  });
  assert.ok(issued1Day.licenseCode.startsWith("MF2L-"));
  assert.equal(issued1Day.validDays, 1);

  const validEarly = verifyLicenseCode({
    licenseCode: issued1Day.licenseCode,
    expectedMachineCode: m1,
    publicKeyPem: publicKey,
    nowMs: t0 + 12 * 3600 * 1000, // +12 hours
  });
  assert.equal(validEarly.valid, true);
  assert.equal(validEarly.licenseKind, "timed_days");
  assert.equal(validEarly.validDays, 1);

  const expiredLater = verifyLicenseCode({
    licenseCode: issued1Day.licenseCode,
    expectedMachineCode: m1,
    publicKeyPem: publicKey,
    nowMs: t0 + MS_PER_DAY + 60_000, // +24h 1m
  });
  assert.equal(expiredLater.valid, false);
  assert.equal(expiredLater.reasonCode, "EXPIRED");

  // Unified issuer helper supports custom multi-day (e.g. 30 days)
  const issued30 = issueLicenseCode({
    machineCode: m1,
    privateKeyPem: privateKey,
    mode: "timed_days",
    validDays: 30,
    issuedAtMs: t0,
  });
  assert.equal(issued30.kind, "timed_days");
  assert.equal(issued30.validDays, 30);
  const okAtDay29 = verifyLicenseCode({
    licenseCode: issued30.licenseCode,
    expectedMachineCode: m1,
    publicKeyPem: publicKey,
    nowMs: t0 + 29 * MS_PER_DAY,
  });
  assert.equal(okAtDay29.valid, true);

  // Tampering a timed token breaks Ed25519 signature cleanly
  const tamperedChars = issued1Day.licenseCode.split("");
  tamperedChars[25] = tamperedChars[25] === "A" ? "B" : "A";
  const badSig = verifyLicenseCode({
    licenseCode: tamperedChars.join(""),
    expectedMachineCode: m1,
    publicKeyPem: publicKey,
    nowMs: t0 + 1000,
  });
  assert.equal(badSig.valid, false);
  assert.equal(badSig.reasonCode, "INVALID_SIGNATURE");

  // Dual-Anchor DPAPI Store: expiry + rollback defense
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-timed-base-"));
  const anchorDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-timed-anchor-"));
  const fakeDpapi = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(Buffer.from(s, "utf8").toString("base64"), "utf8"),
    decryptString: (b) => Buffer.from(b.toString("utf8"), "base64").toString("utf8"),
  };
  let mockNowMs = t0;

  try {
    const store = new OfflineLicenseStore({
      baseDir,
      anchorDir,
      dpapi: fakeDpapi,
      publicKeyPem: publicKey,
      machineCodeOverride: m1,
      nowMsProvider: () => mockNowMs,
    });

    const act = store.activateLicense(issued1Day.licenseCode);
    assert.equal(act.valid, true);
    assert.equal(store.getStatus().licensed, true);
    assert.equal(store.getStatus().licenseKind, "timed_days");

    // Advance clock +25h -> automatically locks again!
    mockNowMs = t0 + 25 * 3600 * 1000;
    const stExpired = store.getStatus();
    assert.equal(stExpired.licensed, false);
    assert.equal(stExpired.expired, true);
    assert.equal(stExpired.expiredReason, "expired");

    // Attempt clock rollback back to t0 + 2h -> secondary & primary HWM block unlock!
    mockNowMs = t0 + 2 * 3600 * 1000;
    const stRollback = store.getStatus();
    assert.equal(stRollback.licensed, false);
    assert.equal(stRollback.expired, true);

    // Even if user deletes primary studio-license-v2.dat and tries to re-enter old token while clock rewound:
    // anchorDir HWM catches rollback and rejects activation!
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.mkdirSync(baseDir, { recursive: true });
    const reStore = new OfflineLicenseStore({
      baseDir,
      anchorDir,
      dpapi: fakeDpapi,
      publicKeyPem: publicKey,
      machineCodeOverride: m1,
      nowMsProvider: () => mockNowMs,
    });
    const replayAttempt = reStore.activateLicense(issued1Day.licenseCode);
    assert.equal(replayAttempt.valid, false);
    assert.equal(reStore.getStatus().licensed, false);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(anchorDir, { recursive: true, force: true });
  }
});

test("Standalone Admin Keygen JS sources pass Node syntax check cleanly", () => {
  const adminDir = path.join(process.cwd(), "tools", "license-admin");
  for (const rel of ["main.mjs", "preload.cjs", "renderer.js"]) {
    execFileSync(process.execPath, ["--check", path.join(adminDir, rel)], { stdio: "pipe" });
  }
});
