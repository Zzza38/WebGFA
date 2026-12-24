// Serves WebGFA on this bucket's origin. Every request for a path here (except the launcher and this file)
// is fetched from the site and handed back as if this origin had served it, so frames, links, workers and
// relative URLs all stay on this origin and the browser never loads a page from the site itself.
// The server side lives in src/launcher.ts.
const UPSTREAM = "https://webgfa.ziona.dev";
const workerUrl = new URL(self.location.href);
if (workerUrl.searchParams.has("scramjet")) {
  importScripts(UPSTREAM + "/scramjet/sw.js");
  self.addEventListener("install", () => self.skipWaiting());
  self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
} else {
  try {
    importScripts(UPSTREAM + "/assets/sw/launcher.js");
  } catch {
    if (self.registration?.active) {
      // An update that can't load its script must not replace the worker that is there. The browser tries again later.
      self.addEventListener("install", event => event.waitUntil(Promise.reject(new Error("The site's worker did not load"))));
    }
    // A new registration still works when the upstream worker script is unavailable.
    startLegacyLauncher();
  }
}

// The original proxy is a fallback for a fresh launcher when its hosted script cannot load.
function startLegacyLauncher() {
  const own = new URL(location.href);
  // The bucket always owns /index.html. A bare /sw.js registration from an old
  // Soundboard page must let the launcher load so it can repair the registration.
  const bypass = new Set([own.pathname, "/index.html", own.searchParams.get("launcher")].filter(Boolean));
  const NULL_BODY = new Set([101, 103, 204, 205, 304]);
  const REDIRECTS = new Set([301, 302, 303, 307, 308]);
  // Headers that would force a CORS preflight on every request without changing the answer.
  const DROPPED = new Set(["upgrade-insecure-requests", "service-worker", "cache-control", "pragma"]);

  self.addEventListener("install", () => self.skipWaiting());
  self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

  // Krillion (src/krillion.ts) is served under KRILLION and normally installs its own worker to send its
  // root-relative requests (/_next/..., /api/...) back under that prefix. Here this worker already controls
  // the page, so Krillion's never installs, and this one does that job for requests from Krillion's frames.
  const KRILLION = "/games/krillion/play";
  const KRILLION_HOST = "krillion.io";
  const krillionClients = new Map();
  const underKrillion = path => path === KRILLION || path.startsWith(KRILLION + "/");

  async function fromKrillion(clientId) {
    if (!clientId) return false;
    if (!krillionClients.has(clientId)) {
      const client = await self.clients.get(clientId);
      if (!client) return false;
      if (krillionClients.size > 200) krillionClients.clear();
      krillionClients.set(clientId, underKrillion(new URL(client.url).pathname));
    }
    return krillionClients.get(clientId);
  }

  self.addEventListener("fetch", event => {
    const url = new URL(event.request.url);
    const sameOrigin = url.origin === location.origin;
    if (sameOrigin && bypass.has(url.pathname)) return;
    const maybeKrillion = Boolean(event.clientId) && event.request.mode !== "navigate"
      && (sameOrigin || url.hostname === KRILLION_HOST) && !(sameOrigin && underKrillion(url.pathname));
    if (!sameOrigin && !maybeKrillion) return;
    event.respondWith((async () => {
      if (maybeKrillion && await fromKrillion(event.clientId)) {
        return proxy(event.request, new URL(KRILLION + url.pathname + url.search, location.origin));
      }
      return sameOrigin ? proxy(event.request, url) : fetch(event.request);
    })());
  });

  function local(url) {
    return url.origin === UPSTREAM ? new URL(url.pathname + url.search + url.hash, location.origin) : url;
  }

  // The school filter blocks any *.ziona.dev page from loading in a tab or frame, but not fetches.
  // So a frame (or embed/object) must never be sent to one of those hosts. Files from the CDN are
  // fetched here and served as this origin's answer; anything else gets an explanation instead.
  const FETCHABLE_HOSTS = new Set(["cdn.ziona.dev"]);
  function isFrameLoad(request) {
    return request.mode === "navigate" || ["document", "iframe", "frame", "object", "embed"].includes(request.destination);
  }
  function isBlockedHost(url) {
    return url.origin !== location.origin && /(^|\.)ziona\.dev$/i.test(url.hostname);
  }

  async function inline(request, url) {
    if (!FETCHABLE_HOSTS.has(url.hostname)) return unavailable(url);
    const headers = new Headers();
    const range = request.headers.get("range");
    if (range) headers.set("range", range);
    let response;
    try {
      response = await fetch(url.href, { mode: "cors", credentials: "omit", headers, signal: request.signal });
    } catch (error) {
      return failure(request, error);
    }
    return passThrough(request, response);
  }

  function unavailable(url) {
    const host = url.hostname.replace(/[<&>"]/g, "");
    return new Response(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not available here</title>` +
      `<body style="font:1rem/1.5 system-ui,sans-serif;background:#0b0d11;color:#e6e6e6;display:grid;place-content:center;min-height:100dvh;margin:0;padding:0 16px;gap:.75rem">` +
      `<p style="margin:0">This page lives on ${host}, which can't be opened inside the launcher.</p>` +
      `<button onclick="history.back()" style="justify-self:start;padding:.55rem 1rem;font:inherit">Go back</button>`,
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
    );
  }

  function passThrough(request, response) {
    const out = new Headers(response.headers);
    // fetch() already decoded the body, so the encoded length would be wrong.
    if (out.has("content-encoding")) out.delete("content-length");
    out.delete("content-encoding");
    const empty = NULL_BODY.has(response.status) || request.method === "HEAD";
    return new Response(empty ? null : response.body, { status: response.status, statusText: response.statusText, headers: out });
  }

  // Only public game files can redirect to a CDN that refuses credentialed requests.
  // Pages, API calls and embedded apps must never silently switch to a guest session.
  function canRetryWithoutCookies(request, url) {
    return (request.method === "GET" || request.method === "HEAD") &&
      request.credentials !== "omit" && !request.headers.has("authorization") &&
      !request.signal.aborted && !isFrameLoad(request) &&
      /^\/games\/(?!roblox\/|catalog\/|krillion\/play\/).+\.[a-z0-9_]+$/i.test(url.pathname) &&
      !/\/api\/|\.html?$/i.test(url.pathname);
  }

  async function proxy(request, url) {
    const startup = request.mode === "navigate" && ["/", "/toolbar.html"].includes(url.pathname);
    const started = Date.now();
    const target = UPSTREAM + url.pathname + url.search;
    const headers = new Headers();
    for (const [key, value] of request.headers) {
      if (DROPPED.has(key)) continue;
      // The browser's own Accept is long enough to count as a custom header.
      if (key === "accept" && (request.mode === "navigate" || value.length > 128)) continue;
      headers.set(key, value);
    }
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    const init = {
      method: request.method,
      headers,
      body,
      mode: "cors",
      redirect: "follow",
      cache: request.cache === "only-if-cached" ? "default" : request.cache,
      signal: request.signal,
    };

    let response;
    try {
      response = await fetch(target, { ...init, credentials: request.credentials === "omit" ? "omit" : "include" });
    } catch (error) {
      if (!canRetryWithoutCookies(request, url)) {
        const page = failure(request, error);
        if (startup) {
          const kind = ["AbortError", "TimeoutError", "TypeError"].includes(error?.name) ? error.name : "network failure";
          const label = url.pathname === "/" ? "Home" : "Toolbar";
          page.headers.set("Server-Timing", `webgfa-startup;desc="${label} fetch: ${kind} before HTTP response, fetch ${Date.now() - started} ms, no saved copy, retry page"`);
        }
        return page;
      }
      try {
        response = await fetch(target, { ...init, credentials: "omit" });
      } catch (retryError) {
        return failure(request, retryError);
      }
    }

    if (startup && response.status >= 400) {
      const page = passThrough(request, response);
      const label = url.pathname === "/" ? "Home" : "Toolbar";
      const ray = response.headers.get("cf-ray");
      const suffix = /^[a-f0-9]{16,20}-[A-Z]{3}$/i.test(ray || "") ? ", CF-Ray " + ray : "";
      page.headers.set("Server-Timing", `webgfa-startup;desc="${label} fetch: upstream HTTP ${response.status}, fetch ${Date.now() - started} ms, network${suffix}"`);
      return page;
    }
    const location = response.headers.get("x-webgfa-location");
    if (location) {
      const next = local(new URL(location, target));
      if (isFrameLoad(request) && isBlockedHost(next)) return inline(request, next);
      const status = Number(response.headers.get("x-webgfa-status"));
      return Response.redirect(next.href, REDIRECTS.has(status) ? status : 302);
    }
    if (response.redirected && isFrameLoad(request)) {
      const next = local(new URL(response.url));
      // Already followed to a CDN file: serve what came back instead of moving the frame.
      if (isBlockedHost(next)) return FETCHABLE_HOSTS.has(next.hostname) ? passThrough(request, response) : unavailable(next);
      return Response.redirect(next.href, 302);
    }

    return passThrough(request, response);
  }

  function failure(request, error) {
    if (request.mode !== "navigate") return Response.error();
    const reason = "Launcher fetch failed before an HTTP response (" +
      (["AbortError", "TimeoutError", "TypeError"].includes(error?.name) ? error.name : "network error") + ").";
    return new Response(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Can't reach the site</title>` +
      `<body style="font:1rem/1.5 system-ui,sans-serif;background:#0b0d11;color:#e6e6e6;display:grid;place-content:center;min-height:100dvh;margin:0;gap:.75rem">` +
      `<p style="margin:0">The site didn't answer. Check your connection, then try again.</p>` +
      `<p style="margin:0;opacity:.6;font-size:.85rem">${reason}</p>` +
      `<button onclick="location.reload()" style="justify-self:start;padding:.55rem 1rem;font:inherit">Try again</button>`,
      { status: 502, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-WebGFA-Upstream-Unreachable": "1" } },
    );
  }
}
