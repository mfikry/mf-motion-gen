// Isolated-world preload used ONLY to prove that hooking DOM APIs inside preload
// (contextIsolation: true) does NOT intercept Main World page scripts.
const origCreate = Document.prototype.createElement;
Document.prototype.createElement = function (tagName, options) {
  if (String(tagName).toLowerCase() === "link") {
    throw new Error("ISOLATED_WORLD_BLOCKED_CREATE_LINK");
  }
  return origCreate.call(this, tagName, options);
};
globalThis.__isolatedPreloadRan = true;
