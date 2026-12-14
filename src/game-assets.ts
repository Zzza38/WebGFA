import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { FastifyInstance } from "fastify";

// The index contains only public files verified against R2. Older objects live at
// their original paths. New objects have content-addressed, immutable URLs.
type Entry = [size: number, sha256: string, originalPath?: boolean];
const entries: Record<string, Entry> = JSON.parse(readFileSync(new URL("../game-assets.json", import.meta.url), "utf8"));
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
  return { size, sha256, object };
}

export function registerGameAssets(app: FastifyInstance, cdn: string) {
  app.addHook("onRequest", async (request, reply) => {
    if (!["GET", "HEAD"].includes(request.method) || !request.url.startsWith("/games/")) return;
    let name: string;
    try {
      name = decodeURIComponent(request.url.split("?")[0]);
    } catch {
      return;
    }
    const entry = gameAsset(name);
    if (!entry) return;
    const url = cdn + "/games/" + entry.object.split("/").map(encodeURIComponent).join("/");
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
    reply.raw.once("close", () => controller.abort());
    const headers: Record<string, string> = { "accept-encoding": "identity" };
    if (request.headers.range) headers.range = request.headers.range;
    try {
      const response = await fetch(url, {
        method: request.method, headers, redirect: "error",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
      });
      if (!response.ok && response.status !== 416) {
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
      return reply.code(502).send("Game file unavailable.");
    }
  });
}
