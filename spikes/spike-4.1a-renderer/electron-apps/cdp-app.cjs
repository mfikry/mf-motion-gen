const { app, BrowserWindow } = require("electron");

function parseArg(name, fallback = null) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const port = parseArg("spike-port", "9229");
const headlessNew = process.argv.includes("--spike-headless-new");
const extraFlags = [
  ["remote-debugging-address", "127.0.0.1"],
  ["remote-debugging-port", String(port)],
  ["deterministic-mode", null],
  ["enable-begin-frame-control", null],
  ["run-all-compositor-stages-before-draw", null],
  ["disable-new-content-rendering-timeout", null],
  ["disable-threaded-animation", null],
  ["disable-threaded-scrolling", null],
  ["disable-checker-imaging", null],
  ["disable-image-animation-resync", null],
  ["enable-surface-synchronization", null],
];

if (headlessNew) {
  app.commandLine.appendSwitch("headless", "new");
}
for (const [k, v] of extraFlags) {
  if (v === null) app.commandLine.appendSwitch(k);
  else app.commandLine.appendSwitch(k, v);
}

app.whenReady().then(() => {
  const win = new BrowserWindow({
    show: false,
    width: 1920,
    height: 1080,
    useContentSize: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadURL("about:blank");
  console.log(
    JSON.stringify({
      event: "electron-cdp-ready",
      pid: process.pid,
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      v8Version: process.versions.v8,
      headlessNew,
      windowVisible: win.isVisible(),
      argv: process.argv,
    })
  );
});

app.on("window-all-closed", () => {
  // Keep alive for CDP target tests until killed or Browser.close
});
