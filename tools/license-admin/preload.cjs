const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("mfLicenseAdmin", {
  getKeyStatus: () => ipcRenderer.invoke("admin:getKeyStatus"),
  importKey: () => ipcRenderer.invoke("admin:importKey"),
  exportKeyBackup: () => ipcRenderer.invoke("admin:exportKeyBackup"),
  issueLicense: (machineCode, options = {}) =>
    ipcRenderer.invoke("admin:issueLicense", {
      machineCode,
      mode: options && options.mode === "timed_days" ? "timed_days" : "lifetime",
      validDays: options && typeof options.validDays === "number" ? options.validDays : undefined,
    }),
  copyText: (text) => ipcRenderer.invoke("admin:copyText", text),
});
