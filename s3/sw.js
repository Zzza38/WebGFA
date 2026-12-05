// Serves WebGFA on this bucket's origin. Every request for a path here (except the launcher and this file)
// is fetched from the site and handed back as if this origin had served it, so frames, links, workers and
// relative URLs all stay on this origin and the browser never loads a page from the site itself.
// The server side lives in src/launcher.ts.
const UPSTREAM = "https://webgfa.ziona.dev";
const own = new URL(location.href);
const bypass = new Set([own.pathname, own.searchParams.get("launcher")].filter(Boolean));
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
// Headers that would force a CORS preflight on every request without changing the answer.
const DROPPED = new Set(["upgrade-insecure-requests", "service-worker", "cache-control", "pragma"]);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (url.origin !== location.origin || bypass.has(url.pathname)) return;
  event.respondWith(proxy(event.request, url));
});

function local(url) {
  return url.origin === UPSTREAM ? new URL(url.pathname + url.search + url.hash, location.origin) : url;
}

async function proxy(request, url) {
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
    response = await fetch(target, { ...init, credentials: "include" });
  } catch (error) {
    // A redirect cached by Cloudflare can still point at a CDN that won't accept credentials.
    if (body !== undefined) return failure(request, error);
    try {
      response = await fetch(target, { ...init, credentials: "omit" });
    } catch (retryError) {
      return failure(request, retryError);
    }
  }

  const location = response.headers.get("x-webgfa-location");
  if (location) {
    const status = Number(response.headers.get("x-webgfa-status"));
    return Response.redirect(local(new URL(location, target)).href, REDIRECTS.has(status) ? status : 302);
  }
  if (response.redirected && request.mode === "navigate") {
    return Response.redirect(local(new URL(response.url)).href, 302);
  }

  const out = new Headers(response.headers);
  // fetch() already decoded the body, so the encoded length would be wrong.
  if (out.has("content-encoding")) out.delete("content-length");
  out.delete("content-encoding");
  const empty = NULL_BODY.has(response.status) || request.method === "HEAD";
  return new Response(empty ? null : response.body, { status: response.status, statusText: response.statusText, headers: out });
}

function failure(request, error) {
  if (request.mode !== "navigate") return Response.error();
  const reason = String(error?.message || error).replace(/[<&>]/g, "");
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Can't reach the site</title>` +
    `<body style="font:1rem/1.5 system-ui,sans-serif;background:#0b0d11;color:#e6e6e6;display:grid;place-content:center;min-height:100dvh;margin:0;gap:.75rem">` +
    `<p style="margin:0">The site didn't answer. Check your connection, then try again.</p>` +
    `<p style="margin:0;opacity:.6;font-size:.85rem">${reason}</p>` +
    `<button onclick="location.reload()" style="justify-self:start;padding:.55rem 1rem;font:inherit">Try again</button>`,
    { status: 502, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}
