import type { Adapter } from "../types.js";
import { bigLog10, ls } from "../save-formats.js";

// Cookie Clicker 2.052 (static/games/cc/main.js, Game.WriteSave) keeps one localStorage key, "CookieClickerGame":
// escape(base64(utf8(save)) + "!END!"). The save is "|"-separated sections; section 4 is ";"-separated numbers:
//   [0] cookies in bank  [1] cookies baked this ascension  [8] cookies baked in past ascensions  [14] ascensions
//   [25] prestige level  [51] highest raw cookies per second (this ascension; it resets when you ascend)
// The game counts in doubles, so every value tops out near 1.8e308 ("Infinity" past that). They're stored as log10
// (format "big"), so the bounds below are powers of ten.

const MISC = { earned: 1, reset: 8, prestige: 25, cps: 51 } as const;
const DOUBLE_MAX_LOG = 308.26;

/** The save's plain text, or null when it isn't a Cookie Clicker save. */
export function decodeCookieSave(raw: string): string | null {
  let text = raw;
  try { text = decodeURIComponent(text); } catch { /* not escaped */ }
  const end = text.indexOf("!END!");
  if (end >= 0) text = text.slice(0, end);
  if (!/^[A-Za-z0-9+/=]+$/.test(text)) return null;
  const decoded = Buffer.from(text, "base64").toString("utf8");
  return /^\d+(\.\d+)?\|/.test(decoded) ? decoded : null;
}

/** log10(10^a + 10^b), for adding two huge numbers kept as logs. */
function addLogs(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  const high = Math.max(a, b);
  return high + Math.log10(1 + 10 ** (Math.min(a, b) - high));
}

/** log10 of one saved number, or null when it's missing or below 1 (nothing worth ranking). */
function big(value: string | undefined): number | null {
  if (value === undefined) return null;
  // Past the double limit the game itself writes "Infinity": keep it at the limit (and over the max bound).
  const log = value.trim() === "Infinity" ? DOUBLE_MAX_LOG + 1 : bigLog10(value.trim());
  return log !== null && log >= 0 ? log : null;
}

const adapter: Adapter = {
  id: "cookie-clicker",
  title: "Cookie Clicker",
  games: [{ name: "Cookie Clicker" }],
  summary: "Bake cookies, then bake more. Ranked by cookies baked across every ascension.",
  source: "save",
  primary: "baked",
  charts: ["baked", "cps", "prestige"],
  saveKeys: ["CookieClickerGame"],
  stats: [
    {
      id: "baked", label: "Cookies baked", type: "score", sort: "desc", format: "big", keep: "max",
      description: "Cookies baked all time, past ascensions included.",
      // "delta" would subtract logs, so week and month boards show the total reached in that window.
      period: { agg: "max" },
      // log10: up to the double limit, at most a trillion-fold between two saves of one player.
      bounds: { min: 0, max: DOUBLE_MAX_LOG + 0.01, maxJump: 12 },
    },
    {
      id: "cps", label: "Cookies per second", type: "score", sort: "desc", format: "big", keep: "max",
      description: "Highest raw cookies per second reached.",
      period: { agg: "max" },
      bounds: { min: 0, max: DOUBLE_MAX_LOG + 0.01, maxJump: 12 },
    },
    {
      id: "prestige", label: "Prestige", type: "level", sort: "desc", format: "big", keep: "max",
      description: "Prestige level (one per cube root of a trillion cookies baked).",
      period: { agg: "max" },
      // Prestige is the cube root of (cookies baked / 1e12), so it moves a third as fast as cookies baked.
      bounds: { min: 0, max: (DOUBLE_MAX_LOG - 12) / 3 + 0.01, maxJump: 5 },
    },
  ],
  fromSave(data) {
    const raw = ls(data, "CookieClickerGame");
    const text = raw === undefined ? null : decodeCookieSave(raw);
    if (!text) return null;
    const misc = text.split("|")[4]?.split(";") ?? [];
    const out: Record<string, number> = {};
    const baked = addLogs(big(misc[MISC.earned]), big(misc[MISC.reset]));
    if (baked !== null) out.baked = baked;
    const cps = big(misc[MISC.cps]);
    if (cps !== null) out.cps = cps;
    const prestige = big(misc[MISC.prestige]);
    if (prestige !== null) out.prestige = prestige;
    return Object.keys(out).length ? out : null;
  },
};

export default adapter;
