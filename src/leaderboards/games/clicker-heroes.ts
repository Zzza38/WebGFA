import zlib from "node:zlib";
import type { Adapter } from "../types.js";
import type { SaveData } from "../../../static/assets/js/save-units.js";
import { bigLog10, idbRecords, ls, num } from "../save-formats.js";

// Two different games share the name, so each gets its own board:
//
// Clicker Heroes (/games/clicker-heroes) is a small Construct 3 remake. It keeps everything in its Local Storage
// plugin, which is IndexedDB "c3-localstorage-50zqvbt5tlg", store "keyvaluepairs", key "staticData": base64 of
// four Construct arrays joined by "||". The first is the stats row; slot 8 is the highest zone reached (it stays
// put when you go back to an earlier zone). The remake has no ascension or hero souls, so zone is all it ranks.
// IndexedDB only, so guests can't be recorded.
//
// Clicker Heroes Updated (/games/clicker-heroes-updated) is Playsaurus' own Unity build (1.0e12). It keeps the
// whole account in localStorage "chAccountSO": a 32-character hash, then base64 of raw-deflated JSON with
//   highestFinishedZonePersist / pretranscendentHighestFinishedZone / transcendentHighestFinishedZone   zones
//   heroSouls, totalHeroSoulsFromAscensions   number strings that pass 1e300 ("1.5e4021")
//   numWorldResets                            ascensions, all time
// Hero souls are stored as log10 (format "big").

const C3_DB = "c3-localstorage-50zqvbt5tlg";
const SAVE_KEY = "chAccountSO";
// The most JSON one account may unpack to. A small made-up save can unpack to hundreds of MB.
const MAX_JSON = 4 << 20;

/** The Construct remake's stats row (first array, first column of each slot). */
function remakeStats(data: SaveData): number[] | null {
  const record = idbRecords(data, C3_DB, "keyvaluepairs").find(entry => entry.key === "staticData");
  if (typeof record?.value !== "string") return null;
  try {
    const first = Buffer.from(record.value, "base64").toString("utf8").split("||")[0];
    const array = JSON.parse(first) as { c2array?: boolean; data?: unknown[][][] };
    if (!array.c2array || !Array.isArray(array.data)) return null;
    return array.data.map(slot => num(slot?.[0]?.[0]) ?? 0);
  } catch {
    return null;
  }
}

/** Clicker Heroes' account JSON from its save string, or null. */
export function decodeChSave(raw: string): Record<string, unknown> | null {
  const body = /^[0-9a-f]{32}/i.test(raw) ? raw.slice(32) : raw;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(body)) return null;
  const bytes = Buffer.from(body, "base64");
  for (const inflate of [zlib.inflateRawSync, zlib.inflateSync]) {
    let text: string;
    try { text = inflate(bytes, { maxOutputLength: MAX_JSON }).toString("utf8"); } catch { continue; } // try the next format
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
  return null;
}

export const clickerHeroesRemake: Adapter = {
  id: "clicker-heroes",
  title: "Clicker Heroes",
  games: [{ name: "Clicker Heroes" }],
  summary: "Click monsters, hire heroes, push to the next zone. Ranked by the highest zone reached.",
  source: "save",
  primary: "zone",
  charts: ["zone"],
  stats: [
    {
      id: "zone", label: "Highest zone", type: "level", sort: "desc", format: "int", keep: "max",
      description: "Furthest zone reached.",
      period: { agg: "max" },
      bounds: { min: 1, max: 20_000, integer: true, maxJump: 2_000 },
    },
  ],
  fromSave(data) {
    const zone = remakeStats(data)?.[8];
    return zone && zone >= 1 ? { zone } : null;
  },
};

export const clickerHeroesUpdated: Adapter = {
  id: "clicker-heroes-updated",
  title: "Clicker Heroes Updated",
  games: [{ name: "Clicker Heroes Updated" }],
  summary: "The full Clicker Heroes. Ranked by highest zone, with hero souls and ascensions.",
  source: "save",
  primary: "zone",
  charts: ["zone", "souls", "ascensions"],
  saveKeys: [SAVE_KEY],
  stats: [
    {
      id: "zone", label: "Highest zone", type: "level", sort: "desc", format: "int", keep: "max",
      description: "Highest zone beaten, across ascensions and transcensions.",
      period: { agg: "max" },
      bounds: { min: 1, max: 10_000_000, integer: true, maxJump: 250_000 },
    },
    {
      id: "souls", label: "Hero souls", type: "score", sort: "desc", format: "big", keep: "max",
      description: "Hero souls earned from ascensions in one transcension.",
      period: { agg: "max" },
      // log10: endgame accounts sit in the tens of thousands of digits.
      bounds: { min: 0, max: 1_000_000, maxJump: 20_000 },
    },
    {
      id: "ascensions", label: "Ascensions", type: "count", sort: "desc", format: "int", keep: "max",
      description: "Times ascended, all time.",
      period: { agg: "max" },
      bounds: { min: 0, max: 10_000_000, integer: true, maxJump: 2_000 },
    },
  ],
  fromSave(data) {
    const raw = ls(data, SAVE_KEY);
    const save = raw ? decodeChSave(raw) : null;
    if (!save) return null;
    const out: Record<string, number> = {};
    const zones = ["highestFinishedZonePersist", "pretranscendentHighestFinishedZone", "transcendentHighestFinishedZone", "highestFinishedZone"]
      .map(key => num(save[key]) ?? 0);
    const zone = Math.floor(Math.max(...zones));
    if (zone >= 1) out.zone = zone;
    const souls = [bigLog10(save.totalHeroSoulsFromAscensions), bigLog10(save.heroSouls)].filter((log): log is number => log !== null && log >= 0);
    if (souls.length) out.souls = Math.max(...souls);
    const ascensions = num(save.numWorldResets);
    if (ascensions !== null && ascensions >= 0) out.ascensions = Math.floor(ascensions);
    return Object.keys(out).length ? out : null;
  },
};
