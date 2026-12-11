import type { Adapter } from "../types.js";
import { ls, num } from "../save-formats.js";

// Retro Bowl (GameMaker HTML5) keeps the career in localStorage "RetroBowl.0.savedata.ini", an ini file with one
// [savegame] section (some saves carry a stray HTML page before it). Lists are written as "<name>=<count>" plus
// "<name>_<i>" entries, each a hex ds_map_write blob. The ones the board reads:
//   history_<i>        one per season: { year, wins, losses, ties, wins_po, losses_po, finish }. Year 1 is the
//                      single game a new coach takes over with, so it's left out of "seasons".
//   rbhistorylist_<i>  one per Retro Bowl played in this career: { year, winner, score, loser, human }, where
//                      human is 1 when the player's team won it and -1 when it lost.
//   records_<i>        the record book: { tag, stat, ... }, e.g. ui_BiggestWin (winning margin) and
//                      ui_MostTDPassesSeason.
// Retro Bowl and Retro Bowl **OLD** run on the same origin and write the same key, so they're one career and share
// one version label (no version filter). Starting a new career wipes the save, so every stat keeps the player's best.

const SAVE_KEY = "RetroBowl.0.savedata.ini";

/** The [savegame] section as key -> raw value. */
function readIni(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const start = text.indexOf("[savegame]");
  if (start < 0) return out;
  for (const line of text.slice(start).split(/\r?\n/)) {
    const match = /^([^=[\]]+)="?(.*?)"?$/.exec(line.trim());
    if (match) out.set(match[1], match[2]);
  }
  return out;
}

/** Decodes a GameMaker ds_map_write hex string into a plain object (null if it isn't one). */
export function gmMap(hex: string | undefined): Record<string, unknown> | null {
  if (!hex || hex.length % 2 || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
  const bytes = Buffer.from(hex, "hex");
  let at = 0;
  const u32 = () => { const value = bytes.readUInt32LE(at); at += 4; return value; };
  const value = (): unknown => {
    const type = u32();
    switch (type) {
      case 0: case 13: { const v = bytes.readDoubleLE(at); at += 8; return v; } // real, bool
      case 1: { const length = u32(); const v = bytes.toString("utf8", at, at + length); at += length; return v; }
      case 5: case 12: return undefined; // undefined, null
      case 7: { const v = bytes.readInt32LE(at); at += 4; return v; }
      case 10: { const v = Number(bytes.readBigInt64LE(at)); at += 8; return v; }
      default: throw new Error(`GameMaker value type ${type}`);
    }
  };
  try {
    if (u32() !== 0x193) return null;
    const count = u32();
    const out: Record<string, unknown> = {};
    for (let i = 0; i < count; i++) {
      const key = value();
      out[String(key)] = value();
    }
    return out;
  } catch {
    return null;
  }
}

function list(ini: Map<string, string>, name: string): Record<string, unknown>[] {
  const count = Math.min(num(ini.get(name)) ?? 0, 10_000);
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < count; i++) {
    const entry = gmMap(ini.get(`${name}_${i}`));
    if (entry) out.push(entry);
  }
  return out;
}

const whole = (value: unknown) => {
  const n = num(value);
  return n !== null && n >= 0 ? Math.floor(n) : 0;
};

const adapter: Adapter = {
  id: "retro-bowl",
  title: "Retro Bowl",
  games: [{ name: "Retro Bowl", version: "Retro Bowl" }, { name: "Retro Bowl **OLD**", version: "Retro Bowl" }],
  summary: "Coach a football team season after season. Ranked by wins, Retro Bowls and records from one career.",
  source: "save",
  primary: "wins",
  charts: ["wins", "titles", "seasons"],
  saveKeys: [SAVE_KEY],
  stats: [
    {
      id: "wins", label: "Wins", type: "count", sort: "desc", format: "int", keep: "max",
      description: "Games won in one career, playoffs included (simmed games count).",
      period: { agg: "max" },
      // 17 regular-season games and 4 playoff games a season; simming can finish a season inside one sync.
      bounds: { min: 0, max: 3_200, integer: true, maxJump: 25 },
    },
    {
      id: "titles", label: "Retro Bowls won", type: "count", sort: "desc", format: "int", keep: "max",
      description: "Championships won in one career.",
      period: { agg: "max" },
      bounds: { min: 0, max: 150, integer: true, maxJump: 2 },
    },
    {
      id: "seasons", label: "Seasons", type: "count", sort: "desc", format: "int", keep: "max",
      description: "Full seasons coached in one career.",
      period: { agg: "max" },
      bounds: { min: 0, max: 150, integer: true, maxJump: 2 },
    },
    {
      id: "best-season", label: "Best season", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Most regular-season wins in a single season.",
      period: { agg: "max" },
      bounds: { min: 0, max: 18, integer: true },
    },
    {
      id: "biggest-win", label: "Biggest win", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Largest winning margin in one game, in points.",
      period: { agg: "max" },
      bounds: { min: 1, max: 150, integer: true },
    },
    {
      id: "pass-tds", label: "Passing TDs in a season", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Most touchdown passes in one season (the team's record book).",
      period: { agg: "max" },
      bounds: { min: 1, max: 200, integer: true },
    },
  ],
  fromSave(data) {
    const text = ls(data, SAVE_KEY);
    if (!text) return null;
    const ini = readIni(text);
    if (!ini.size) return null;
    const history = list(ini, "history");
    const out: Record<string, number> = {};
    if (history.length) {
      const full = history.filter(season => whole(season.year) >= 2);
      out.wins = history.reduce((sum, season) => sum + whole(season.wins) + whole(season.wins_po), 0);
      out.seasons = full.length;
      const best = Math.max(0, ...full.map(season => whole(season.wins)));
      if (best > 0) out["best-season"] = best;
    }
    if (ini.has("rbhistorylist")) out.titles = list(ini, "rbhistorylist").filter(game => num(game.human) === 1).length;
    for (const record of list(ini, "records")) {
      const stat = whole(record.stat);
      if (stat <= 0) continue;
      if (record.tag === "ui_BiggestWin") out["biggest-win"] = stat;
      if (record.tag === "ui_MostTDPassesSeason") out["pass-tds"] = stat;
    }
    return Object.keys(out).length ? out : null;
  },
};

export default adapter;
