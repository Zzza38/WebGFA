import type { Adapter } from "../types.js";
import { ruffleNumbers } from "../save-formats.js";

// Run 2 (Flash, played through Ruffle) keeps one SharedObject, "Run2". The fields that matter, from the game's code:
//   maxLevel / fastMaxLevel                         next level for the Runner / the Skater (1 = none beaten; 25 each)
//   bonusLevelsComplete / fastBonusLevelsComplete   bonus levels beaten by each (6 each)
// Run 2 has no infinite mode and no score, so the board ranks levels completed, counted the way the game's own
// TotalLevelsBeaten achievement does (both characters plus their bonus levels, 62 in all).

const LEVELS = 25;
const BONUS = 6;

const adapter: Adapter = {
  id: "run-2",
  title: "Run 2",
  games: [{ name: "Run 2" }],
  summary: "Run and skate through the tunnels of Run 2. Ranked by levels completed.",
  source: "save",
  primary: "levels",
  charts: ["levels"],
  saveKeys: ["/\\/game\\.swf\\/Run2$/"],
  stats: [{
    id: "levels", label: "Levels completed", type: "level", sort: "desc", format: "int", keep: "max",
    description: `Levels and bonus levels beaten by the Runner and the Skater together (${2 * (LEVELS + BONUS)} in all).`,
    period: { agg: "delta" },
    bounds: { min: 1, max: 2 * (LEVELS + BONUS), integer: true, maxJump: 30 },
  }],
  fromSave(data) {
    const save = ruffleNumbers(data, "Run2");
    if (!save) return null;
    // The same caps Run 2 uses for its achievement.
    const beaten = (field: string, cap: number, start: number) => Math.min(cap, Math.max(0, (save[field] ?? start) - start));
    const levels = beaten("maxLevel", LEVELS, 1) + beaten("fastMaxLevel", LEVELS, 1)
      + beaten("bonusLevelsComplete", BONUS, 0) + beaten("fastBonusLevelsComplete", BONUS, 0);
    return levels > 0 ? { levels } : null;
  },
};

export default adapter;
