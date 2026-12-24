// GameMaker HTML5 games read their data files (Retro Bowl's Teams.txt, Tiny Fishing's trads.csv, saves like
// save.dat) with synchronous XMLHttpRequest. Chrome sends synchronous requests past service workers, so through the
// S3 launcher they skip the launcher's worker and go straight to the bucket, which answers 403 for every file it
// doesn't hold. GameMaker counts anything but a 404 as "the file exists", then reads S3's error page as game data:
// Retro Bowl and Tiny Fishing stay black, others start with broken data.
//
// Include this right after the game's own script, listing the files it reads relative to the page:
//   <script src="/assets/js/gamemaker-files.js" data-files="html5game/Teams.txt,html5game/savedata.ini"></script>
// In the launcher it fetches those files the normal way (through the worker), holds GameMaker_Init until they're
// in, then answers the game's synchronous GET and HEAD requests for them from memory. Elsewhere it does nothing.
(() => {
  const script = document.currentScript;
  if (!location.hostname.includes(".s3.") || !script) return;
  const names = (script.dataset.files || "").split(",").map(name => name.trim()).filter(Boolean);
  const files = new Map(); // pathname -> bytes, or null for a file the site doesn't have
  const ready = Promise.all(names.map(async name => {
    const url = new URL(name, location.href);
    try {
      const response = await fetch(url, { credentials: "same-origin" });
      files.set(url.pathname, response.ok ? new Uint8Array(await response.arrayBuffer()) : null);
    } catch { /* leave it to the game's own request */ }
  }));
  window.webgfaGameFiles = ready;

  // The game starts from window.onload = GameMaker_Init, an inline GameMaker_Init() call or the Poki wrapper; each
  // looks the function up after this script runs, so wrapping it here holds every one of them until the files are in.
  const start = window.GameMaker_Init;
  if (typeof start === "function") window.GameMaker_Init = function (...args) { ready.then(() => start.apply(this, args)); };

  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  const override = XMLHttpRequest.prototype.overrideMimeType;
  const state = new WeakMap();
  XMLHttpRequest.prototype.open = function (method, url, async) {
    let path = null;
    try {
      const target = new URL(url, location.href);
      if (async === false && /^(GET|HEAD)$/i.test(method) && target.origin === location.origin && files.has(target.pathname)) path = target.pathname;
    } catch { /* not a URL this handles */ }
    state.set(this, path && { path, head: /^HEAD$/i.test(method), binary: false });
    // As the game called it: passing on a missing third argument as undefined would make the request synchronous.
    return open.apply(this, arguments);
  };
  XMLHttpRequest.prototype.overrideMimeType = function (type) {
    const file = state.get(this);
    if (file) file.binary = /x-user-defined/i.test(String(type));
    return override.call(this, type);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const file = state.get(this);
    if (!file) return send.call(this, body);
    const bytes = files.get(file.path);
    let text = "";
    if (bytes && !file.head) {
      // x-user-defined maps each byte to one character, the way GameMaker expects for its binary reads.
      text = file.binary ? Array.from(bytes, byte => String.fromCharCode(byte < 0x80 ? byte : 0xf700 + byte)).join("")
        : new TextDecoder().decode(bytes);
    }
    const values = { readyState: 4, status: bytes ? 200 : 404, statusText: bytes ? "OK" : "Not Found", responseText: text, response: text };
    for (const [name, value] of Object.entries(values)) Object.defineProperty(this, name, { configurable: true, get: () => value });
    this.dispatchEvent(new Event("readystatechange"));
    this.dispatchEvent(new ProgressEvent("load"));
    this.dispatchEvent(new ProgressEvent("loadend"));
  };
})();
