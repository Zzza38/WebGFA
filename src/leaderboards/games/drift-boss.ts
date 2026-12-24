import type { Adapter } from "../types.js";
import { lsMatching } from "../save-formats.js";

// Drift Boss (static/games/drift-boss/, a MarketJS Impact game) keeps its progress as plain JSON in localStorage
// under "<game name>-v<version>", which for this build is "mjs-drift-boss-game-v1.0.1-dailyreward":
//   {"score":5179.06…, "collectedCoin":215, "cars":[0,7,6,5,4], "currentCar":7, "booster1":4, …}
//   score          the best run in metres (the menu's "best : 5179"). The game only raises it, when a run beats it
//                  or a watched ad doubles a run past it, so it is already a personal best.
//   cars           the regular cars owned, ids 0..7 bought with coins (0 is free). The ten lootbox cars live in
//                  a separately encrypted key and aren't counted.
//   collectedCoin  coins in the wallet right now: spent on cars and boosters, so it says nothing about skill.
// The other numbers (ko, currentTip, boosters) are counters and settings. There is one Drift Boss build on WebGFA.
// The save is in localStorage, so guests are recorded too.

const KEY = /^mjs-drift-boss-game-v[\d.]+(?:-dailyreward)?$/;
const CARS = 8;
// One shared collator: localeCompare with options builds a new one for every comparison.
const byVersion = new Intl.Collator(undefined, { numeric: true });

interface DriftBossSave { score?: unknown; cars?: unknown }

function readSave(data: Parameters<NonNullable<Adapter["fromSave"]>>[0]): DriftBossSave | null {
  // A newer build would add a second key; read the highest version.
  const [, text] = lsMatching(data, KEY).sort(([a], [b]) => byVersion.compare(a, b)).at(-1) ?? [];
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const adapter: Adapter = {
  id: "drift-boss",
  title: "Drift Boss",
  games: [{ name: "Drift Boss" }],
  summary: "Tap to drift around the corners without falling off. Ranked by best distance.",
  source: "save",
  primary: "best",
  charts: ["best"],
  saveKeys: [`/${KEY.source}/`],
  stats: [
    {
      id: "best", label: "Best distance", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Longest run in metres, as the game's menu shows it.",
      period: { agg: "max" },
      // No maxJump: a run played on another device (or as a guest) can arrive all at once.
      bounds: { min: 1, max: 100_000, integer: true },
    },
    {
      id: "cars", label: "Cars owned", type: "count", sort: "desc", format: "int", keep: "max",
      description: `Regular cars bought with coins, out of ${CARS} (the first one is free).`,
      period: { agg: "max" },
      bounds: { min: 1, max: CARS, integer: true },
    },
  ],
  fromSave(data) {
    const save = readSave(data);
    if (!save) return null;
    const readings: { stat: string; value: number }[] = [];
    const score = typeof save.score === "number" && Number.isFinite(save.score) ? Math.round(save.score) : 0;
    // A save that has never finished a run has score 0: no reading rather than a 0 on the board.
    if (score > 0) readings.push({ stat: "best", value: score });
    if (Array.isArray(save.cars)) {
      const owned = new Set(save.cars.filter(id => Number.isInteger(id) && id >= 0 && id < CARS));
      // Only players who bought something have anything to rank.
      if (owned.size > 1) readings.push({ stat: "cars", value: owned.size });
    }
    return readings.length ? readings : null;
  },
};

export default adapter;
