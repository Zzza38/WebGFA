// Scramjet's service worker for the real Spotify and TikTok websites (/tools/spotify-web/, /tools/tiktok/).
// Also GeForce NOW (/tools/geforce-now/).
// Also Xbox Cloud Gaming (/tools/xbox/).
// Also Netflix (/tools/netflix/), Disney+ (/tools/disney-plus/) and Prime Video (/tools/prime-video/).
// Also Instagram (/tools/instagram/).
// Registered with scope /scramjet/, so it only sees proxied pages under /scramjet/go/ and never the rest of the site.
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
//    All cookies of a response share that moment.
const DISPATCH_WAIT_MS = 300;
const MAX_REMEMBERED_RESPONSES = 200;
const responseCookies = new Map();
const bareFetch = scramjet.client.fetch.bind(scramjet.client);
// Scramjet 1.1 needs the public suffix list for every request and keeps it for an hour. Without a fresh copy, each
// request in flight downloads it again: TikTok's first page load fetched it 63 times at once (about 15 MB), and
// every script waited about 12 seconds for that. Share one download per worker instead. Scramjet only reads text().
const SUFFIX_LIST = "https://publicsuffix.org/list/public_suffix_list.dat";
let suffixList = null;
// It also goes through the whole list twice per request, over 10,000 rules. Keep the rules for the endings of the hosts
// the relay allows (src/spotify-web.ts): a host there with a new ending needs it here too. Rules of one label ("com")
// can go, because Scramjet falls back to a host's last two labels.
const SUFFIX_RULE = /^[^/\s]+\.(?:com|net|org|us|co|microsoft)\s*$/;
const usedSuffixes = list => list.split("\n").filter(line => SUFFIX_RULE.test(line)).join("\n") || list;
// Scramjet 1.1 stores a cookie's Max-Age but only ever looks at Expires, so a cookie a site deletes or limits with
// Max-Age alone would stay for good. Write it as an Expires too: the last one in the string counts. Browsers keep a
// cookie for 400 days at most. Both functions also go into proxied pages, which have their own copy of the jar.
function expiryOf(maxAge) {
  return new Date(maxAge > 0 ? Date.now() + Math.min(maxAge, 400 * 86400) * 1000 : 0).toUTCString();
}
function datedCookie(cookie) {
  const maxAge = /^[^;]*;(?:.*;)?\s*max-age\s*=\s*(-?\d+)\s*(?:;|$)/is.exec(cookie)?.[1];
  return maxAge === undefined ? cookie : cookie + "; Expires=" + expiryOf(maxAge);
}
scramjet.client.fetch = async (url, init) => {
  if (String(url) === SUFFIX_LIST) {
    suffixList ??= bareFetch(url, init)
      .then(response => response.ok ? response.text().then(usedSuffixes) : Promise.reject(new Error(`HTTP ${response.status}`)))
      .catch(error => { suffixList = null; throw error; });
    return new Response(await suffixList);
  }
  const response = await bareFetch(url, init);
  const key = Object.keys(response.rawHeaders || {}).find(name => name.toLowerCase() === "set-cookie");
  if (key) {
    const value = response.rawHeaders[key];
    const href = new URL(String(url)).href;
    responseCookies.delete(href);
    responseCookies.set(href, (Array.isArray(value) ? value : [value]).map(datedCookie));
    if (responseCookies.size > MAX_REMEMBERED_RESPONSES) responseCookies.delete(responseCookies.keys().next().value);
  }
  return response;
};

