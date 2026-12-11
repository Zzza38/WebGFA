import type { Adapter } from "../types.js";
import { num, unityPlayerPrefs } from "../save-formats.js";

// Tunnel Rush is a Unity WebGL build. Its only PlayerPrefs entry is RecordDistance, the best distance ever reached,
// stored as a float (real saves hold values like 845.57 and 8121.34). Unity keeps PlayerPrefs in IndexedDB (IDBFS),
// so guests aren't recorded until they have an account (the guest reporter only sends localStorage keys).
// A second copy ("Tunnel Rush (Standalone)", /games/tunnelrush) was the same v9 build inside an old unblocked-games
// wrapper; it left the catalog on 2026-12-10. Scores already recorded from it stay on the board.

const adapter: Adapter = {
  id: "tunnel-rush",
  title: "Tunnel Rush",
  games: [{ name: "Tunnel Rush", version: "Tunnel Rush" }],
  summary: "Dodge through the tunnel for as long as you can. Ranked by the farthest distance saved to each account.",
  source: "save",
  primary: "distance",
  charts: ["distance"],
  stats: [
    {
      id: "distance", label: "Best distance", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Farthest distance reached in one run.",
      period: { agg: "max" },
      bounds: { min: 0, max: 1_000_000, maxJump: 250_000 },
    },
  ],
  fromSave(data) {
    const distance = num(unityPlayerPrefs(data).RecordDistance);
    return distance === null ? null : { distance: Math.floor(distance) };
  },
};

export default adapter;
