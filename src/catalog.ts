import crypto from "node:crypto";
import fs from "node:fs";
import base from "../games.json" with { type: "json" };

const manifests = ["local-manual", "local-standalone", "local-emu", "local-weblfg", "local-recovered-gn", "local-recovered-lfg", "local-ready"];
const files = manifests.map(name => new URL("../static/assets/json/" + name + ".json", import.meta.url));
const unavailableFile = new URL("../data/unavailable-games.json", import.meta.url);
let lastCheck = 0;
let signature: string | undefined;
let links: Record<string, string> = {};
let publicLinks: Record<string, string> = {};
let cachedPayloads: Record<"admin" | "user", { json: string; version: string; etag: string }> | null = null;

function readGames() {
  if (Date.now() - lastCheck < 2000) return links;
  lastCheck = Date.now();
  const timestamps = files.map(file => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs);
  const unavailableTimestamp = fs.statSync(unavailableFile, { throwIfNoEntry: false })?.mtimeMs;
  const nextSignature = [...timestamps, unavailableTimestamp].join(",");
  if (signature === nextSignature) return links;

  const unavailable = unavailableTimestamp === undefined
    ? {}
    : JSON.parse(fs.readFileSync(unavailableFile, "utf8"));
  const next: Record<string, string> = { ...base.games };
  for (const [index, file] of files.entries()) {
    if (timestamps[index] === undefined) continue;
    const records = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const [name, route] of Object.entries(records)) {
      if (typeof route === "string" && route.startsWith("/games/") && (!Object.hasOwn(next, name) || next[name] === "/404.html")) next[name] = route;
    }
  }
  for (const [name, route] of Object.entries(next)) {
    if (Object.hasOwn(unavailable, name) || route === "/404.html") delete next[name];
  }
  signature = nextSignature;
  links = next;
  publicLinks = Object.fromEntries(Object.entries(next).filter(([name]) => !adminOnlyGames.has(name)));
  cachedPayloads = null;
  return links;
}

// Games only admins can see or open for now. handleMainRequest also 404s their pages for everyone else.
export const adminOnlyGames = new Map([["Roblox", "/games/roblox/"]]);

export function gamesFor(admin: boolean): Record<string, string> {
  readGames();
  return admin ? links : publicLinks;
}

export function gamesPayload(admin: boolean): { json: string; version: string; etag: string } {
  readGames();
  if (!cachedPayloads) {
    const build = (tag: string, map: Record<string, string>) => {
      const json = JSON.stringify({ base: map });
      const version = tag + "-" + crypto.createHash("sha256").update(json).digest("base64url").slice(0, 10);
      return { json, version, etag: `W/"g-${version}"` };
    };
    cachedPayloads = {
      admin: build("a", links),
      user: build("u", publicLinks),
    };
  }
  return admin ? cachedPayloads.admin : cachedPayloads.user;
}

export default { get games() { return readGames(); }, tools: base.tools };

