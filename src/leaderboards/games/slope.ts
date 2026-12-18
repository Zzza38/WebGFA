import { db, metadata } from "../../database.js";
import type { Adapter } from "../types.js";
import { num, unityPlayerPrefs } from "../save-formats.js";

// All four Slopes are Unity WebGL builds that keep their best run in PlayerPrefs (IndexedDB IDBFS):
//   Slope, Slope v1.2, Slope v1.3  HighScoreSlope  best score (an int, the number shown in game)
//   Slope 2 (two-player race)      BestDistance    best distance in metres, shared by both players
//                                  Diamond         gem balance (a currency, not ranked)
// The first three are the same game and score, so their board's "All versions" ranks each player by their best
// run in any of them. Slope 2 measures metres on a different scale, and its one save holds the best of either
// player in its two-player race, so it has a board of its own.
// IndexedDB-only, so guests aren't recorded (no saveKeys).

const best = (key: string) => (data: Parameters<NonNullable<Adapter["fromSave"]>>[0]) => {
  const value = num(unityPlayerPrefs(data)[key]);
  return value !== null && value > 0 ? { best: value } : null;
};

const slope: Adapter = {
  id: "slope",
  title: "Slope",
  games: [
    { name: "Slope", version: "Slope" },
    { name: "Slope v1.2", version: "v1.2" },
    { name: "Slope v1.3", version: "v1.3" },
  ],
  summary: "Roll down the slope without falling off. Ranked by best score across Slope, v1.2 and v1.3.",
  source: "save",
  primary: "best",
  charts: ["best"],
  stats: [{
    id: "best", label: "Best run", type: "score", sort: "desc", format: "int", keep: "max",
    description: "Best score in one run of Slope, v1.2 or v1.3. Slope 2 has its own board.",
    period: { agg: "max" },
    bounds: { min: 1, max: 20_000, integer: true, maxJump: 5_000 },
  }],
  fromSave: best("HighScoreSlope"),
};

// Slope 2 used to be a version on the Slope board. Its rows move here once, history included.
const MOVED_KEY = "lb_slope2_moved";
const OLD_CAT = JSON.stringify(["Slope 2"]);

export const slope2: Adapter = {
  id: "slope-2",
  title: "Slope 2",
  games: [{ name: "Slope 2" }],
  summary: "The two-player Slope race. Ranked by the best distance saved to each account, which can be either player's run.",
  source: "save",
  primary: "best",
  charts: ["best"],
  stats: [{
    id: "best", label: "Best distance", type: "score", sort: "desc", format: "int", keep: "max",
    description: "Best distance in metres. The game keeps one best for both players in a race.",
    period: { agg: "max" },
    bounds: { min: 1, max: 20_000, integer: true, maxJump: 5_000 },
  }],
  fromSave: best("BestDistance"),
  init() {
    if (metadata.get(MOVED_KEY)) return;
    db.transaction(() => {
      for (const table of ["lb_current", "lb_snapshots", "lb_resets"]) {
        db.prepare(`UPDATE OR IGNORE ${table} SET board = 'slope-2', cat = '' WHERE board = 'slope' AND cat = ?`).run(OLD_CAT);
        db.prepare(`DELETE FROM ${table} WHERE board = 'slope' AND cat = ?`).run(OLD_CAT);
      }
      // Flags are per player and stat, not per version. Copy any a Slope 2 player has, so their review carries over.
      db.prepare(`INSERT OR IGNORE INTO lb_flags (board, player, stat, status, reason, value, at, by)
        SELECT 'slope-2', player, stat, status, reason, value, at, by FROM lb_flags
        WHERE board = 'slope' AND player IN (SELECT player FROM lb_current WHERE board = 'slope-2')`).run();
      metadata.set(MOVED_KEY, new Date().toISOString());
    }).immediate();
  },
};

export default slope;