// Xbox Cloud Gaming (play.xbox.com) answers a page request without client hints with a 15-byte placeholder and a
// Critical-CH header naming the hints it needs. A browser then repeats the request with those hints, but it only
// sends them to sites that asked, and here the browser only ever talks to this site, so the page stayed blank. Repeat
// the request once with the missing hints filled in. The values are plain defaults: the page re-measures the window
// once its scripts run.
const CLIENT_HINT_DEFAULTS = {
  "sec-ch-prefers-color-scheme": "dark",
  "sec-ch-prefers-contrast": "no-preference",
  "sec-ch-prefers-reduced-motion": "no-preference",
  "sec-ch-prefers-reduced-transparency": "no-preference",
  "sec-ch-forced-colors": "none",
  "sec-ch-viewport-width": "1280",
  "sec-ch-viewport-height": "720",
  "sec-ch-dpr": "1",
};
const fetchWithoutHints = scramjet.client.fetch;
scramjet.client.fetch = async (url, init) => {
  const response = await fetchWithoutHints(url, init);
  const critical = Object.entries(response.rawHeaders || {}).find(([name]) => name.toLowerCase() === "critical-ch")?.[1];
  const method = (init?.method || "GET").toUpperCase();
  if (!critical || (method !== "GET" && method !== "HEAD")) return response;
  const headers = Object.fromEntries(new Headers(init?.headers || {}));
  let added = false;
  for (const hint of String(critical).split(",").map(name => name.trim().toLowerCase())) {
    if (headers[hint] === undefined && CLIENT_HINT_DEFAULTS[hint] !== undefined) {
      headers[hint] = CLIENT_HINT_DEFAULTS[hint];
      added = true;
    }
  }
  if (!added) return response;
  response.body?.cancel().catch(() => {});
  return fetchWithoutHints(url, { ...init, headers });
};
const dispatch = scramjet.dispatch.bind(scramjet);
scramjet.dispatch = (client, data) => {
  let sent;
  if (data?.scramjet$type === "cookie") {
    // The first index sends the whole list. A single Set-Cookie arrives as a string, so for...in can also yield one
    // index per character.
    if (Number(data.cookie) !== 0) return Promise.resolve();
    const cookies = responseCookies.get(data.url) ?? [];
    sent = Promise.allSettled(cookies.map(cookie => dispatch(client, { ...data, cookie })));
  } else sent = dispatch(client, data);
  return Promise.race([sent, sleep(DISPATCH_WAIT_MS)]);
};

// Scramjet 1.1 keeps its cookie jar in memory and loses it whenever the browser stops this worker, which it does
// soon after the last Spotify tab closes. That signed everyone out of Spotify every time. Its own saving doesn't help:
// it only saves after a page sets document.cookie, never for Set-Cookie headers (where Spotify's login cookie comes
// from), and CookieStore.load() returns early when given the object it saved, so nothing is ever read back. This
// keeps the jar in our own IndexedDB database instead: loaded before the first proxied request, with cookie updates
// saved before the worker is allowed to stop.
const JAR_DB = "webgfa-scramjet-cookies";
function jarRequest(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(JAR_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("jar");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction("jar", mode);
        // Start the request while the transaction is active and wait for the commit, even after put succeeds.
        const request = run(tx.objectStore("jar"));
        tx.oncomplete = () => {
          db.close();
          resolve(request.result);
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error);
        };
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  });
}
const jarLoaded = (async () => {
  const saved = await jarRequest("readonly", store => store.get("cookies"));
  if (typeof saved !== "string") return;
  // Anything a page set while the jar was loading is newer than the saved copy.
  scramjet.cookieStore.cookies = { ...JSON.parse(saved), ...scramjet.cookieStore.cookies };
})().catch(error => console.warn("Couldn't load saved cookies", error));
let jarSaving = Promise.resolve();
let jarDirty = false;
let jarError = null;
function saveJar() {
  if (jarDirty) return jarSaving;
  jarDirty = true;
  jarSaving = jarSaving.then(() => jarLoaded).then(() => {
    jarDirty = false;
    return jarRequest("readwrite", store => store.put(scramjet.cookieStore.dump(), "cookies"));
  }).then(() => { jarError = null; }, error => {
    jarError = error;
    console.warn("Couldn't save cookies", error);
  });
  return jarSaving;
}
const setCookies = scramjet.cookieStore.setCookies.bind(scramjet.cookieStore);
scramjet.cookieStore.setCookies = (cookies, url) => {
  const result = setCookies(cookies.map(datedCookie), url);
  if (cookies.length) saveJar();
  return result;
};
// Scramjet 1.1 sends a cookie to every host whose name ends like its domain, so instagram.com's sign-in went to
// cdninstagram.com. Show it only the cookies of the host itself and the domains above it.
const getCookies = scramjet.cookieStore.getCookies;
scramjet.cookieStore.getCookies = (url, fromJs) => {
  const store = scramjet.cookieStore;
  const jar = store.cookies;
  const own = Object.fromEntries(Object.entries(jar).filter(([, cookie]) => inDomains(url.hostname, [cookieDomain(cookie)])));
  const keys = Object.keys(own);
  store.cookies = own;
  try {
    return getCookies.call(store, url, fromJs);
  } finally {
    // It takes expired cookies out of the object it is given.
    for (const key of keys) if (!own[key]) delete jar[key];
    store.cookies = jar;
  }
};

