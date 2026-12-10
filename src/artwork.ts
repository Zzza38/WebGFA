import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const CDN_PREFIX = "https://cdn.ziona.dev/thumbnails/";

interface ManifestSpec {
  file: string;
  type: "game" | "tool";
  sourceRecords: boolean;
}

const MANIFESTS: ManifestSpec[] = [
  { file: "catalog-imports.json", type: "game", sourceRecords: true },
  { file: "game-artwork-sources.json", type: "game", sourceRecords: true },
  { file: "game-artwork.json", type: "game", sourceRecords: false },
  { file: "tool-artwork.json", type: "tool", sourceRecords: false },
  // Copies of the art above, shrunk to WebP and hosted on our own CDN. Last, so they win.
  { file: "game-artwork-cdn.json", type: "game", sourceRecords: true },
];

export interface ArtworkBundle {
  json: string;
  version: string;
  etag: string;
}

let lastCheck = 0;
let lastSignature = "";
let cachedBundle: ArtworkBundle | null = null;

function isSafeUrl(value: unknown, allowRemote: boolean): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  if (allowRemote) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" && !parsed.username && !parsed.password) return parsed.href;
    } catch {
      return null;
    }
  }
  return null;
}

export function getArtworkBundle(staticDir: string): ArtworkBundle {
  const now = Date.now();
  if (cachedBundle && now - lastCheck < 2000) return cachedBundle;
  lastCheck = now;

  const jsonDir = path.join(staticDir, "assets", "json");
  const paths = MANIFESTS.map(m => path.join(jsonDir, m.file));
  const mtimes = paths.map(p => fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  const signature = mtimes.join(",");
  if (cachedBundle && signature === lastSignature) return cachedBundle;

  const game: Record<string, string> = {};
  const tool: Record<string, string> = {};

  for (let i = 0; i < MANIFESTS.length; i++) {
    if (!mtimes[i]) continue;
    const spec = MANIFESTS[i];
    try {
      const data = JSON.parse(fs.readFileSync(paths[i], "utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data)) continue;
      const target = spec.type === "tool" ? tool : game;
      for (const [label, value] of Object.entries(data as Record<string, unknown>)) {
        const raw = spec.sourceRecords ? (value as { image?: unknown } | null)?.image : value;
        const url = isSafeUrl(raw, spec.sourceRecords || spec.type === "tool");
        if (url) target[label] = url;
      }
    } catch {
      // Skip malformed manifest files so the rest still load.
    }
  }

  for (const [label, url] of Object.entries(game)) {
    if (url.startsWith(CDN_PREFIX)) {
      game[label] = url.slice(CDN_PREFIX.length);
    }
  }

  const json = JSON.stringify({ cdnPrefix: CDN_PREFIX, game, tool });
  const version = crypto.createHash("sha256").update(json).digest("base64url").slice(0, 12);
  lastSignature = signature;
  cachedBundle = { json, version, etag: `W/"art-${version}"` };
  return cachedBundle;
}
