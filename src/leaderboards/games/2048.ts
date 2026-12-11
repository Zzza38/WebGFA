import type { Adapter } from "../types.js";
import { ls, lsJson, lsNumber } from "../save-formats.js";

// 2048 (static/games/2048/js/local_storage_manager.js) keeps two localStorage keys:
//   bestScore  the best score ever, as a number string
//   gameState  the board in progress: { grid: { size, cells: [[{ position, value } | null]] }, score, over, won }
// Cupcake 2048 is the same game with cupcake art and its own keys (bestScoreCupcakes, gameStateCupcakes).
// The biggest tile is read from the board in progress and kept as a best, so it never goes down.

// The highest score a 4x4 board can reach is a little under 3.94 million (a 131072 tile).
const MAX_SCORE = 3_932_156;
const KEYS: Record<string, { best: string; state: string }> = {
  "2048": { best: "bestScore", state: "gameState" },
  "Cupcake2048": { best: "bestScoreCupcakes", state: "gameStateCupcakes" },
};

function biggestTile(state: { grid?: { cells?: unknown[] } } | null): number | null {
  let best = 0;
  for (const column of state?.grid?.cells ?? []) {
    for (const cell of Array.isArray(column) ? column : []) {
      if (cell && typeof cell.value === "number") best = Math.max(best, cell.value);
    }
  }
  return best || null;
}

const adapter: Adapter = {
  id: "2048",
  title: "2048",
  games: [{ name: "2048", version: "2048" }, { name: "Cupcake2048", version: "Cupcake 2048" }],
  summary: "Slide tiles, merge numbers. Ranked by the best score saved to each account.",
  source: "save",
  primary: "best",
  charts: ["best", "tile"],
  saveKeys: Object.values(KEYS).flatMap(keys => [keys.best, keys.state]),
  stats: [
    {
      id: "best", label: "Best score", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Highest score in a single game.",
      period: { agg: "max" },
      bounds: { min: 0, max: MAX_SCORE, integer: true, maxJump: 400_000 },
    },
    {
      id: "tile", label: "Biggest tile", type: "level", sort: "desc", format: "int", keep: "max",
      description: "Largest tile ever on the board.",
      period: { agg: "max" },
      bounds: {
        min: 2, max: 131072, integer: true,
        check: value => (value & (value - 1)) === 0 ? null : "Not a power of two",
      },
    },
  ],
  fromSave(data, { game }) {
    const keys = KEYS[game];
    if (!keys) return null;
    const out: Record<string, number> = {};
    const best = lsNumber(data, keys.best);
    if (best !== null) out.best = best;
    const tile = ls(data, keys.state) === undefined ? null : biggestTile(lsJson(data, keys.state));
    if (tile !== null) out.tile = tile;
    return Object.keys(out).length ? out : null;
  },
};

export default adapter;