// Scramjet applies document.cookie messages synchronously in its own listener, registered above.
// That listener doesn't extend the worker's lifetime, so wait for the save here if the page closes.
self.addEventListener("message", event => {
  const data = event.data;
  if (data?.scramjet$type === "cookie" && !("scramjet$token" in data)) event.waitUntil(jarSaving);
});

// App sign-in sync (static/assets/js/app-logins.js). A tool page reads its app's cookies from this jar to encrypt and
// upload them, and before the app opens it replaces them with the copy another device saved. Only the tool pages may
// ask: proxied pages share this origin, and a website running through the proxy must not read other sites' cookies.
const cookieDomain = cookie => String(cookie?.domain ?? "").replace(/^\./, "").toLowerCase();
const inDomains = (host, domains) => domains.some(domain => host === domain || host.endsWith("." + domain));
// A page left open compares its cookies with the copy it last synced to see what changed on this device, and what it
// changed wins over another device's newer sign-in. So a cookie must look the same after it was synced, and after the
// site sent it again: it goes out in cleanCookie's form, and with its Max-Age instead of the date datedCookie worked
// out, which is later every time. The other device works out its own date.
function appCookies(domains) {
  const now = Date.now();
  const result = {};
  for (const [key, cookie] of Object.entries(scramjet.cookieStore.cookies)) {
    if (!inDomains(cookieDomain(cookie), domains)) continue;
    if (cookie.expires && new Date(cookie.expires).getTime() < now) continue;
    const clean = cleanCookie(cookie, domains);
    if (!clean) continue;
    if (clean.maxAge !== undefined) delete clean.expires;
    result[key] = clean;
  }
  return result;
}
// Rebuilt from known fields, so a synced copy can't add anything Scramjet doesn't expect.
function cleanCookie(cookie, domains) {
  if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string" || typeof cookie.path !== "string") return null;
  if (typeof cookie.domain !== "string" || !inDomains(cookieDomain(cookie), domains)) return null;
  const clean = {
    name: cookie.name, value: cookie.value, domain: cookie.domain.startsWith(".") ? cookie.domain : "." + cookie.domain,
    path: cookie.path || "/", secure: Boolean(cookie.secure), httpOnly: Boolean(cookie.httpOnly),
    sameSite: typeof cookie.sameSite === "string" ? cookie.sameSite : "lax",
  };
  if (Number.isInteger(cookie.maxAge)) {
    clean.maxAge = cookie.maxAge;
    clean.expires = expiryOf(cookie.maxAge);
  } else if (cookie.expires) clean.expires = String(cookie.expires);
  return clean;
}
const objectOf = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
function setAppCookies(domains, cookies) {
  const jar = scramjet.cookieStore.cookies;
  for (const cookie of Object.values(objectOf(cookies))) {
    const clean = cleanCookie(cookie, domains);
    if (clean) jar[`${clean.domain}@${clean.path}@${clean.name}`] = clean;
  }
}
// Restoring another device's copy: this app's cookies become exactly that copy. If that leaves the app without any, it
// returns a function that undoes it and keeps what a site set in the meantime.
function replaceAppCookies(domains, cookies) {
  const jar = scramjet.cookieStore.cookies;
  const held = () => Object.entries(jar).filter(([, cookie]) => inDomains(cookieDomain(cookie), domains));
  const before = held();
  for (const [key] of before) delete jar[key];
  setAppCookies(domains, cookies);
  if (held().length) return null;
  return () => {
    for (const [key, cookie] of before) jar[key] ??= cookie;
  };
}
// Merging while the app is open: change only what the other device changed.
function patchAppCookies(domains, set, remove) {
  const jar = scramjet.cookieStore.cookies;
  for (const key of Array.isArray(remove) ? remove : []) {
    if (typeof key === "string" && jar[key] && inDomains(cookieDomain(jar[key]), domains)) delete jar[key];
  }
  setAppCookies(domains, set);
}
// One request at a time, so none reads or saves the jar while a replace may still be undone.
let appCookieJobs = Promise.resolve();
self.addEventListener("message", event => {
  const data = event.data;
  if (data?.type !== "webgfa-app-cookies") return;
  const reply = event.ports[0];
  const sourcePath = (() => { try { return new URL(event.source?.url ?? "").pathname; } catch { return ""; } })();
  const domains = Array.isArray(data.domains)
    ? data.domains.filter(domain => typeof domain === "string" && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain))
    : [];
  if (!reply) return;
  if (!sourcePath.startsWith("/tools/") || !domains.length) {
    reply.postMessage({ ok: false, error: "Not allowed." });
    return;
  }
  event.waitUntil(appCookieJobs = appCookieJobs.then(async () => {
    await jarLoaded;
    if (data.op === "get") {
      reply.postMessage({ ok: true, cookies: appCookies(domains) });
    } else if (data.op === "replace" || data.op === "patch") {
      let undo;
      if (data.op === "replace") undo = replaceAppCookies(domains, data.cookies);
      else patchAppCookies(domains, data.set, data.remove);
      // Saved before answering, so a page that closes right after still finds the copy next time.
      await saveJar();
      // The old cookies would be back once this worker restarts, and they can be another account's. When a clear fails,
      // the page doesn't open the app, and an empty jar would be uploaded over that account's own copy when it comes
      // back, so undo it. A copy with cookies is this account's own newer sign-in. The page opens the app with it but
      // doesn't sync, so keep it for this visit.
      if (data.op === "replace" && jarError) {
        undo?.();
        throw jarError;
      }
      reply.postMessage({ ok: true });
    } else {
      reply.postMessage({ ok: false, error: "Unknown request." });
    }
  }).catch(error => reply.postMessage({ ok: false, error: String(error?.message ?? error) })));
});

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
// navigates itself away, and again whenever the browser reopens a Spotify or TikTok tab. So before proxying, ask the
// SharedWorker which transport it has, the way bare-mux does, and set it up again when it's empty.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function withTimeout(promise, ms) {
  return Promise.race([promise, sleep(ms).then(() => null)]);
}

