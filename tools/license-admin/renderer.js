const lblKeyStatus = document.getElementById("lblKeyStatus");
const btnImportKey = document.getElementById("btnImportKey");
const btnExportKey = document.getElementById("btnExportKey");
const btnModeLifetime = document.getElementById("btnModeLifetime");
const btnModeCustomDays = document.getElementById("btnModeCustomDays");
const customDaysPanel = document.getElementById("customDaysPanel");
const inpCustomDays = document.getElementById("inpCustomDays");
const lblExpiryPreview = document.getElementById("lblExpiryPreview");
const presetButtons = Array.from(document.querySelectorAll("[data-days]"));
const txtMachineInput = document.getElementById("txtMachineInput");
const btnGenerateLicense = document.getElementById("btnGenerateLicense");
const txtLicenseOutput = document.getElementById("txtLicenseOutput");
const lblIssuedMeta = document.getElementById("lblIssuedMeta");
const lblAdminFeedback = document.getElementById("lblAdminFeedback");
const btnCopyLicense = document.getElementById("btnCopyLicense");

let selectedMode = "lifetime";

function updateExpiryPreview() {
  const days = Math.floor(Number(inpCustomDays.value));
  if (!Number.isInteger(days) || days < 1 || days > 65535) {
    lblExpiryPreview.textContent = "Masukkan angka 1–65535 hari";
    lblExpiryPreview.style.color = "var(--err)";
    return;
  }
  const expiresAt = new Date(Date.now() + days * 86_400_000);
  lblExpiryPreview.style.color = "var(--accent)";
  lblExpiryPreview.textContent = `Berlaku s.d. ${expiresAt.toLocaleString("id-ID")}`;
}

function setMode(mode) {
  selectedMode = mode;
  btnModeLifetime.classList.toggle("active", mode === "lifetime");
  btnModeCustomDays.classList.toggle("active", mode === "timed_days");
  customDaysPanel.classList.toggle("hidden", mode !== "timed_days");
  if (mode === "timed_days") {
    updateExpiryPreview();
  }
}

btnModeLifetime.addEventListener("click", () => setMode("lifetime"));
btnModeCustomDays.addEventListener("click", () => setMode("timed_days"));
inpCustomDays.addEventListener("input", updateExpiryPreview);
for (const btn of presetButtons) {
  btn.addEventListener("click", () => {
    inpCustomDays.value = btn.getAttribute("data-days") || "1";
    updateExpiryPreview();
  });
}

async function refreshKeyStatus() {
  const st = await window.mfLicenseAdmin.getKeyStatus();
  if (!st.loaded) {
    lblKeyStatus.className = "mono err";
    lblKeyStatus.textContent = `Key tidak ditemukan (${st.keyPath})`;
    btnGenerateLicense.disabled = true;
    btnExportKey.disabled = true;
  } else if (!st.matchesAppBuild) {
    lblKeyStatus.className = "mono warn";
    lblKeyStatus.textContent = `Key dimuat (${st.loadedPublicKeySha256.slice(0, 12)}...), tapi berbeda dengan build 2.1.3 (${st.expectedPublicKeySha256.slice(0, 12)}...)`;
    btnGenerateLicense.disabled = false;
    btnExportKey.disabled = false;
  } else {
    lblKeyStatus.className = "mono ok";
    lblKeyStatus.textContent = `✓ Key Aktif & Cocok dengan MF Motion Gen 2.1.3 (${st.loadedPublicKeySha256.slice(0, 16)}...)`;
    btnGenerateLicense.disabled = false;
    btnExportKey.disabled = false;
  }
}

btnImportKey.addEventListener("click", async () => {
  const res = await window.mfLicenseAdmin.importKey();
  if (!res.canceled) {
    lblAdminFeedback.className = res.ok ? "ok" : "err";
    lblAdminFeedback.textContent = res.ok ? "Private Key berhasil diimpor." : res.error;
  }
  await refreshKeyStatus();
});

btnExportKey.addEventListener("click", async () => {
  const res = await window.mfLicenseAdmin.exportKeyBackup();
  if (!res.canceled) {
    lblAdminFeedback.className = res.ok ? "ok" : "err";
    lblAdminFeedback.textContent = res.ok
      ? `Backup key disimpan ke: ${res.filePath}`
      : res.error;
  }
});

btnGenerateLicense.addEventListener("click", async () => {
  lblAdminFeedback.textContent = "";
  lblIssuedMeta.textContent = "";
  const validDays =
    selectedMode === "timed_days" ? Math.floor(Number(inpCustomDays.value)) : undefined;
  const res = await window.mfLicenseAdmin.issueLicense(txtMachineInput.value, {
    mode: selectedMode,
    validDays,
  });
  if (res.ok) {
    txtMachineInput.value = res.normalizedMachineCode;
    txtLicenseOutput.value = res.licenseCode;
    btnCopyLicense.disabled = false;
    lblAdminFeedback.className = "ok";
    lblAdminFeedback.textContent = "✓ Kode Lisensi valid dibuat & otomatis disalin ke clipboard!";
    if (res.kind === "timed_days" && res.expiresAtIso) {
      lblIssuedMeta.style.color = "var(--accent)";
      lblIssuedMeta.textContent = `Tipe: Custom ${res.validDays} Hari · Berlaku hingga ${new Date(res.expiresAtIso).toLocaleString("id-ID")}`;
    } else {
      lblIssuedMeta.style.color = "var(--ok)";
      lblIssuedMeta.textContent = "Tipe: Lifetime (Selamanya — Tanpa Batas Waktu)";
    }
  } else {
    txtLicenseOutput.value = "";
    btnCopyLicense.disabled = true;
    lblAdminFeedback.className = "err";
    lblAdminFeedback.textContent = res.error || "Gagal membuat kode lisensi.";
  }
});

btnCopyLicense.addEventListener("click", async () => {
  if (!txtLicenseOutput.value) return;
  await window.mfLicenseAdmin.copyText(txtLicenseOutput.value);
  lblAdminFeedback.className = "ok";
  lblAdminFeedback.textContent = "✓ Kode Lisensi disalin ulang ke clipboard.";
});

void refreshKeyStatus();
