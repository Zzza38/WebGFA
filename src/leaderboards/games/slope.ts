import type { Adapter } from "../types.js";
import { num, unityPlayerPrefs } from "../save-formats.js";

// All four Slopes are Unity WebGL builds that keep their best run in PlayerPrefs (IndexedDB IDBFS):
//   Slope, Slope v1.2, Slope v1.3  HighScoreSlope  best score (an int, the number shown in game)
//   Slope 2 (two-player race)      BestDistance    best distance in metres, shared by both players
//                                  Diamond         gem balance (a currency, not ranked)
// Slope 2's metres run far higher than the original's score, so the board has no "All versions".
// IndexedDB-only, so guests aren't recorded (no saveKeys).

const KEY: Record<string, string> = {
  "Slope": "HighScoreSlope",
  "Slope v1.2": "HighScoreSlope",
  "Slope v1.3": "HighScoreSlope",
  "Slope 2": "BestDistance",
};

const adapter: Adapter = {
  id: "slope",
  title: "Slope",
  games: [
    { name: "Slope", version: "Slope" },
    { name: "Slope v1.2", version: "v1.2" },
    { name: "Slope v1.3", version: "v1.3" },
    { name: "Slope 2", version: "Slope 2" },
  ],
  versions: { comparable: false },
  summary: "Roll down the slope without falling off. Ranked by best run, per version.",
  source: "save",
  primary: "best",
  charts: ["best"],
  stats: [{
    id: "best", label: "Best run", type: "score", sort: "desc", format: "int", keep: "max",
    description: "Best score in one run (Slope 2: best distance in metres).",
    period: { agg: "max" },
    bounds: { min: 1, max: 20_000, integer: true, maxJump: 5_000 },
  }],
  fromSave(data, { game }) {
    const key = KEY[game];
    if (!key) return null;
    const best = num(unityPlayerPrefs(data)[key]);
    return best !== null && best > 0 ? { best } : null;
  },
};

export default adapter;
