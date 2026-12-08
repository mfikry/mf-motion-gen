import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ADMIN_WHATSAPP_DISPLAY,
  issueLifetimeLicenseCode,
  normalizeMachineCodeDisplay,
  parseMachineCodeToDigest,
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
