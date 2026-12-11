import type { Adapter } from "../types.js";
import { lsNumber } from "../save-formats.js";

// Core Ball (static/games/core-ball/index.js) saves one localStorage key:
//   core-ball-level  the level the player is on, starting at 1. Beating a level adds one.
// There are 60 levels, so 61 means all of them are beaten. The game's reset button sets it back to 1,
// so the board keeps the best level ever reached.

const LEVELS = 60;

const adapter: Adapter = {
  id: "core-ball",
  title: "Core Ball",
  games: [{ name: "Core Ball" }],
  summary: "Shoot pins into the spinning core without hitting the others. Ranked by highest level.",
  source: "save",
  primary: "level",
  charts: ["level"],
  saveKeys: ["core-ball-level"],
  stats: [{
    id: "level", label: "Highest level", type: "level", sort: "desc", format: "int", keep: "max",
    description: `Highest level reached (the game has ${LEVELS}; ${LEVELS + 1} means all beaten).`,
    period: { agg: "max" },
    bounds: { min: 1, max: LEVELS + 1, integer: true, maxJump: 25 },
  }],
  fromSave(data) {
    const level = lsNumber(data, "core-ball-level");
    return level === null || level < 1 ? null : { level };
  },
};

export default adapter;
