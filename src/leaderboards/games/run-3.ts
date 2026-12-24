import type { Adapter, Reading } from "../types.js";
import { num } from "../save-formats.js";

// Run 3 (OpenFL HTML5 build) saves to localStorage under "<page path>:Run3" (e.g. "/games/run-3/:Run3"), as one
// Haxe-serialized object (haxe.Serializer, what OpenFL's SharedObject writes). The entries that matter, from the
// game's own save classes (com.player03.run3.save):
//   explore<path>  levels beaten in that tunnel path, e.g. explorewormholeCrossing, exploreprimary, explorewinter
//   infinite       best Infinite Mode distance in game units; the game shows round(value / 30)
//   infiniteDistance, infiniteRuns, exploreRuns  totals (not ranked)
// "Levels completed" adds every path, capped at its length, the way the game's "You've explored N levels" does.

// Levels per Run 3 path, from static/games/run-3/text/ExploreLevels.txt. "working" (unreleased) is left out.
const RUN3_PATHS: Record<string, number> = {
  primary: 65, winter: 20, sidePathB: 13, sidePathA: 9, sidePathL: 5, sidePathM: 5, river: 5, sidePathW: 3,
  sidePathT: 7, sidePathG: 10, dark: 25, newlyFormed: 9, sidePathU: 10, boxes: 11, sidePathD: 14, memory: 7,
  coordination: 11, home0: 7, home1: 1, home2: 5, home3: 9, homePlanA: 8, homeLaunchSiteA: 1, homePlanAPart2: 8,
  homePlanC: 8, homeLaunchSiteC: 1, homePlanCPart2: 14, wormholeCrossing: 1, wormholeN: 9, wormholeI: 7,
  wormholeC: 9, wormholeSpace: 2, wormholeH: 10, wormholeP: 10, wormholeJ: 6, wormholeK: 8, runway0: 11, runway1: 8,
};
const RUN3_LEVELS = Object.values(RUN3_PATHS).reduce((sum, count) => sum + count, 0);

/**
 * Reads a Haxe-serialized value (haxe.Serializer), the format OpenFL's SharedObject uses in the browser.
 * Covers what Run 3's save holds: objects, strings (with back-references), numbers, booleans, null, arrays.
 */
export function haxeUnserialize(text: string, limit = { nulls: 100_000 }): unknown {
  let at = 0;
  const strings: string[] = [];
  const cache: unknown[] = [];
  const readInt = () => {
    const match = /^-?\d+/.exec(text.slice(at, at + 24));
    if (!match) throw new Error(`Haxe: number expected at ${at}`);
    at += match[0].length;
    return Number(match[0]);
  };
  const value = (): unknown => {
    const tag = text[at++];
    switch (tag) {
      case "n": return null;
      case "t": return true;
      case "f": return false;
      case "z": return 0;
      case "k": return NaN;
      case "m": return -Infinity;
      case "p": return Infinity;
      case "i": return readInt();
      case "d": {
        const match = /^[-+0-9.eE]+/.exec(text.slice(at, at + 40));
        if (!match) throw new Error(`Haxe: float expected at ${at}`);
        at += match[0].length;
        return Number(match[0]);
      }
      case "y": {
        const length = readInt();
        // A negative length would step backwards and read the same string forever.
        if (text[at++] !== ":" || length < 0 || at + length > text.length) throw new Error("Haxe: bad string");
        const raw = text.slice(at, at + length);
        at += length;
        let decoded = raw;
        try { decoded = decodeURIComponent(raw); } catch { /* keep as written */ }
        strings.push(decoded);
        return decoded;
      }
      case "R": return strings[readInt()];
      case "r": return cache[readInt()];
      case "o": {
        const object: Record<string, unknown> = {};
        cache.push(object);
        while (text[at] !== "g") {
          if (at >= text.length) throw new Error("Haxe: unterminated object");
          const key = value();
          // Keys are always strings. Turning nested arrays into one can take forever, because they can repeat each other.
          if (typeof key !== "string") throw new Error("Haxe: bad object key");
          object[key] = value();
        }
        at++;
        return object;
      }
      case "a": {
        const list: unknown[] = [];
        cache.push(list);
        while (text[at] !== "h") {
          if (at >= text.length) throw new Error("Haxe: unterminated array");
          if (text[at] === "u") {
            // A run of nulls. The count comes from the save, so a made-up one could ask for more memory than there is.
            // All lists share the limit, because thousands of them fit in one save.
            at++;
            const nulls = readInt();
            if (nulls < 0 || nulls > limit.nulls) throw new Error("Haxe: bad null run");
            limit.nulls -= nulls;
            for (let i = 0; i < nulls; i++) list.push(null);
          } else list.push(value());
        }
        at++;
        return list;
      }
      default: throw new Error(`Haxe: unsupported tag "${tag}" at ${at - 1}`);
    }
  };
  return value();
}

/** Run 3's save objects, one per page path it was saved under (webgfa and the S3 launcher). */
function run3Saves(localStorage: Record<string, string>): Record<string, unknown>[] {
  const saves: Record<string, unknown>[] = [];
  const limit = { nulls: 100_000 };
  for (const [key, text] of Object.entries(localStorage)) {
    if (!key.endsWith(":Run3")) continue;
    try {
      const parsed = haxeUnserialize(text, limit);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) saves.push(parsed as Record<string, unknown>);
    } catch { /* not a Run 3 save */ }
  }
  return saves;
}

const adapter: Adapter = {
  id: "run-3",
  title: "Run 3",
  games: [{ name: "Run 3 " }],
  summary: "Explore the tunnels of Run 3 and run as far as you can in Infinite Mode.",
  source: "save",
  primary: "levels",
  charts: ["levels", "infinite"],
  saveKeys: ["/:Run3$/"],
  stats: [
    {
      id: "levels", label: "Levels completed", type: "level", sort: "desc", format: "int", keep: "max",
      description: `Levels beaten across every tunnel path (${RUN3_LEVELS} in all).`,
      period: { agg: "delta" },
      // No maxJump on either: progress from the other site or the launcher arrives all at once.
      bounds: { min: 1, max: RUN3_LEVELS, integer: true },
    },
    {
      id: "infinite", label: "Infinite distance", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Longest Infinite Mode run, as the game shows it.",
      period: { agg: "max" },
      bounds: { min: 1, max: 500_000, integer: true },
    },
  ],
  fromSave(data) {
    const saves = run3Saves(data.localStorage);
    // The site and the launcher each keep their own copy, so every field takes the higher value.
    const highest = (field: string) => saves.reduce((most, save) => Math.max(most, num(save[field]) ?? 0), 0);
    const out: Reading[] = [];
    let levels = 0;
    for (const [path, count] of Object.entries(RUN3_PATHS)) {
      levels += Math.min(highest(`explore${path}`), count);
    }
    if (levels > 0) out.push({ stat: "levels", value: levels });
    const best = highest("infinite");
    if (best > 0) out.push({ stat: "infinite", value: Math.round(best / 30) });
    return out.length ? out : null;
  },
};

export default adapter;
