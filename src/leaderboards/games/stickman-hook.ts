import type { Adapter, StatDef } from "../types.js";
import { lsJson, num, unityPlayerPrefs } from "../save-formats.js";

// Two different builds of Madbox's Stickman Hook are in the catalog, and their level counts don't mean the same thing,
// so each has its own board:
//
//   Stickman Hook (Standalone)  /games/stickmanhook          the HTML5 web build (bundle.js). localStorage
//       STICKMANHOOK_currentLevel = levels finished (JSON number; the game shows "LEVEL n+1"). Its levels are 9
//       handmade ones, then 30 stitched start/middle/finish combos, then random ones forever.
//   Stickman Hook               /games/99v-games/go.html?id=75   a Unity WebGL build of the mobile game, with its own
//       level list. PlayerPrefs (IndexedDB IDBFS) Level = the level you're on, 1-based: finishing level 1 on a fresh
//       save writes Level 2 (checked by playing it). LastLevel follows the level last played and isn't ranked.
//
// The standalone copy saves to localStorage, so its guests are recorded; the Unity copy's guests aren't.

// A level takes 20 seconds or more, so thousands is a lot of play; a jump of 300 between two saves isn't believable.
const levels = (description: string): StatDef => ({
  id: "levels", label: "Levels finished", type: "level", sort: "desc", format: "int", keep: "max",
  description,
  period: { agg: "delta" },
  bounds: { min: 0, max: 5_000, integer: true, maxJump: 300 },
});

export const stickmanHook: Adapter = {
  id: "stickman-hook",
  title: "Stickman Hook",
  games: [{ name: "Stickman Hook", version: "Stickman Hook" }],
  summary: "Swing from hook to hook to the finish line. Ranked by levels finished.",
  source: "save",
  primary: "levels",
  charts: ["levels"],
  stats: [levels("Levels finished in this copy. Stickman Hook (Standalone) has its own board.")],
  fromSave(data) {
    const level = num(unityPlayerPrefs(data).Level);
    return level !== null && level > 1 ? { levels: Math.floor(level) - 1 } : null;
  },
};

export const stickmanHookStandalone: Adapter = {
  id: "stickman-hook-standalone",
  title: "Stickman Hook (Standalone)",
  games: [{ name: "Stickman Hook (Standalone)", version: "Standalone" }],
  summary: "Swing from hook to hook to the finish line. Ranked by levels finished in the standalone copy.",
  source: "save",
  primary: "levels",
  charts: ["levels"],
  saveKeys: ["STICKMANHOOK_currentLevel"],
  stats: [levels("Levels finished in the standalone copy. The other Stickman Hook has its own board.")],
  fromSave(data) {
    const level = num(lsJson(data, "STICKMANHOOK_currentLevel"));
    return level !== null && level > 0 ? { levels: Math.floor(level) } : null;
  },
};