// The pages that load bare-mux: the tools that show a website through Scramjet, and proxied pages.
const TRANSPORT_HOST = /^\/(?:scramjet\/go|tools\/(?:spotify-web|tiktok|instagram|geforce-now|xbox|netflix|disney-plus|prime-video))(?:\/|$)/;

// Any page with bare-mux loaded answers "getPort" with a new port to the SharedWorker. Returns null when there is no
// such page, and "busy" when there is one but none answered in time.
async function workerPort() {
  const windows = (await self.clients.matchAll({ type: "window", includeUncontrolled: true }))
    .filter(client => TRANSPORT_HOST.test(new URL(client.url).pathname));
  if (!windows.length) return null;
  const port = await withTimeout(new Promise(resolve => {
    for (const client of windows) {
      const channel = new MessageChannel();
      channel.port1.onmessage = event => { if (event.data instanceof MessagePort) resolve(event.data); };
      client.postMessage({ type: "getPort", port: channel.port2 }, [channel.port2]);
    }
  }), 1000);
  return port ?? "busy";
}

function ask(port, message, ms) {
  const channel = new MessageChannel();
  const reply = new Promise(resolve => { channel.port1.onmessage = event => resolve(event.data); });
  port.postMessage({ message, port: channel.port2 }, [channel.port2]);
  return withTimeout(reply, ms);
}

