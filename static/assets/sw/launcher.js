(() => {
  // Serves WebGFA on this bucket's origin. Every request for a path here (except the launcher and this file)
  // is fetched from the site and handed back as if this origin had served it, so frames, links, workers and
  // relative URLs all stay on this origin and the browser never loads a page from the site itself.
  // The server side lives in src/launcher.ts.
  const UPSTREAM = "https://webgfa.ziona.dev";
  const own = new URL(location.href);
  // The bucket always owns /index.html. A bare /sw.js registration from an old
  // Soundboard page must let the launcher load so it can repair the registration.
  const bypass = new Set([own.pathname, "/index.html", own.searchParams.get("launcher")].filter(Boolean));
  const NULL_BODY = new Set([101, 103, 204, 205, 304]);
  const REDIRECTS = new Set([301, 302, 303, 307, 308]);
  // Headers that would force a CORS preflight on every request without changing the answer.
  const DROPPED = new Set(["upgrade-insecure-requests", "service-worker", "cache-control", "pragma"]);

  let offline;
  try {
    importScripts(UPSTREAM + "/assets/sw/offline.js");
    offline = self.webgfaOffline.launcher(UPSTREAM, (request, asset, deadline) => {
      const url = new URL(request.url);
      if (url.origin === self.location.origin) return proxy(request, url, asset, deadline);
      if (!asset) return fetch(request);
      return fetch(new Request(request, { mode: "cors", credentials: "omit" }));
    });
  } catch {
    // An update without the offline module must not replace a worker that has it. When this install fails, the working
    // one stays and the browser tries again on a later visit.
    self.addEventListener("install", event => self.registration?.active
      ? event.waitUntil(Promise.reject(new Error("The offline module did not load"))) : self.skipWaiting());
    self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
  }

  // Krillion and Unkrillion (src/proxied-game.ts) are served under a prefix each, and normally install their own
  // worker to send the app's root-relative requests (/_next/..., /assets/..., /api/...) back under that prefix.
  // Here this worker already controls the page, so theirs never installs, and this one does that job for
  // requests from their frames.
  const PROXIED_GAMES = [
    { prefix: "/games/krillion/play", host: "krillion.io" },
    { prefix: "/games/unkrillion/play", host: "unkrillion.io" },
  ];
  const proxiedClients = new Map();
  const proxiedGameAt = path => PROXIED_GAMES.find(game => path === game.prefix || path.startsWith(game.prefix + "/"));

  async function proxiedGameOf(clientId) {
    if (!clientId) return undefined;
    if (!proxiedClients.has(clientId)) {
      const client = await self.clients.get(clientId);
      if (!client) return undefined;
      if (proxiedClients.size > 200) proxiedClients.clear();
      proxiedClients.set(clientId, proxiedGameAt(new URL(client.url).pathname));
    }
    return proxiedClients.get(clientId);
  }

  self.addEventListener("fetch", event => {
    const url = new URL(event.request.url);
    const sameOrigin = url.origin === location.origin;
    if (sameOrigin && bypass.has(url.pathname)) return;
    // The bucket address typed without /index.html is a tab asking for the launcher, not the site's home page.
    // The home page inside the launcher is a frame ("iframe"), so it never takes this path.
    if (sameOrigin && url.pathname === "/" && event.request.mode === "navigate" && event.request.destination === "document") {
      event.respondWith(Response.redirect(new URL("/index.html", location.origin).href, 302));
      return;
    }
    const maybeProxied = Boolean(event.clientId) && event.request.mode !== "navigate"
      && (sameOrigin || PROXIED_GAMES.some(game => game.host === url.hostname)) && !(sameOrigin && proxiedGameAt(url.pathname));
    const canCache = offline?.eligible(event.request);
    if (!sameOrigin && !maybeProxied && !canCache) return;
    event.respondWith((async () => {
      const game = maybeProxied ? await proxiedGameOf(event.clientId) : undefined;
      if (game && (sameOrigin || game.host === url.hostname)) {
        return proxy(event.request, new URL(game.prefix + url.pathname + url.search, location.origin));
      }
      if (canCache) return offline.respond(event);
      const response = await (sameOrigin ? proxy(event.request) : fetch(event.request));
      if (sameOrigin) self.webgfaDeliveries?.record(event.request.url, "network", response);
      return response;
    })());
  });

  function local(url) {
    return url.origin === UPSTREAM ? new URL(url.pathname + url.search + url.hash, location.origin) : url;
  }

  // The school filter blocks any *.ziona.dev page from loading in a tab or frame, but not fetches.
  // So a frame (or embed/object) must never be sent to one of those hosts. Files from the CDN are
  // fetched here and served as this origin's answer; anything else gets an explanation instead.
  const FETCHABLE_HOSTS = new Set(["cdn.ziona.dev"]);
  const BUNDLE_HOSTS = new Set(["cdn.ziona.dev", "fastly.jsdelivr.net", "gcore.jsdelivr.net", "cdn.jsdelivr.net", "rawcdn.githack.com"]);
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

  function passThrough(request, response, publicBundle = false) {
    const out = new Headers(response.headers);
    // Where this worker got it, for the debug menu's Network tab (the built response has no URL of its own).
    try { out.set("X-WebGFA-Delivery", BUNDLE_HOSTS.has(new URL(response.url).hostname) ? "cdn" : "server"); } catch { /* no URL */ }
    // fetch() already decoded the body, so the encoded length would be wrong.
    if (out.has("content-encoding")) out.delete("content-length");
    out.delete("content-encoding");
    if (publicBundle) out.set("X-WebGFA-Offline", "asset");
    const empty = NULL_BODY.has(response.status) || request.method === "HEAD";
    return new Response(empty ? null : response.body, { status: response.status, statusText: response.statusText, headers: out });
  }

  // Only public game files can redirect to a CDN that refuses credentialed requests.
  // Pages, API calls and embedded apps must never silently switch to a guest session.
  function canRetryWithoutCookies(request, url) {
    return (request.method === "GET" || request.method === "HEAD") &&
      request.credentials !== "omit" && !request.headers.has("authorization") &&
      !request.signal.aborted && !isFrameLoad(request) &&
      /^\/games\/(?!roblox\/|catalog\/|(?:un)?krillion\/play\/).+\.[a-z0-9_]+$/i.test(url.pathname) &&
      !/\/api\/|\.html?$/i.test(url.pathname);
  }

  async function proxy(request, url = new URL(request.url), asset = false, deadline) {
    // When the offline module failed to load, still distinguish a gateway response
    // from a browser fetch error in the launcher's local report.
    const startup = !offline && request.mode === "navigate" && ["/", "/toolbar.html"].includes(url.pathname);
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
      signal: deadline ? AbortSignal.any([request.signal, deadline]) : request.signal,
    };

    let response;
    try {
      response = await fetch(target, { ...init, credentials: request.credentials === "omit" ? "omit" : "include" });
    } catch (error) {
      // The startup handler records fetch failures separately from HTTP responses.
      if (deadline) throw deadline.aborted ? deadline.reason : error;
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
      if (asset && BUNDLE_HOSTS.has(next.hostname) && url.pathname.startsWith("/games/")) {
        // Fetch the final game bytes without moving the game to the CDN origin.
        try {
          const headers = new Headers();
          const range = request.headers.get("range");
          if (range) headers.set("range", range);
          const final = await fetch(next, { mode: "cors", credentials: "omit", headers, signal: request.signal });
          return passThrough(request, final, BUNDLE_HOSTS.has(new URL(final.url).hostname));
        } catch { /* Let the browser follow the original redirect if the mirror has no CORS. */ }
      }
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

    return passThrough(request, response, Boolean(asset && response.url && /^\/games\/bundle-files\//.test(url.pathname) &&
      BUNDLE_HOSTS.has(new URL(response.url).hostname)));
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
})();
