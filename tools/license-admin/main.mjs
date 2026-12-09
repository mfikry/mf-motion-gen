import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, clipboard, dialog, ipcMain } from "electron";
import {
  issueLicenseCode,
  MAX_CUSTOM_LICENSE_DAYS,
  normalizeMachineCodeDisplay,
  verifyLicenseCode,
} from "./vendor/licenseCodec.js";
import { EMBEDDED_LICENSE_PUBLIC_KEY_SHA256 } from "./vendor/embeddedPublicKey.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_KEY_PATH = path.join(
  os.homedir(),
  ".mf-motion-gen-admin",
  "admin-signing-key.json"
);

let activeKeyRecord = null;
let activeKeyPath = DEFAULT_KEY_PATH;

function loadKeyFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed.privateKeyPem !== "string" || typeof parsed.publicKeyPem !== "string") {
    throw new Error("Format file Private Key tidak valid (butuh privateKeyPem & publicKeyPem).");
  }
  const sha = crypto.createHash("sha256").update(parsed.publicKeyPem, "utf8").digest("hex");
  return {
    record: parsed,
    filePath,
    publicKeySha256: sha,
    matchesAppBuild: sha === EMBEDDED_LICENSE_PUBLIC_KEY_SHA256,
  };
}

function getKeyStatus() {
  if (!activeKeyRecord) {
    try {
      activeKeyRecord = loadKeyFile(activeKeyPath);
    } catch {
      activeKeyRecord = null;
    }
  }
  return {
    loaded: Boolean(activeKeyRecord),
    keyPath: activeKeyPath,
    expectedPublicKeySha256: EMBEDDED_LICENSE_PUBLIC_KEY_SHA256,
    loadedPublicKeySha256: activeKeyRecord?.publicKeySha256 ?? null,
    matchesAppBuild: Boolean(activeKeyRecord?.matchesAppBuild),
  };
}

function createAdminWindow() {
  const win = new BrowserWindow({
    width: 700,
    height: 700,
    resizable: true,
    backgroundColor: "#090d16",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  void win.loadFile(path.join(__dirname, "index.html"));
  return win;
}

app.whenReady().then(() => {
  const win = createAdminWindow();

  ipcMain.handle("admin:getKeyStatus", async () => getKeyStatus());

  ipcMain.handle("admin:importKey", async () => {
    const picked = await dialog.showOpenDialog(win, {
      title: "Pilih File Private Key Admin (.json)",
      properties: ["openFile"],
      filters: [{ name: "Admin Signing Key JSON", extensions: ["json"] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { canceled: true, status: getKeyStatus() };
    }
    try {
      const loaded = loadKeyFile(picked.filePaths[0]);
      fs.mkdirSync(path.dirname(DEFAULT_KEY_PATH), { recursive: true });
      fs.writeFileSync(DEFAULT_KEY_PATH, JSON.stringify(loaded.record, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      activeKeyPath = DEFAULT_KEY_PATH;
      activeKeyRecord = loadKeyFile(DEFAULT_KEY_PATH);
      return { canceled: false, ok: true, status: getKeyStatus() };
    } catch (err) {
      return {
        canceled: false,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        status: getKeyStatus(),
      };
    }
  });

  ipcMain.handle("admin:exportKeyBackup", async () => {
    const st = getKeyStatus();
    if (!st.loaded || !activeKeyRecord) {
      return { canceled: false, ok: false, error: "Private Key belum dimuat." };
    }
    const saveRes = await dialog.showSaveDialog(win, {
      title: "Simpan Backup Private Key Admin (.json)",
      defaultPath: "admin-signing-key-backup.json",
      filters: [{ name: "JSON Key", extensions: ["json"] }],
    });
    if (saveRes.canceled || !saveRes.filePath) {
      return { canceled: true };
    }
    fs.writeFileSync(saveRes.filePath, JSON.stringify(activeKeyRecord.record, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    return { canceled: false, ok: true, filePath: saveRes.filePath };
  });

  ipcMain.handle("admin:issueLicense", async (_ev, payload) => {
    const st = getKeyStatus();
    if (!st.loaded || !activeKeyRecord) {
      return {
        ok: false,
        error: `Private Key Admin tidak ditemukan di ${DEFAULT_KEY_PATH}. Klik "Import Key (.json)..." untuk memuat file backup Anda.`,
      };
    }
    const rawMachine =
      payload && typeof payload === "object" && typeof payload.machineCode === "string"
        ? payload.machineCode
        : "";
    const mode =
      payload && typeof payload === "object" && payload.mode === "timed_days"
        ? "timed_days"
        : "lifetime";
    const validDays =
      payload && typeof payload === "object" && typeof payload.validDays === "number"
        ? Math.floor(payload.validDays)
        : undefined;
    if (mode === "timed_days") {
      if (!Number.isInteger(validDays) || validDays < 1 || validDays > MAX_CUSTOM_LICENSE_DAYS) {
        return {
          ok: false,
          error: `Jumlah hari harus angka bulat antara 1 sampai ${MAX_CUSTOM_LICENSE_DAYS}.`,
        };
      }
    }
    try {
      const normalizedMachineCode = normalizeMachineCodeDisplay(rawMachine);
      const issued = issueLicenseCode({
        machineCode: normalizedMachineCode,
        privateKeyPem: activeKeyRecord.record.privateKeyPem,
        mode,
        validDays,
      });
      const verified = verifyLicenseCode({
        licenseCode: issued.licenseCode,
        expectedMachineCode: normalizedMachineCode,
        publicKeyPem: activeKeyRecord.record.publicKeyPem,
      });
      if (!verified.valid) {
        return { ok: false, error: "Verifikasi silang gagal setelah signing." };
      }
      clipboard.writeText(issued.licenseCode);
      return {
        ok: true,
        normalizedMachineCode,
        licenseCode: issued.licenseCode,
        kind: issued.kind,
        validDays: issued.validDays,
        expiresAtIso: issued.expiresAtIso,
        selfVerified: true,
        matchesAppBuild: st.matchesAppBuild,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle("admin:copyText", async (_ev, text) => {
    if (typeof text === "string" && text.length > 0) {
      clipboard.writeText(text);
    }
    return { ok: true };
  });
});

app.on("window-all-closed", () => {
  app.quit();
});
