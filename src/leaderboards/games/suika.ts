import type { Adapter } from "../types.js";
import { unityPlayerPrefs } from "../save-formats.js";

// Suika Game (/games/standalone/suika-game/) is a Unity WebGL build. Its PlayerPrefs (IndexedDB, IDBFS) keep
// `best_scores` as one string of six underscore-separated numbers, the best score in each of the game's six modes
// (e.g. "192_0_0_0_0_0"); `unlocked_modes` shows the other five start locked. The board ranks the first mode, the one
// everybody plays. Guests aren't recorded until they have an account, because the save lives in IndexedDB.

// Merging every fruit up to the watermelon several times over lands in the low thousands; anything past 20,000 in one
// game is not a real run.
const MAX_SCORE = 20_000;

const adapter: Adapter = {
  id: "suika-game",
  title: "Suika Game",
  games: [{ name: "Suika Game", version: "Suika Game" }],
  summary: "Drop fruit, merge matching ones and grow a watermelon. Ranked by the best score saved to each account.",
  source: "save",
  primary: "best",
  charts: ["best"],
  stats: [
    {
      id: "best", label: "Best score", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Highest score in a single game, in the standard mode.",
      period: { agg: "max" },
      bounds: { min: 0, max: MAX_SCORE, integer: true, maxJump: 10_000 },
    },
  ],
  fromSave(data) {
    const raw = unityPlayerPrefs(data).best_scores;
    if (typeof raw !== "string") return null;
    const best = Number(raw.split("_")[0]);
    return Number.isFinite(best) && best > 0 ? { best: Math.floor(best) } : null;
  },
};

export default adapter;
