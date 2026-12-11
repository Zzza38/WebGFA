import type { Adapter } from "../types.js";
import { lsJson, num } from "../save-formats.js";

// Ball Blast (/games/downloaded/149/) is Voodoo's HTML5 (Phaser) build. Its H5 SDK keeps one localStorage entry,
// "ball-blast-save" = {"coin":1826,"___internalBestScore___":3873,"currentSkin":"Standard"}. The best score is the
// only result it keeps (this version has no levels). The SDK's "SecuredVariable" can also write a value as
// "secured:" + the reversed, URI-encoded JSON, so both forms are read. localStorage, so guests are recorded too.

/** A plain number, or the SDK's "secured:<reversed encodeURIComponent(JSON)>" form. */
function bestScore(value: unknown): number | null {
  if (typeof value === "string" && value.startsWith("secured:")) {
    try {
      return num(JSON.parse(decodeURIComponent([...value.slice(8)].reverse().join(""))));
    } catch {
      return null;
    }
  }
  return num(value);
}

const adapter: Adapter = {
  id: "ball-blast",
  title: "Ball Blast",
  games: [{ name: "Ball Blast", version: "Ball Blast" }],
  summary: "Shoot the bouncing balls before they crush your cannon. Ranked by the best score saved to each account.",
  source: "save",
  primary: "best",
  charts: ["best"],
  saveKeys: ["ball-blast-save"],
  stats: [
    {
      id: "best", label: "Best score", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Highest score in a single run.",
      period: { agg: "max" },
      bounds: { min: 0, max: 1_000_000, integer: true, maxJump: 250_000 },
    },
  ],
  fromSave(data) {
    const save = lsJson<Record<string, unknown>>(data, "ball-blast-save");
    const best = bestScore(save?.___internalBestScore___);
    return best !== null && best > 0 ? { best: Math.floor(best) } : null;
  },
};

export default adapter;
