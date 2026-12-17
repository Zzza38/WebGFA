import type { Adapter } from "../types.js";
import { lsJson } from "../save-formats.js";

// Globle (static/games/globle/, built from the-abe-train/globle) keeps its stats in localStorage under
// "globle-statistics" (the WebGFA build prefixes every key with "globle-"):
//   { gamesWon, lastWin: "YYYY-MM-DD", currentStreak, maxStreak, usedGuesses: number[], emojiGuesses }
// A daily puzzle only counts once a day (practice rounds never touch these stats), and usedGuesses
// gets one entry per win.

const KEY = "globle-statistics";
// The first day Globle was on WebGFA. Nobody can have won more daily puzzles here than days since then.
const ADDED = Date.UTC(2026, 11, 17);
// The game has 197 countries, so a win can't take more guesses than that.
const COUNTRIES = 197;

function possibleDays() {
  // +2 covers players whose local date is ahead of UTC.
  return Math.floor((Date.now() - ADDED) / 86_400_000) + 2;
}

function notMoreThanDays(value: number) {
  return value > possibleDays() ? "More than one win a day since Globle was added" : null;
}

interface Stats {
  gamesWon?: unknown;
  maxStreak?: unknown;
  usedGuesses?: unknown;
}

const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;

const adapter: Adapter = {
  id: "globle",
  title: "Globle",
  games: [{ name: "Globle" }],
  summary: "Find the mystery country using how close each guess is on the globe. Ranked by daily puzzles won.",
  source: "save",
  primary: "wins",
  charts: ["wins", "streak"],
  saveKeys: [KEY],
  stats: [
    {
      id: "wins", label: "Wins", type: "count", sort: "desc", format: "int", keep: "max",
      description: "Daily puzzles solved. Practice rounds don't count.",
      period: { agg: "delta" },
      bounds: { min: 1, integer: true, maxJump: 7, check: notMoreThanDays },
    },
    {
      id: "streak", label: "Best streak", type: "level", sort: "desc", format: "int", keep: "max",
      description: "Most daily puzzles solved in a row.",
      period: { agg: "max" },
      bounds: { min: 1, integer: true, maxJump: 7, check: notMoreThanDays },
    },
    {
      id: "guesses", label: "Average guesses", type: "rating", sort: "asc", format: "decimal",
      description: "Average number of guesses per daily win. Needs 3 wins.",
      qualify: { stat: "wins", min: 3 },
      bounds: { min: 1, max: COUNTRIES },
    },
  ],
  fromSave(data) {
    const stats = lsJson<Stats>(data, KEY);
    const wins = count(stats?.gamesWon);
    if (!stats || !wins) return null;
    const out: Record<string, number> = { wins };
    const streak = count(stats.maxStreak);
    // A streak longer than the number of wins means the save was edited.
    if (streak && streak <= wins) out.streak = streak;
    const used = Array.isArray(stats.usedGuesses) ? stats.usedGuesses : [];
    if (used.length === wins && used.every(guesses => count(guesses) && (guesses as number) <= COUNTRIES)) {
      out.guesses = Math.round(used.reduce((sum: number, guesses) => sum + (guesses as number), 0) / wins * 100) / 100;
    }
    return out;
  },
};

export default adapter;
