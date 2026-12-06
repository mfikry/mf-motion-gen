/**
 * Shared CSP directives and pre-author runtime worker lockdown helpers for
 * Phase 10B (Controlled Dedicated Local Web Worker in Preview & Export).
 */

export const MAX_WASM_FILE_BYTES = 25 * 1024 * 1024; // 26,214,400 bytes

/**
 * Validates the 8-byte WebAssembly binary magic header (`\0asm` + version `1`).
 */
export function isValidWasmHeaderBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d &&
    bytes[4] === 0x01 &&
    bytes[5] === 0x00 &&
    bytes[6] === 0x00 &&
    bytes[7] === 0x00
  );
}

export const EXPORT_RUNTIME_CSP_VALUE =
  "default-src 'none'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; frame-src 'none'; object-src 'none';";

export const EXPORT_RUNTIME_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${EXPORT_RUNTIME_CSP_VALUE}" />`;

export const EXPORT_WORKER_SCRIPT_HTTP_CSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

export function buildPreviewEntryCsp(expectedOrigin: string): string {
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${expectedOrigin} 'wasm-unsafe-eval'`,
    `style-src 'unsafe-inline' ${expectedOrigin}`,
    `img-src data: blob: ${expectedOrigin}`,
    `font-src data: ${expectedOrigin}`,
    `media-src ${expectedOrigin}`,
    `connect-src ${expectedOrigin}`,
    `worker-src ${expectedOrigin}`,
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export function buildPreviewWorkerScriptCsp(expectedOrigin: string): string {
  return [
    "default-src 'none'",
    `script-src ${expectedOrigin} 'wasm-unsafe-eval'`,
    `connect-src ${expectedOrigin}`,
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/**
 * Runs synchronously at the top of `<head>` before any authored scripts to block
 * SharedWorker and ServiceWorker APIs (including computed bracket/alias bypasses).
 */
export const PREVIEW_AND_EXPORT_WORKER_LOCKDOWN_SHIM =
  '(function(){var b=function(n){return function(){throw new DOMException(n+" is disabled by MF Motion Gen Phase 10B policy.","SecurityError");};};try{if("SharedWorker"in globalThis){Object.defineProperty(globalThis,"SharedWorker",{configurable:false,enumerable:true,get:b("SharedWorker")});}}catch(_){}try{if(typeof Navigator!=="undefined"&&Navigator.prototype&&"serviceWorker"in Navigator.prototype){Object.defineProperty(Navigator.prototype,"serviceWorker",{configurable:false,enumerable:true,get:b("ServiceWorker")});}else if(typeof navigator!=="undefined"&&"serviceWorker"in navigator){Object.defineProperty(navigator,"serviceWorker",{configurable:false,enumerable:true,get:b("ServiceWorker")});}}catch(_){}})();';

export const WORKER_LOCKDOWN_SCRIPT_TAG = `<script>${PREVIEW_AND_EXPORT_WORKER_LOCKDOWN_SHIM}</script>`;

/**
 * Inserts security tags at the very beginning of `<head>` so browser-enforced CSP
 * and lockdown shims always execute before any composition scripts.
 */
export function injectHtmlHeadPrefix(html: string, prefixTags: string): string {
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b([^>]*)>/i, `<head$1>\n  ${prefixTags}`);
  }
  return `${prefixTags}\n${html}`;
}
