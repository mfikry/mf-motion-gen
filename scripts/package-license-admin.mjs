import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const adminDir = path.join(repoRoot, "tools", "license-admin");
const vendorDir = path.join(adminDir, "vendor");

function runStep(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: repoRoot,
    stdio: "inherit",
    shell: process.platform === "win32" && cmd !== process.execPath,
  });
  if ((res.status ?? 1) !== 0) {
    process.exit(res.status ?? 1);
  }
}

runStep("npm", ["run", "build"]);

fs.mkdirSync(vendorDir, { recursive: true });
fs.copyFileSync(
  path.join(repoRoot, "dist", "shared", "licenseCodec.js"),
  path.join(vendorDir, "licenseCodec.js")
);
fs.copyFileSync(
  path.join(repoRoot, "dist", "main", "licensing", "embeddedPublicKey.js"),
  path.join(vendorDir, "embeddedPublicKey.js")
);

for (const jsRel of [
  "main.mjs",
  "preload.cjs",
  "renderer.js",
  "vendor/licenseCodec.js",
  "vendor/embeddedPublicKey.js",
]) {
  runStep(process.execPath, ["--check", path.join(adminDir, jsRel)]);
}

runStep("npx", [
  "electron-builder",
  "--config",
  "tools/license-admin/electron-builder.admin.yml",
  "--win",
  "portable",
  "--x64",
]);
