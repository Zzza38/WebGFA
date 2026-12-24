import type { Adapter, Reading } from "../types.js";
import { num, ruffleSharedObjects } from "../save-formats.js";

// Bloons Player Pack 1 (static/games/vendor-weblfg/bpp1/game.swf, AS2) is the dart-throwing Bloons, not a
// tower defense, so it gets its own board. Its SharedObject "bloonsProfile" keeps:
//   level<N> = "clear"    level N is unlocked. level1 is set at the start; beating level N sets level<N+1>.
//   levelbest<N> = 87.5   best share of bloons popped on level N, in percent with one decimal. It's set to 0
//                         when a level is first opened and only raised by a win with limited darts, so 0
//                         means "never beaten without Unlimited Darts Mode".
// There are 50 levels; beating the 50th sets level51. The original Bloons uses the same SO name from another
// SWF, so the key's path has to say bpp1.

const LEVELS = 50;
const KEY = /bpp1\/game\.swf\/bloonsProfile$/;

const adapter: Adapter = {
  id: "bloons-player-pack",
  title: "Bloons Player Pack 1",
  games: [{ name: "Bloons Player Pack 1" }],
  summary: "Pop bloons with a handful of darts. Ranked by levels beaten, and by the best pop rate on each level.",
  source: "save",
  primary: "levels",
  charts: ["levels"],
  saveKeys: [`/${KEY.source}/`],
  stats: [
    {
      id: "levels", label: "Levels beaten", type: "level", sort: "desc", format: "int", keep: "max",
      description: "Highest level beaten (Unlimited Darts Mode counts too).",
      period: { agg: "max" },
      // No maxJump: a guest's whole run arrives at once when they make an account.
      bounds: { min: 1, max: LEVELS, integer: true },
    },
    {
      id: "best", label: "Best pop rate", type: "score", sort: "desc", format: "percent", keep: "max",
      description: "Most of a level's bloons popped in one go, with limited darts.",
      dims: [{ id: "level", label: "Level", order: Array.from({ length: LEVELS }, (_, i) => String(i + 1)) }],
      period: { agg: "max" },
      // Stored 0..1. The game rounds to a tenth of a percent, so it's not a whole number.
      bounds: { min: 0, max: 1 },
    },
  ],
  fromSave(data) {
    // The site and the launcher each keep their own copy, so take the best of both.
    const copies = ruffleSharedObjects(data, KEY).map(so => so.data);
    const readings: Reading[] = [];
    let beaten = 0;
    for (let level = 1; level <= LEVELS; level++) {
      if (copies.some(so => so[`level${level + 1}`] === "clear")) beaten = level;
      const best = copies.reduce((most, so) => Math.max(most, num(so[`levelbest${level}`]) ?? 0), 0);
      if (best > 0) readings.push({ stat: "best", value: best / 100, cat: { level: String(level) } });
    }
    if (beaten) readings.push({ stat: "levels", value: beaten });
    return readings.length ? readings : null;
  },
};

export default adapter;
