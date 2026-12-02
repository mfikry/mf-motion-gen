const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");

const cases = JSON.parse(process.env.SPIKE_T5_CASES || "[]");
const baseUrl = process.env.SPIKE_BASE_URL;
const outFile = process.env.SPIKE_T5_OUT;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 720,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  const results = [];
  for (const c of cases) {
    await win.loadURL(baseUrl + c.path);
    const out = await win.webContents.executeJavaScript("(" + c.verifyJs + ")()");
    results.push({ id: c.id, description: c.description, result: out });
  }
  fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
  app.quit();
});
