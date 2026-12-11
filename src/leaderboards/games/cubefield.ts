import type { Adapter } from "../types.js";
import { num, ruffleSharedObjects } from "../save-formats.js";

// Cubefield (Flash, played through Ruffle) keeps one SharedObject, "cubefield", with a single field:
//   TopScore  best score (a number; 0 until the first game ends)
// The game writes TopScore when a run ends but doesn't flush it, so Ruffle saves it when the page closes:
// a new best shows up on the board after the player leaves the game.

const adapter: Adapter = {
  id: "cubefield",
  title: "Cubefield",
  games: [{ name: "Cubefield" }],
  summary: "Steer through a field of cubes. Ranked by top score.",
  source: "save",
  primary: "best",
  charts: ["best"],
  saveKeys: ["/\\/cubefield$/"],
  stats: [{
    id: "best", label: "Top score", type: "score", sort: "desc", format: "int", keep: "max",
    description: "Highest score in one run.",
    period: { agg: "max" },
    bounds: { min: 1, max: 5_000_000, integer: true, maxJump: 1_000_000 },
  }],
  fromSave(data) {
    let best: number | null = null;
    for (const so of ruffleSharedObjects(data, "cubefield")) {
      const score = num(so.data.TopScore);
      if (score !== null && score > 0) best = Math.max(best ?? 0, score);
    }
    return best === null ? null : { best: Math.round(best) };
  },
};

export default adapter;