let checkedAt = 0;
let checking = null;
// The port that answered last. The browser keeps every port a page hands out, so ask for a new one only when this one
// is silent: its SharedWorker ended.
let lastPort = null;
let transportState = "unchecked";
let transportError = null;
function transportFailed(message) {
  lastPort = null;
  transportState = "unavailable";
  transportError = { time: Date.now(), message };
  return false;
}

self.addEventListener("message", event => {
  if (event.data?.type !== "webgfa-scramjet-debug" || !event.ports[0] || !event.source?.url) return;
  const source = new URL(event.source.url);
  if (source.origin !== self.location.origin || source.pathname.startsWith(PROXY_PREFIX)) return;
  event.ports[0].postMessage({ state: transportState, lastCheckedAt: checkedAt, lastError: transportError });
});

function ensureTransport() {
  if (Date.now() - checkedAt < 3000) return Promise.resolve(true);
  checking ??= (async () => {
    transportState = "checking";
    let current = lastPort && await ask(lastPort, { type: "get" }, 300);
    if (!current) lastPort = null;
    const port = lastPort ?? await workerPort();
    // A page that's busy running scripts (TikTok's, for seconds at a time while it starts) can't answer, but it is
    // alive and so is its transport. Don't make every request wait a second for it, and don't send its popups to
    // the setup page.
    if (port === "busy") { transportState = "busy"; checkedAt = Date.now(); return true; }
    if (!port) return transportFailed("No transport host");
    current ??= await ask(port, { type: "get" }, 1500);
    if (!current) return transportFailed("Transport did not respond");
    if (!current.name) {
      if ((await ask(port, SET_TRANSPORT, 15000))?.type !== "set") return transportFailed("Transport setup failed");
      // libcurl's first request can fail while its wasm loads, so wait for one to work.
      const warmup = { type: "fetch", fetch: { remote: "https://open.spotify.com/robots.txt", method: "GET", body: null, headers: {} } };
      for (let attempt = 0; attempt < 20; attempt++) {
        if ((await ask(port, warmup, 10000))?.type === "fetch") break;
        await sleep(500);
      }
    }
    lastPort = port;
    checkedAt = Date.now();
    transportState = "ready";
    return true;
  })().catch(error => {
    transportFailed("Transport check failed");
    throw error;
  }).finally(() => { checking = null; });
  return checking;
}

// A proxied page opened in a window of its own rather than in a tool's frame: a sign-in popup (TikTok opens Google's
// and Apple's in one). The tool pages only see their own frame, so tell them, and the one that opened it can explain
// a sign-in that refuses proxies (see signInNotes in static/assets/js/scramjet-app.js).
function proxiedUrl(href) {
  try {
    const url = new URL(href, self.location.href);
    if (url.origin !== self.location.origin || !url.pathname.startsWith(PROXY_PREFIX)) return "";
    return decodeURIComponent(url.pathname.slice(PROXY_PREFIX.length));
  } catch { return ""; }
}
async function announceWindow(request) {
  const message = { type: "webgfa-proxied-window", url: proxiedUrl(request.url), referrer: proxiedUrl(request.referrer) };
  for (const client of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
    if (!new URL(client.url).pathname.startsWith(PROXY_PREFIX)) client.postMessage(message);
  }
}

// The setup page for a proxied URL: TikTok's for tiktok.com, Spotify's for everything else.
function toolPage(tail) {
  let host = "";
  try { host = new URL(decodeURIComponent(tail)).hostname; } catch { /* not a URL */ }
  // GeForce NOW: its own pages and NVIDIA's login pages
  if (/(^|\.)(geforcenow\.com|nvidia\.com)$/.test(host)) return "/tools/geforce-now/";
  // Xbox Cloud Gaming: its own pages and Microsoft's login pages
  if (/(^|\.)(xbox\.com|live\.com|microsoftonline\.com)$/.test(host)) return "/tools/xbox/";
  // Netflix
  if (/(^|\.)netflix\.com$/.test(host)) return "/tools/netflix/";
  // Disney+: its own pages and MyDisney's login
  if (/(^|\.)(disneyplus\.com|disney\.com)$/.test(host)) return "/tools/disney-plus/";
  // Prime Video: its own pages and Amazon's sign-in
  if (/(^|\.)(primevideo\.com|amazon\.com)$/.test(host)) return "/tools/prime-video/";
  // Instagram
  if (/(^|\.)instagram\.com$/.test(host)) return "/tools/instagram/";
  return /(^|\.)tiktok\.com$/.test(host) ? "/tools/tiktok/" : "/tools/spotify-web/";
}

