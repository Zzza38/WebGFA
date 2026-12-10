// Scramjet's service worker for the Spotify web player (/tools/spotify-web/). Registered with scope /scramjet/,
// so it only sees proxied pages under /scramjet/go/ and never the rest of the site.
//
// It also runs on the S3 launcher's origin (s3/index.html), where every path is the bucket's and the launcher's
// own worker fetches pages from the site. A worker script always comes from the network, never through another
// worker, and the bucket only serves index.html and sw.js, so there the setup page registers the launcher's
// /sw.js?scramjet=1&site=<site origin> with scope /scramjet/, and that file imports this one from the site.
// Then three things differ:
//  - Scripts this worker imports come from the site too.
//  - This worker's own fetches also skip the launcher's worker, so the files under LIB are fetched from the site.
//  - S3 has no websockets, so Wisp connects to the site directly.
const LIB = "/tools/spotify-web/lib/";
const params = new URL(self.location.href).searchParams;
const SITE = (() => {
  try {
    const url = new URL(params.get("site") || "");
    return /^https?:$/.test(url.protocol) && url.origin !== self.location.origin ? url.origin : null;
  } catch { return null; }
})();

if (SITE) {
  const nativeFetch = self.fetch.bind(self);
  const fromSite = async (url, request) => {
    const response = await nativeFetch(SITE + url.pathname + url.search, {
      mode: "cors", credentials: "omit", signal: request?.signal,
      headers: request?.headers.get("range") ? { range: request.headers.get("range") } : {},
    });
    const headers = new Headers(response.headers);
    // fetch() already decoded the body, so the encoded length would be wrong.
    if (headers.has("content-encoding")) { headers.delete("content-encoding"); headers.delete("content-length"); }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
  // Scramjet fetches its wasm with the global fetch(), so wrapping it covers that too.
  self.fetch = (input, init) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input), self.location.href);
    const method = (init?.method || request?.method || "GET").toUpperCase();
    if (url.origin === self.location.origin && url.pathname.startsWith(LIB) && method === "GET") return fromSite(url, request);
    return nativeFetch(input, init);
  };
  importScripts(SITE + LIB + "scramjet.all.js");
} else {
  importScripts(LIB + "scramjet.all.js");
}

const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker();
const PROXY_PREFIX = "/scramjet/go/";
const TRANSPORT = LIB + "libcurl/index.mjs";
const WISP = (SITE ?? self.location.origin).replace(/^http/, "ws") + "/wisp/";
// The same message BareMuxConnection.setTransport() sends.
const SET_TRANSPORT = {
  type: "set",
  client: {
    function: `const { default: BareTransport } = await import(${JSON.stringify(TRANSPORT)}); return [BareTransport, ${JSON.stringify(TRANSPORT)}];`,
    args: [{ websocket: WISP }],
  },
};

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

// bare-mux keeps the transport (libcurl + this site's Wisp relay) in a SharedWorker that only lives while a page
// holds it, and a new one starts with no transport. That happens on every page load here, because the setup page
// navigates itself away, and again whenever the browser reopens a Spotify tab. So before proxying, ask the
// SharedWorker which transport it has, the way bare-mux does, and set it up again when it's empty.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function withTimeout(promise, ms) {
  return Promise.race([promise, sleep(ms).then(() => null)]);
}

// Any page with bare-mux loaded answers "getPort" with a new port to the SharedWorker.
async function workerPort() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  if (!windows.length) return null;
  return withTimeout(new Promise(resolve => {
    for (const client of windows) {
      const channel = new MessageChannel();
      channel.port1.onmessage = event => { if (event.data instanceof MessagePort) resolve(event.data); };
      client.postMessage({ type: "getPort", port: channel.port2 }, [channel.port2]);
    }
  }), 1000);
}

function ask(port, message, ms) {
  const channel = new MessageChannel();
  const reply = new Promise(resolve => { channel.port1.onmessage = event => resolve(event.data); });
  port.postMessage({ message, port: channel.port2 }, [channel.port2]);
  return withTimeout(reply, ms);
}

let checkedAt = 0;
let checking = null;
function ensureTransport() {
  if (Date.now() - checkedAt < 3000) return Promise.resolve(true);
  checking ??= (async () => {
    const port = await workerPort();
    if (!port) return false;
    const current = await ask(port, { type: "get" }, 1500);
    if (!current) return false;
    if (!current.name) {
      if ((await ask(port, SET_TRANSPORT, 15000))?.type !== "set") return false;
      // libcurl's first request can fail while its wasm loads, so wait for one to work.
      const warmup = { type: "fetch", fetch: { remote: "https://open.spotify.com/robots.txt", method: "GET", body: null, headers: {} } };
      for (let attempt = 0; attempt < 20; attempt++) {
        if ((await ask(port, warmup, 10000))?.type === "fetch") break;
        await sleep(500);
      }
    }
    checkedAt = Date.now();
    return true;
  })().finally(() => { checking = null; });
  return checking;
}

async function handleRequest(event) {
  await scramjet.loadConfig();
  if (!scramjet.config || !scramjet.route(event)) return fetch(event.request);

  const request = event.request;
  const ready = await ensureTransport();
  // No page that could host bare-mux (a restored tab, say): go through the setup page, which comes back here.
  if (!ready && request.mode === "navigate" && request.destination === "document") {
    const tail = new URL(request.url).pathname.slice(PROXY_PREFIX.length);
    return Response.redirect("/tools/spotify-web/?to=" + encodeURIComponent(tail), 302);
  }
  return scramjet.fetch(event);
}

self.addEventListener("fetch", event => event.respondWith(handleRequest(event)));
