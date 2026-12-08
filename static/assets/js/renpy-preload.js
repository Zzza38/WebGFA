/*
 * Preloads the artwork a Ren'Py web build leaves out of game.zip.
 *
 * Ren'Py's web export ships low-res placeholders for big images and fetches the real file
 * the first time the game shows it, one file at a time. That makes art pop in blurry for
 * the first playthrough, and a script that reads one of those files directly (renpy.file)
 * crashes with DownloadNeeded. This script downloads every remote file listed in
 * pwa_catalog.json up front, holds the game's start until they are in, and writes them into
 * the game's virtual filesystem so Ren'Py finds them on disk like a desktop build would.
 * Anything that couldn't be written still answers Ren'Py's own download requests.
 *
 * Copies also go to Cache Storage when the browser allows it, so later visits skip the
 * download.
 *
 * Include it after renpy-pre.js and before renpy.js.
 */
(function () {
  "use strict";

  var CACHE_NAME = "webgfa-renpy-preload-v1";
  var PARALLEL = 6;
  var ATTEMPTS = 3;

  var realFetch = window.fetch.bind(window);
  var baseUrl = new URL(".", location.href);
  var basePath = baseUrl.pathname;

  // Relative path ("game/images/bg/club.png") -> Blob once preloaded.
  var blobs = new Map();
  var remote = new Set();

  function assetUrl(rel) {
    return new URL(rel.split("/").map(encodeURIComponent).join("/"), baseUrl).href;
  }

  function blobFor(input) {
    var raw = typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url;
    if (!raw || !blobs.size) return null;
    try {
      var url = new URL(raw, location.href);
      if (url.origin !== location.origin || url.pathname.indexOf(basePath) !== 0) return null;
      return blobs.get(decodeURIComponent(url.pathname.slice(basePath.length))) || null;
    } catch (e) {
      return null;
    }
  }

  // Ren'Py downloads remote files with XMLHttpRequest. A blob: URL answers it the same way
  // the server would, with status 200 and the file's bytes.
  var realOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var blob = String(method).toUpperCase() === "GET" ? blobFor(url) : null;
    if (blob) {
      var objectUrl = URL.createObjectURL(blob);
      this.addEventListener("loadend", function () { URL.revokeObjectURL(objectUrl); });
      var args = Array.prototype.slice.call(arguments);
      args[1] = objectUrl;
      return realOpen.apply(this, args);
    }
    return realOpen.apply(this, arguments);
  };

  window.fetch = function (input, init) {
    var method = (init && init.method) || (input && typeof input === "object" && input.method) || "GET";
    var blob = String(method).toUpperCase() === "GET" ? blobFor(input) : null;
    if (blob) return Promise.resolve(new Response(blob, { status: 200, statusText: "OK" }));
    return realFetch(input, init);
  };

  // Status line over the presplash image.
  var status = document.createElement("div");
  status.style.cssText = "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:10;" +
    "padding:6px 14px;border-radius:6px;background:rgba(0,0,0,.7);color:#eee;font:14px sans-serif;" +
    "pointer-events:none;white-space:nowrap";
  function showStatus(text) {
    status.textContent = text;
    if (!status.parentNode && document.body) document.body.appendChild(status);
  }
  function hideStatus() {
    if (status.parentNode) status.parentNode.removeChild(status);
  }

  function openCache() {
    return Promise.resolve()
      .then(function () { return window.caches ? caches.open(CACHE_NAME) : null; })
      .catch(function () { return null; });
  }

  function download(rel, cache, onBytes) {
    var attempt = 0;
    function tryOnce() {
      attempt++;
      return realFetch(assetUrl(rel)).then(function (response) {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.blob();
      }).then(function (blob) {
        onBytes(blob.size);
        // A full or blocked cache only costs the next visit a fresh download.
        if (cache) return cache.put(assetUrl(rel), new Response(blob)).then(function () { return blob; }, function () { return blob; });
        return blob;
      }).catch(function (error) {
        if (attempt >= ATTEMPTS) throw error;
        return new Promise(function (resolve) { setTimeout(resolve, 1000 * attempt); }).then(tryOnce);
      });
    }
    return tryOnce();
  }

  function preload(files) {
    var total = files.length;
    var done = 0;
    var failed = 0;
    var bytes = 0;
    var queue = [];

    function report() {
      showStatus("Preloading artwork " + done + " / " + total +
        (bytes ? " (" + (bytes / 1048576).toFixed(0) + " MB)" : ""));
    }

    return openCache().then(function (cache) {
      report();
      // Files saved by an earlier visit come straight from Cache Storage.
      return Promise.all(files.map(function (rel) {
        var hit = cache ? cache.match(assetUrl(rel)).catch(function () { return null; }) : Promise.resolve(null);
        return hit.then(function (response) {
          if (!response) { queue.push(rel); return; }
          return response.blob().then(function (blob) {
            blobs.set(rel, blob);
            done++;
          }, function () { queue.push(rel); });
        });
      })).then(function () {
        report();
        function worker() {
          var rel = queue.shift();
          if (rel === undefined) return Promise.resolve();
          return download(rel, cache, function (n) { bytes += n; }).then(function (blob) {
            blobs.set(rel, blob);
          }, function (error) {
            failed++;
            console.warn("[renpy-preload] could not preload", rel, error);
          }).then(function () {
            done++;
            report();
            return worker();
          });
        }
        var workers = [];
        for (var i = 0; i < PARALLEL; i++) workers.push(worker());
        return Promise.all(workers);
      });
    }).then(function () {
      hideStatus();
      if (failed) console.warn("[renpy-preload] " + failed + " file(s) will load on demand instead");
    });
  }

  var ready = realFetch(new URL("pwa_catalog.json", baseUrl).href)
    .then(function (response) { return response.ok ? response.json() : { files: [] }; })
    .then(function (catalog) {
      var files = (catalog.files || []).filter(function (file) {
        return typeof file === "string" && file.indexOf("game/") === 0 && !remote.has(file) && remote.add(file);
      });
      return files.length ? preload(files) : null;
    })
    .catch(function (error) {
      hideStatus();
      console.warn("[renpy-preload] preloading skipped", error);
    });

  // Ren'Py looks for a file on disk before it checks the remote list, so a file written to
  // /game/... loads at full resolution and can be read by game code. Written files leave the
  // blob map to keep only one copy in memory.
  function writeToDisk() {
    var fs = window.FS || Module.FS;
    if (!fs || typeof fs.writeFile !== "function") return Promise.resolve();
    var written = 0;
    return Array.from(blobs.entries()).reduce(function (chain, entry) {
      var rel = entry[0];
      var blob = entry[1];
      return chain.then(function () {
        return blob.arrayBuffer().then(function (buffer) {
          var path = "/" + rel;
          fs.mkdirTree(path.slice(0, path.lastIndexOf("/")));
          fs.writeFile(path, new Uint8Array(buffer));
          blobs.delete(rel);
          written++;
        }).catch(function (error) {
          console.warn("[renpy-preload] could not write", rel, error);
        });
      });
    }, Promise.resolve()).then(function () {
      if (written) console.log("[renpy-preload] wrote " + written + " file(s) to the game folder");
    });
  }

  var Module = window.Module = window.Module || {};
  Module.preRun = Module.preRun || [];
  Module.preRun.push(function () {
    Module.addRunDependency("webgfaRenpyPreload");
    ready.then(writeToDisk).catch(function (error) {
      console.warn("[renpy-preload] writing files failed", error);
    }).then(function () { Module.removeRunDependency("webgfaRenpyPreload"); });
  });
})();
