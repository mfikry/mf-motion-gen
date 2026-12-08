const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("mfLicenseAdmin", {
  getKeyStatus: () => ipcRenderer.invoke("admin:getKeyStatus"),
  importKey: () => ipcRenderer.invoke("admin:importKey"),
  exportKeyBackup: () => ipcRenderer.invoke("admin:exportKeyBackup"),
  issueLicense: (machineCode) => ipcRenderer.invoke("admin:issueLicense", { machineCode }),
  copyText: (text) => ipcRenderer.invoke("admin:copyText", text),
});