// A worker's relative imports still use its original URL, even when the worker
// itself loaded from a corrected URL. Remember only public GeForce NOW bundles.
const gfnWorkers = new Set();
const gfnRoot = "https://play.geforcenow.com/mall/";
const gfnChunk = /^[a-z0-9_-]+\.[a-f0-9]{8,64}\.js$/i;
function gfnImport(request, fixed) {
  if (request.method !== "GET") return null;
  if (request.destination === "worker" && fixed) {
    const resolved = proxiedUrl(fixed);
    if (resolved.startsWith(gfnRoot) && gfnChunk.test(resolved.slice(gfnRoot.length))) {
      if (gfnWorkers.size >= 64) gfnWorkers.delete(gfnWorkers.values().next().value);
      gfnWorkers.add(request.url.split("?")[0]);
    }
  }
  if (request.destination !== "script" || !gfnWorkers.has(request.referrer.split("?")[0])) return null;
  const name = proxiedUrl(request.url);
  if (!gfnChunk.test(name)) return null;
  return self.location.origin + PROXY_PREFIX + encodeURIComponent(gfnRoot + name);
}

async function handleRequest(event) {
  await scramjet.loadConfig();
  if (!scramjet.config || !scramjet.route(event)) return fetch(event.request);
  await jarLoaded;

  const request = event.request;
  const ready = await ensureTransport();
  // No page that could host bare-mux (a restored tab, say): go through the tool's setup page, which comes back here.
  if (!ready && request.mode === "navigate" && request.destination === "document") {
    const tail = new URL(request.url).pathname.slice(PROXY_PREFIX.length);
    return Response.redirect(toolPage(tail) + "?to=" + encodeURIComponent(tail), 302);
  }
  if (request.mode === "navigate" && request.destination === "document") announceWindow(request).catch(() => {});
  const original = unleakedUrl(request);
  const fixed = gfnImport(request, original) || original;
  if (fixed) {
    // A navigation can't be rebuilt as a Request, so send the frame to the right address instead.
    if (request.mode === "navigate") return Response.redirect(fixed, 302);
    return withPagePatch(request, await scramjet.fetch({ request: new Request(fixed, request), clientId: event.clientId }));
  }
  return withPagePatch(request, await scramjet.fetch(event));
}

