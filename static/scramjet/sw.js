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

// Two fixes for how Scramjet 1.1 passes cookies from responses on to the page (worker/fetch.ts, handleResponse):
//
// 1. It loops over the Set-Cookie list with for...in, so the page is sent each cookie's index ("0", "1", ...)
//    instead of the cookie. The page's copy of the cookie jar (what document.cookie reads) then never sees cookies
//    set by fetches. Spotify's login breaks on this: an email lookup rotates its CSRF cookies, the page keeps
//    sending the old token, and Spotify answers "invalid csrf". So remember each response's Set-Cookie list and
//    swap the index for the real cookie.
// 2. For stylesheets, scripts and fetches it waits for the page to confirm before handing the response over. A page
//    only receives worker messages once it has finished parsing (Scramjet listens with addEventListener and never
//    calls startMessages()), and a page still parsing can be waiting for that very stylesheet. Then neither side
//    moves and the page stays blank forever. Apple's sign-in page hits this: its www.apple.com stylesheets set a
//    cookie. The worker saves the cookie in its own jar either way, so stop waiting after a moment.
const DISPATCH_WAIT_MS = 300;
const MAX_REMEMBERED_RESPONSES = 200;
const responseCookies = new Map();
const bareFetch = scramjet.client.fetch.bind(scramjet.client);
scramjet.client.fetch = async (url, init) => {
  const response = await bareFetch(url, init);
  const key = Object.keys(response.rawHeaders || {}).find(name => name.toLowerCase() === "set-cookie");
  if (key) {
    const value = response.rawHeaders[key];
    const href = new URL(String(url)).href;
    responseCookies.delete(href);
    responseCookies.set(href, Array.isArray(value) ? value : [value]);
    if (responseCookies.size > MAX_REMEMBERED_RESPONSES) responseCookies.delete(responseCookies.keys().next().value);
  }
  return response;
};
const dispatch = scramjet.dispatch.bind(scramjet);
scramjet.dispatch = (client, data) => {
  if (data?.scramjet$type === "cookie") {
    // A single Set-Cookie arrives as a string, so for...in also yields one index per character: only "0" is real.
    const cookie = responseCookies.get(data.url)?.[Number(data.cookie)];
    if (typeof cookie !== "string") return Promise.resolve();
    data = { ...data, cookie };
  }
  return Promise.race([dispatch(client, data), sleep(DISPATCH_WAIT_MS)]);
};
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
  return withPagePatch(request, await scramjet.fetch(event));
}

// Scramjet 1.1 drops every synchronous XMLHttpRequest unless its "syncxhr" flag is on, and that flag needs
// SharedArrayBuffer, which this page can't have. Apple's sign-in checks the account with a synchronous request
// right after the email is typed and waits for it forever. Its code (jQuery) treats the answer as a promise, so the
// same request sent asynchronously works. This script goes into every proxied page right after Scramjet's own
// startup scripts (the last one is a data: URL), so it wraps Scramjet's XMLHttpRequest hooks.
const SCRAMJET_BOOT = '<script src="data:application/javascript;base64,';
const PAGE_PATCH = "<script>(() => {"
  + "const proto = XMLHttpRequest.prototype;"
  + "proto.open = new Proxy(proto.open, { apply(target, self, args) {"
  + "if (args[2] === false) args[2] = true;"
  + "return Reflect.apply(target, self, args);"
  + "} });"
  + "document.currentScript?.remove();"
  + "})();</script>";

async function withPagePatch(request, response) {
  if (request.destination !== "document" && request.destination !== "iframe") return response;
  if (response.status !== 200 || !/^text\/html/i.test(response.headers.get("content-type") || "")) return response;
  const html = await response.text();
  const start = html.indexOf(SCRAMJET_BOOT);
  const end = start < 0 ? -1 : html.indexOf("</script>", start);
  const at = end < 0 ? -1 : end + "</script>".length;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(at < 0 ? html : html.slice(0, at) + PAGE_PATCH + html.slice(at), {
    status: response.status, statusText: response.statusText, headers,
  });
}

self.addEventListener("fetch", event => event.respondWith(handleRequest(event)));
