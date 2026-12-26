import { gameAsset, gameAssetsIn } from "./game-assets.js";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { toolsPayload } from "./api.js";
import { gamesFor, gamesPayload } from "./catalog.js";

const ORIGIN = "https://offline.invalid";
const CATALOG = "/assets/json/public-catalog.json";
const PAGE = "/offline-page.html";
const JSON_TYPE = "application/json; charset=utf-8";
const imported = new Set(["downloaded", "vendor-gn", "vendor-weblfg", "recovered-gn", "recovered-lfg", "standalone"]);
const shellFiles = new Set(["/main.js", "/home-feed.js", "/style.css", "/favicon.ico", "/changeLog/releases.json"]);
const requireFromStatic = createRequire(createRequire(import.meta.url).resolve("@fastify/static"));
const { mime, isUtf8MimeType } = requireFromStatic("@fastify/send") as {
  mime: { getType(file: string): string | null; default_type: string };
  isUtf8MimeType(type: string): boolean;
};

function publicPath(value: string) {
  if (!value.startsWith("/") || value.startsWith("//") || /[\\#]/.test(value)) return;
  try {
    const raw = value.split("?")[0];
    const segments = raw.split("/").map(decodeURIComponent);
    if (segments.some(segment => /[\/\\\x00-\x1f]/.test(segment) || segment.startsWith("."))) return;
    const url = new URL(value, ORIGIN);
    return { url, name: segments.join("/") };
  } catch {
    return;
  }
}

function gamePath(name: string) {
  return name.startsWith("/games/") &&
    !/^\/games\/(?:roblox|catalog)(?:\/|$)|^\/games\/(?:un)?krillion\/play(?:\/|$)/i.test(name);
}

export function isOfflineAsset(requestUrl: string) {
  const parsed = publicPath(requestUrl);
  if (!parsed || /\.(?:html?|php|part|localizing)$/i.test(parsed.name)) return false;
  const { name } = parsed;
  return shellFiles.has(name) || /^\/assets\/(?:js|css|json|media|fonts|icons)\/.+\.[^/.]+$/i.test(name) ||
    (gamePath(name) && (/\.[a-z\d]+$/i.test(name) || /^\/games\/bundle-files\/.+\/[^/]+$/.test(name)));
}

/** The part of a file's checksum that goes in its URL. Hex, because the offline worker and the debug report only take [a-z0-9]. */
export function stampOf(sha256: string) {
  return Buffer.from(sha256, "base64url").toString("hex").slice(0, 10);
}

// The first script of each pair loads the second file under its own stamp, so a change to either gives both a new one.
const loadedTogether = [
  ["/assets/js/message-toasts.js", "/assets/css/messages.css"],
  ["/assets/js/about-blank-navigation.js", "/assets/js/announcements.js"],
];
const siteFiles = new Map<string, { mtime: number; size: number; sha256: string }>();

/** A site file's checksum, for its ETag. Every deploy gives all files a new modification time, changed or not. */
export function siteFileHash(root: string, name: string) {
  const file = path.join(root, name);
  const { mtimeMs: mtime, size } = statSync(file);
  let known = siteFiles.get(file);
  if (known?.mtime !== mtime || known.size !== size) {
    known = { mtime, size, sha256: createHash("sha256").update(readFileSync(file)).digest("base64url") };
    siteFiles.set(file, known);
  }
  return known.sha256;
}

/** The ?v= of a site file. Throws when there is no such file. */
export function siteStamp(root: string, name: string) {
  const pair = loadedTogether.find(files => files.includes(name));
  if (!pair) return stampOf(siteFileHash(root, name));
  return stampOf(createHash("sha256").update(pair.map(file => siteFileHash(root, file)).join()).digest("base64url"));
}

function canonical(name: string) {
  return name.split("/").map(encodeURIComponent).join("/");
}

// Two bundles hold several games, each in a folder of its own. Saving one of those games must not save the rest.
const sharedBundles = new Map<string, Set<string>>();
let sharedFrom: Record<string, string> | undefined;
function hasOwnFolder(bundle: string, folder: string) {
  const games = gamesFor(false);
  if (games !== sharedFrom) {
    sharedBundles.clear();
    for (const route of Object.values(games)) {
      const match = /^\/games\/bundle-files\/([0-9a-f]{20})\/([^/?#]+)\//.exec(route);
      if (!match) continue;
      if (!sharedBundles.has(match[1])) sharedBundles.set(match[1], new Set());
      sharedBundles.get(match[1])!.add(decodeURIComponent(match[2]));
    }
    sharedFrom = games;
  }
  const folders = sharedBundles.get(bundle);
  return folders !== undefined && folders.size > 1 && folders.has(folder);
}

function gameScope(name: string) {
  if (!gamePath(name)) return;
  const [, , family, title, subgame] = name.split("/");
  if (!family) return;
  if (family === "bundle-files") {
    if (!/^[0-9a-f]{20}$/.test(title || "") || title === "libraries") return;
    return `/games/${family}/${title}/${subgame && hasOwnFolder(title, subgame) ? subgame + "/" : ""}`;
  }
  if (imported.has(family)) {
    const subfolder = family === "standalone" && ["flash", "emu"].includes(title);
    if (!title || (subfolder && !subgame)) return;
    return `/games/${family}/${title}/${subfolder ? subgame + "/" : ""}`;
  }
  return `/games/${family}/`;
}

type Digest = { sha256: string; size: number; type: string };
// A file from game-assets.json comes with its checksum, so the worker doesn't have to ask for it.
type ManifestFile = { path: string; size: number; page?: true; sha256?: string; type?: string };
type OfflinePageRenderer = (name: string, request: FastifyRequest, reply: FastifyReply, game?: string) => void;

function gameAssetType(name: string, asset: NonNullable<ReturnType<typeof gameAsset>>) {
  const type = mime.getType(name) || mime.default_type;
  // Proxied files are served from this site like local files were, with a charset.
  return type + (asset.proxied && isUtf8MimeType(type) ? "; charset=utf-8" : "");
}

function catalog() {
  return `{"games":${gamesPayload(false).json},"tools":${toolsPayload(false).json}}`;
}

function htmlName(name: string) {
  if (name === "/") return "/index.html";
  if (name.endsWith("/")) return name + "index.html";
  return /\.[a-z\d]+$/i.test(name) ? name : name + "/index.html";
}

function comparableUrl(value: string) {
  const parsed = publicPath(value);
  if (parsed) return htmlName(parsed.name) + parsed.url.search;
}

export function registerOffline(fastify: FastifyInstance, staticRoot: string, renderPage: OfflinePageRenderer) {
  const hashes = new Map<string, { mtime: number; size: number; result: Promise<{ sha256: string; md5: string }> }>();
  const remoteChecks = new Map<string, { expires: number; result: Promise<string | undefined> }>();
  const manifests = new Map<string, { expires: number; result: Promise<{ files: ManifestFile[]; complete: boolean }> }>();
  const waitingReads: (() => void)[] = [];
  let hashReaders = 0;
  let catalogDigest: { body: string; hash: Digest } | undefined;

  async function scopeRoot(name: string) {
    // These top-level game directories are deployment symlinks. Refuse links out of each tree.
    const linked = /^\/games\/(?:bundle-files|downloaded|standalone|recovered-gn|recovered-lfg|vendor-gn|vendor-weblfg)(?=\/)/.exec(name);
    return realpath(linked ? path.join(staticRoot, linked[0]) : staticRoot);
  }

  async function publicFile(name: string) {
    const file = path.join(staticRoot, name);
    try {
      const [actual, root, info] = await Promise.all([realpath(file), scopeRoot(name), stat(file)]);
      if (info.isFile() && actual.startsWith(root + path.sep)) return { actual, info };
    } catch { /* The file can be removed while the catalog is open. */ }
  }

  function localHash(file: string, mtime: number, size: number) {
    const cached = hashes.get(file);
    if (cached?.mtime === mtime && cached.size === size) return cached.result;
    if (hashes.size >= 40_000) hashes.delete(hashes.keys().next().value!);
    const result = (async () => {
      // Several browsers can warm games together. Limit disk reads across requests too.
      if (hashReaders >= 8) await new Promise<void>(resolve => waitingReads.push(resolve));
      else hashReaders++;
      try {
        const sha256 = createHash("sha256");
        const md5 = createHash("md5");
        for await (const chunk of createReadStream(file)) {
          sha256.update(chunk);
          md5.update(chunk);
        }
        const after = await stat(file);
        if (after.mtimeMs !== mtime || after.size !== size) throw new Error("File changed during hashing");
        return { sha256: sha256.digest("base64url"), md5: md5.digest("hex") };
      } finally {
        const next = waitingReads.shift();
        if (next) next();
        else hashReaders--;
      }
    })().catch(error => {
      if (hashes.get(file)?.result === result) hashes.delete(file);
      throw error;
    });
    hashes.set(file, { mtime, size, result });
    return result;
  }

  function remoteType(name: string, size: number, md5: string) {
    const key = name + ":" + md5;
    const cached = remoteChecks.get(key);
    if (cached && cached.expires > Date.now()) return cached.result;
    if (remoteChecks.size >= 30_000) remoteChecks.delete(remoteChecks.keys().next().value!);
    const result = (async () => {
      // Use the same mirror selection as the real request. A weak or multipart ETag
      // cannot prove that the browser will receive our local copy.
      const answer = await fastify.inject({ method: "HEAD", url: canonical(name) });
      const location = answer.headers.location;
      if (answer.statusCode === 200 && !answer.headers["set-cookie"]) {
        return String(answer.headers["content-type"] || "application/octet-stream");
      }
      if (answer.statusCode !== 302 || typeof location !== "string") return;
      const url = new URL(location);
      const cdn = new URL(process.env.WEBGFA_GAME_CDN || "https://cdn.ziona.dev");
      if (url.origin !== cdn.origin) return;
      const response = await fetch(url, { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(4500) });
      const length = response.headers.get("content-length");
      if (response.ok && !response.headers.has("set-cookie") && !response.headers.has("content-encoding") &&
          length !== null && Number(length) === size && response.headers.get("etag") === `"${md5}"`) {
        return response.headers.get("content-type") || "application/octet-stream";
      }
    })().catch(() => undefined);
    remoteChecks.set(key, { expires: Date.now() + 5 * 60_000, result });
    return result;
  }

  async function digest(value: string): Promise<Digest | undefined> {
    const requested = publicPath(value);
    if (!requested || !isOfflineAsset(value)) return;
    const { name, url } = requested;
    const version = url.searchParams.get("v");
    if (url.search && (version === null || url.searchParams.size !== 1)) return;
    if (name === CATALOG) {
      if (version !== null) return;
      const body = catalog();
      if (catalogDigest?.body !== body) {
        catalogDigest = { body, hash: {
          sha256: createHash("sha256").update(body).digest("base64url"), size: Buffer.byteLength(body), type: JSON_TYPE,
        } };
      }
      return catalogDigest.hash;
    }
    const asset = gameAsset(name);
    if (asset) return { size: asset.size, sha256: asset.sha256, type: gameAssetType(name, asset) };
    const file = await publicFile(name);
    if (!file) return;
    if (version !== null && version !== siteStamp(staticRoot, name)) return;
    const size = file.info.size;
    const { sha256, md5 } = await localHash(file.actual, file.info.mtimeMs, size);
    const mayRedirect = /^\/games\/bundle-files\/(?:libraries\/)?[0-9a-f]{20}\//.test(name) && !/\.(?:m?js|css)$/i.test(name);
    const mimeType = mime.getType(name) || mime.default_type;
    const type = mayRedirect ? await remoteType(name, size, md5)
      : mimeType + (isUtf8MimeType(mimeType) ? "; charset=utf-8" : "");
    if (type) return { sha256, size, type };
  }

  async function gameManifest(scope: string, query: URLSearchParams) {
    const files: ManifestFile[] = [];
    const limit = 12_000;
    async function add(name: string) {
      if (files.length >= limit || /\.(?:part|localizing)$/i.test(name)) return;
      const asset = gameAsset(name);
      if (asset) {
        files.push({ path: canonical(name), size: asset.size,
          ...(/\.html?$/i.test(name) ? { page: true } : { sha256: asset.sha256, type: gameAssetType(name, asset) }) });
        return;
      }
      const file = await publicFile(name);
      if (!file) return;
      files.push({ path: canonical(name), size: file.info.size, ...(/\.html?$/i.test(name) ? { page: true } : {}) });
    }
    async function walk(dir: string) {
      try {
        const items = await readdir(path.join(staticRoot, dir), { withFileTypes: true });
        for (const item of items) {
          if (files.length >= limit) return;
          if (item.name.startsWith(".")) continue;
          if (item.isDirectory()) await walk(dir + item.name + "/");
          if (item.isFile() && !gameAsset(dir + item.name)) await add(dir + item.name);
        }
      } catch { /* The game can be removed while the catalog is open. */ }
    }
    if (scope === "/games/flash/") {
      const game = query.get("game") || "";
      for (const name of ["offline-apis.js", "ruffle.js", "core.ruffle.d9a367f2b7315b310a38.js", "430c0e82081d66aa9b53.wasm"]) {
        await add(scope + name);
      }
      if (/^[\w-]+$/.test(game)) {
        await add(scope + "images/" + game + ".png");
        await add(scope + "files/" + game + ".swf");
      }
      if (game === "bloons-td-5") {
        const dir = "/games/standalone/flash/ruffle/";
        await walk(dir);
        for (const name of gameAssetsIn(dir)) await add(name);
      }
    } else if (scope === "/games/99v-games/") {
      // This wrapper opens one title from its JSON catalog. The iframe's requests
      // fill the rest lazily, so opening one game never downloads the ROM library.
      await add(scope + "json/gs.json");
      await add(scope + "js/main.js");
    } else {
      await walk(scope);
      for (const name of gameAssetsIn(scope)) await add(name);
    }
    return { files, complete: files.length < limit };
  }

  fastify.get<{ Querystring: { u?: string | string[] } }>("/api/content-hashes", async (request, reply) => {
    const raw = request.query.u;
    const paths = [...new Set(typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [])];
    if (paths.length > 200 || paths.some(value => typeof value !== "string" || value.length > 2048)) {
      return reply.code(400).send({ error: "Use up to 200 site paths." });
    }
    const result: Record<string, Digest> = Object.create(null);
    // Bound concurrent disk reads and mirror probes even for a full batch.
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(paths.length, 6) }, async () => {
      while (index < paths.length) {
        const url = paths[index++];
        const hash = await digest(url).catch(() => undefined);
        if (hash) result[url] = hash;
      }
    }));
    return reply.header("Cache-Control", "public, max-age=60").send(result);
  });

  fastify.get<{ Querystring: { path?: string } }>("/api/content-hashes/game", async (request, reply) => {
    const value = request.query.path;
    const parsed = typeof value === "string" && value.length <= 2048 ? publicPath(value) : undefined;
    const scope = parsed && gameScope(parsed.name);
    if (!parsed || !scope) return reply.code(404).send({ error: "Game not found." });
    const key = scope === "/games/flash/" ? scope + parsed.url.search : scope;
    let manifest = manifests.get(key);
    if (!manifest || manifest.expires <= Date.now()) {
      if (manifests.size >= 48) manifests.delete(manifests.keys().next().value!);
      manifest = { expires: Date.now() + 3 * 60_000, result: gameManifest(scope, parsed.url.searchParams) };
      manifests.set(key, manifest);
    }
    return { game: canonical(scope), ...await manifest.result };
  });

  fastify.get(CATALOG, async (_request, reply) =>
    reply.header("Cache-Control", "public, max-age=60").header("X-WebGFA-Offline", "asset").type(JSON_TYPE).send(catalog()));

  fastify.get<{ Querystring: { path?: string } }>(PAGE, async (request, reply) => {
    const value = request.query.path;
    const parsed = typeof value === "string" && value.length <= 2048 ? publicPath(value) : undefined;
    if (!parsed) return reply.code(404).send();
    const name = htmlName(parsed.name);
    const scope = gameScope(name);
    if (name !== "/index.html" && name !== "/toolbar.html" && !scope) return reply.code(404).send();
    if (!/\.html?$/i.test(name) || (!gameAsset(name) && !await publicFile(name))) return reply.code(404).send();
    const key = name + parsed.url.search;
    const game = scope && Object.entries(gamesFor(false)).find(([, url]) => comparableUrl(url) === key)?.[0];
    return renderPage(canonical(name), request, reply, game || undefined);
  });

  fastify.get("/sw.js", async (_request, reply) =>
    reply.header("Cache-Control", "no-cache").header("Service-Worker-Allowed", "/").sendFile("sw.js"));
}