// Some page code works out an address from the frame's real one, which Scramjet 1.1 doesn't hide everywhere
// (import.meta.url, for one). GeForce NOW's webpack bundle starts its workers from new URL("65.….js", import.meta.url),
// which resolves to /scramjet/go/65.….js on this origin, and one of its pages loads an iframe at its own real
// address. Scramjet then proxies this origin's address as if it were a remote site and fails with "attempted to fetch
// from same origin". Unwrap those: a full proxied address inside goes back to the site it names, and a bare file
// name is resolved against the page that asked for it, the way the browser would have outside the proxy.
function unleakedUrl(request) {
  const outer = new URL(request.url);
  let href = proxiedUrl(request.url);
  let changed = false;
  for (let depth = 0; depth < 3; depth++) {
    let url;
    try { url = new URL(href); } catch { break; }
    if ((url.origin !== self.location.origin && url.origin !== SITE) || !url.pathname.startsWith(PROXY_PREFIX)) break;
    const inner = decodeURIComponent(url.pathname.slice(PROXY_PREFIX.length));
    let next = null;
    try {
      const absolute = new URL(inner);
      if (/^https?:$/.test(absolute.protocol)) next = absolute.href;
    } catch { /* a bare file name */ }
    if (!next) {
      const base = proxiedUrl(request.referrer);
      if (!base) break;
      try { next = new URL(inner + url.search, base).href; } catch { break; }
    }
    href = next;
    changed = true;
  }
  return changed ? self.location.origin + PROXY_PREFIX + encodeURIComponent(href) + outer.search : null;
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
  // The streaming tools turn Scramjet's captureErrors hook off for their sites (SITE_FLAGS in
  // static/assets/js/scramjet-app.js). A script from another host (reCAPTCHA, say) is still rewritten with the
  // hook's $scramerr() calls in its catch blocks, so give such a page a do-nothing one.
  + "if (typeof $scramerr === 'undefined') self.$scramerr = () => {};"
  // location.ancestorOrigins is the one part of location Scramjet 1.1 doesn't rewrite, so a proxied frame saw the
  // site's own origin (this server, or the launcher) as its parent's. MyDisney's sign-in frame checks that its parent
  // is a Disney site and stayed silent, leaving Disney+'s sign-in page on "Content is loading". Report the parents'
  // proxied origins instead, the way a browser would: every frame here is on this one origin, so the parents'
  // real addresses can be read and decoded. The list stops at the tool page, which is outside the proxy.
  + "const ancestors = Object.getOwnPropertyDescriptor(Location.prototype, 'ancestorOrigins');"
  + "if (ancestors?.get) Object.defineProperty(Location.prototype, 'ancestorOrigins', { configurable: true, get() {"
  + "const list = [];"
  + "try { for (let w = window; w !== w.parent;) { w = w.parent;"
  + "const path = w.location.pathname;"
  + "if (!path.startsWith('/scramjet/go/')) break;"
  + "list.push(new URL(decodeURIComponent(path.slice(13))).origin); } } catch { return ancestors.get.call(this); }"
  + "list.item = i => list[i] ?? null; list.contains = origin => list.includes(origin);"
  + "return Object.freeze(list);"
  + "} });"
  // See datedCookie above. Scramjet's own document.cookie hook writes to the page's jar and tells the worker.
  + "const jar = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');"
  + expiryOf
  + "if (jar?.set) Object.defineProperty(Document.prototype, 'cookie', { ...jar, set(value) { jar.set.call(this, (" + datedCookie + ")(String(value))); } });"
  + "document.currentScript?.remove();"
  + "})();</script>";

// A native worker holds its blob immediately. In the viewer the service worker
// has to fetch it asynchronously, and GeForce NOW revokes startup scripts within
// a few milliseconds of construction. Give those small scripts time to load.
function holdGfnScripts() {
  const pending = new Set();
  const create = URL.createObjectURL.bind(URL);
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = blob => {
    const url = create(blob);
    if (blob?.size <= 65536 && /^(text|application)\/javascript$/i.test(blob.type)) {
      if (pending.size >= 64) pending.delete(pending.values().next().value);
      pending.add(url);
    }
    return url;
  };
  URL.revokeObjectURL = url => {
    if (!pending.delete(url)) return revoke(url);
    setTimeout(() => revoke(url), 3000);
  };
}

async function withPagePatch(request, response) {
  if (request.destination !== "document" && request.destination !== "iframe") return response;
  if (response.status !== 200 || !/^text\/html/i.test(response.headers.get("content-type") || "")) return response;
  const html = await response.text();
  const start = html.indexOf(SCRAMJET_BOOT);
  const end = start < 0 ? -1 : html.indexOf("</script>", start);
  const at = end < 0 ? -1 : end + "</script>".length;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const patch = proxiedUrl(request.url).startsWith(gfnRoot)
    ? PAGE_PATCH + "<script>(" + holdGfnScripts.toString() + ")();document.currentScript?.remove();</script>"
    : PAGE_PATCH;
  return new Response(at < 0 ? html : html.slice(0, at) + patch + html.slice(at), {
    status: response.status, statusText: response.statusText, headers,
  });
}

self.addEventListener("fetch", event => {
  const response = handleRequest(event);
  event.respondWith(response);
  // Keep the worker alive until cookies this response set are saved.
  event.waitUntil(response.then(() => jarSaving, () => jarSaving));
});
