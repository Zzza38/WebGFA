import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path, { basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";

// Game files are not in Git. This index pins every one of them to an object in the
// webgfa-cdn R2 bucket behind cdn.ziona.dev (scripts/games.mjs uploads them).
// Older objects live at their original paths. New objects have content-addressed,
// immutable URLs.
type Entry = [size: number, sha256: string, originalPath?: boolean];
const entries: Record<string, Entry> = JSON.parse(readFileSync(new URL("../game-assets.json", import.meta.url), "utf8"));

// Pages, scripts, styles and small data files must keep this site's URL. Relative
// imports, workers, Unity loaders and the S3 launcher's service worker all resolve
// against it, and pages get WebGFA's tags injected. The server copies these from the
// CDN into a content-addressed cache and serves them itself. Everything else redirects.
const pageFile = /\.(?:html?|m?js|cjs|css)$/i;
const smallTextFile = /\.(?:json|svg|xml|webmanifest|txt|map|atlas|fnt|glsl|frag|vert)$/i;
const SMALL_TEXT_LIMIT = 1 << 20;
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
export const gameCacheRoot = path.resolve(process.env.WEBGFA_GAME_CACHE || path.join(projectRoot, ".game-cache"));
let gameCdn = (process.env.WEBGFA_GAME_CDN || "https://cdn.ziona.dev").replace(/\/+$/, "");
const downloads = new Map<string, Promise<string>>();
const scopes = new Map<string, string[]>();
for (const key of Object.keys(entries)) {
  const family = key.split("/", 1)[0];
  if (!scopes.has(family)) scopes.set(family, []);
  scopes.get(family)!.push("/games/" + key);
}

export function gameAssetsIn(scope: string) {
  return (scopes.get(scope.split("/")[2]) ?? []).filter(name => name.startsWith(scope));
}

export function gameAsset(name: string) {
  if (!name.startsWith("/games/")) return;
  const key = name.slice(7);
  if (!Object.hasOwn(entries, key)) return;
  const [size, sha256, originalPath] = entries[key];
  const object = originalPath ? key : "assets/" + sha256 + "/" + basename(key);
  const proxied = pageFile.test(key) || (smallTextFile.test(key) && size <= SMALL_TEXT_LIMIT);
  return { size, sha256, object, proxied };
}

function objectUrl(object: string) {
  return gameCdn + "/games/" + object.split("/").map(encodeURIComponent).join("/");
}

// These games came with a service worker of their own that took their folder from the site's worker. The Wordle one
// kept every answer for good, account included, and deleted the site's saved games when they started.
// Their files are no longer in game-assets.json. A browser that still has one gets a worker that removes itself and
// its caches (the names given here). The game's own saves are in localStorage and stay.
const retiredWorkers = new Map([
  ["/games/standalone/wordle/sw.js", ["wordle+-v1.2.3", "defs"]],
  ["/games/vendor-weblfg/wordle-unlimited/sw.js", ["wordle+-v1.2.3", "defs"]],
]);

function cleanupWorker(cacheNames: string[]) {
  return `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(
  Promise.all(${JSON.stringify(cacheNames)}.map(name => caches.delete(name))).then(() => self.registration.unregister())));
`;
}

const unchangedPages = new Set<string>();

// The file to serve for a stored page: itself, or a copy next to it without the code that removes the site's worker.
async function fixedPage(name: string, file: string) {
  if (unchangedPages.has(name)) return file;
  const stored = await readFile(file, "latin1");
  // Slime.io and TileTopia look up the worker two folders above them, which is this site's, then remove it and every
  // cache. They do nothing when there is no worker.
  let page = stored.replaceAll('navigator.serviceWorker.getRegistration("../..")', "null");
  if (retiredWorkers.has(path.posix.join(path.posix.dirname(name), "sw.js"))) {
    page = page.replace(/navigator\.serviceWorker\.register\("(?:\.\/)?sw\.js"\)/g, "Promise.resolve({})");
  }
  if (page === stored) {
    unchangedPages.add(name);
    return file;
  }
  const bytes = Buffer.from(page, "latin1");
  const copy = path.join(path.dirname(file), createHash("sha256").update(bytes).digest("hex").slice(0, 10) + "-" + basename(file));
  if ((await stat(copy).catch(() => undefined))?.size !== bytes.length) await writeWhole(copy, bytes);
  return copy;
}

async function writeWhole(file: string, body: Buffer) {
  const temp = `${file}.${randomUUID()}.part`;
  try {
    await writeFile(temp, body);
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

/** The local file to serve for a game's page, script or small data file. */
export async function gameFile(name: string): Promise<string | undefined> {
  const file = await storedFile(name);
  return file && /\.html?$/i.test(name) ? fixedPage(name, file) : file;
}

// Returns a verified local copy of a game file, downloading it from the CDN once.
// The cache is keyed by content hash, so releases can share it and it never goes stale.
async function storedFile(name: string): Promise<string | undefined> {
  const entry = gameAsset(name);
  if (!entry) return;
  const file = path.join(gameCacheRoot, entry.sha256, basename(name));
  const info = await stat(file).catch(() => undefined);
  if (info?.size === entry.size) return file;
  let pending = downloads.get(file);
  if (!pending) {
    pending = (async () => {
      // Cloudflare rewrites pages on the way out (it swaps http links and hides email
      // addresses) unless the object says no-transform, and it keeps the headers an
      // object had when an edge first cached it. A copy cached before the upload set
      // that header stays rewritten, so ask again under a URL no edge has cached.
      let body: Buffer | undefined;
      for (const query of ["", "?fresh=" + entry.sha256]) {
        const response = await fetch(objectUrl(entry.object) + query, { redirect: "error", signal: AbortSignal.timeout(60_000) });
        if (!response.ok) throw new Error(`CDN answered ${response.status} for ${name}`);
        body = Buffer.from(await response.arrayBuffer());
        if (body.length === entry.size && createHash("sha256").update(body).digest("base64url") === entry.sha256) break;
        body = undefined;
      }
      if (!body) throw new Error("CDN copy does not match game-assets.json: " + name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeWhole(file, body);
      return file;
    })().finally(() => downloads.delete(file));
    downloads.set(file, pending);
  }
  return pending;
}

export interface GameAssetOptions {
  // Serve files that exist in this local static/games tree before the CDN copy, so edits
  // show up before `pnpm games push`. Only for development.
  localGames?: string;
  // Says whether the site's page handler answers this URL path. It skips
  // .htm pages and pages with a second dot in the file name.
  // Without this, every .html page is left to it.
  servesPage?: (pathname: string) => boolean;
  // How long the CDN may take to start answering a file streamed through the server.
  headerTimeoutMs?: number;
}

export function registerGameAssets(app: FastifyInstance, cdn: string, options: GameAssetOptions = {}) {
  gameCdn = cdn.replace(/\/+$/, "");
  app.addHook("onRequest", async (request, reply) => {
    if (!["GET", "HEAD"].includes(request.method) || !request.url.startsWith("/games/")) return;
    let name: string;
    try {
      // Some games ask for "js//main.min.js". The static file server read that as one slash.
      name = decodeURIComponent(request.url.split("?")[0]).replace(/\/{2,}/g, "/");
    } catch {
      return;
    }
    const oldCaches = retiredWorkers.get(name);
    if (oldCaches) return reply.type("text/javascript; charset=utf-8").header("Cache-Control", "no-store").send(cleanupWorker(oldCaches));
    const entry = gameAsset(name);
    if (!entry) return;
    if (options.localGames && existsSync(path.join(options.localGames, name.slice(7)))) return;
    if (entry.proxied) {
      // Pages go through handleMainRequest, which reads them with gameFile() and adds
      // WebGFA's tags. It doesn't take every page path, so the rest are served
      // as stored, the way the static file server did when games were on disk.
      const pathname = request.url.split("?")[0];
      if (/\.html?$/i.test(name) && (options.servesPage?.(pathname) ?? /\.html$/i.test(name))) return;
      let file: string | undefined;
      try {
        file = await gameFile(name);
      } catch (error) {
        request.log.warn({ err: error, name }, "Couldn't fetch a game file from the CDN");
        return reply.code(502).header("Cache-Control", "no-store").send("Game file unavailable.");
      }
      if (file) return reply.sendFile(path.relative(gameCacheRoot, file), gameCacheRoot);
      return;
    }
    const url = objectUrl(entry.object);
    const mode = request.headers["sec-fetch-mode"];
    reply.header("Vary", "Sec-Fetch-Mode");
    if (mode !== "no-cors" && mode !== "same-origin") {
      // Cloudflare ignores Vary: Sec-Fetch-Mode. A cached redirect would also
      // redirect no-cors images and taint canvases. Only cache the bytes.
      return reply.header("Cache-Control", "private, no-store").redirect(url, 302);
    }

    // An image loaded without CORS would taint WebGL canvases after a redirect.
    // Stream these requests from the CDN without a local file or a disk cache.
    const controller = new AbortController();
    reply.raw.once("close", () => {
      if (reply.raw.writableEnded) return;
      // A canceled media request resolves Fastify's reply without marking it sent.
      // Stop the remaining hooks and static handler from replying on the closed socket.
      reply.hijack();
      controller.abort();
    });
    const headers: Record<string, string> = { "accept-encoding": "identity" };
    if (request.headers.range) headers.range = request.headers.range;
    // A browser that already has the file sends its ETag, and the CDN then answers 304 without the bytes.
    const known = request.headers["if-none-match"];
    if (known) headers["if-none-match"] = known;
    // Only for the wait until the CDN answers. A long download on a slow connection must not be cut off.
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), options.headerTimeoutMs ?? 120_000);
    try {
      const response = await fetch(url, {
        method: request.method, headers, redirect: "error",
        signal: AbortSignal.any([controller.signal, late.signal]),
      }).finally(() => clearTimeout(timer));
      if (!response.ok && response.status !== 304 && response.status !== 416) {
        await response.body?.cancel();
        return reply.code(502).send("Game file unavailable.");
      }
      for (const header of ["content-type", "content-range", "accept-ranges", "etag", "last-modified"]) {
        const value = response.headers.get(header);
        if (value) reply.header(header, value);
      }
      const length = response.headers.get("content-length");
      if (length && !response.headers.has("content-encoding")) reply.header("content-length", length);
      reply.code(response.status).header("Cache-Control", "public, max-age=300").header("X-WebGFA-Offline", "asset");
      return response.body ? reply.send(response.body) : reply.send();
    } catch {
      if (controller.signal.aborted) return;
      return reply.code(502).send("Game file unavailable.");
    }
  });
}
