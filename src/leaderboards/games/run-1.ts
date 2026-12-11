import type { Adapter, Reading } from "../types.js";
import { ruffleNumbers } from "../save-formats.js";

// Run 1 (Flash, played through Ruffle) keeps one SharedObject, "run". The fields that matter, from the game's code:
//   maxAdvLevel / maxAdvLevelInt      next Adventure level on Normal / Fast speed (1 = none beaten; 50 levels)
//   maxDifficulty / maxDifficultyInt  best Infinite Mode difficulty on Normal / Fast (a float: starts at 20, 100 = beaten)
//   infCompletions                    times Infinite Mode was beaten (not ranked)
// "Levels completed" adds both speeds, like the game's own LevelCompleted / LevelCompletedOnIntense achievements.

const LEVELS = 50;

const adapter: Adapter = {
  id: "run-1",
  title: "Run 1",
  games: [{ name: "Run 1" }],
  summary: "The first Run: dodge the gaps in a tunnel through space. Ranked by levels completed and Infinite Mode.",
  source: "save",
  primary: "levels",
  charts: ["levels", "difficulty"],
  saveKeys: ["/\\/game\\.swf\\/run$/"],
  stats: [
    {
      id: "levels", label: "Levels completed", type: "level", sort: "desc", format: "int", keep: "max",
      description: `Adventure levels beaten, on Normal and Fast speed together (${LEVELS} each).`,
      period: { agg: "delta" },
      bounds: { min: 1, max: LEVELS * 2, integer: true, maxJump: 40 },
    },
    {
      id: "difficulty", label: "Infinite difficulty", type: "level", sort: "desc", format: "int", keep: "max",
      description: "Highest Infinite Mode difficulty on either speed (starts at 20; 100 beats it).",
      period: { agg: "max" },
      bounds: { min: 21, max: 100, integer: true, maxJump: 80 },
    },
  ],
  fromSave(data) {
    const save = ruffleNumbers(data, "run");
    if (!save) return null;
    const out: Reading[] = [];
    const levels = Math.max(0, (save.maxAdvLevel ?? 1) - 1) + Math.max(0, (save.maxAdvLevelInt ?? 1) - 1);
    if (levels > 0) out.push({ stat: "levels", value: levels });
    // Every save starts at 20, so it only counts once the player has gone further.
    const difficulty = Math.max(save.maxDifficulty ?? 0, save.maxDifficultyInt ?? 0);
    if (difficulty > 20) out.push({ stat: "difficulty", value: Math.min(100, Math.round(difficulty)) });
    return out.length ? out : null;
  },
};

export default adapter;
