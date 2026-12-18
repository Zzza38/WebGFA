// Unkrillion (unkrillion.io), "Krillion in reverse": each day has seven answers and the player writes the rarest
// prompt that still fits each one. It runs through WebGFA's proxy (src/unkrillion.ts), so the server sees what
// Unkrillion's own judge said about every prompt. Scoring is Krillion's: six tiers worth 10 to 100 points, a miss
// worth 0, so a game scores 0 to 700, and the stats come from the same code (prompt-runs.ts).
//
// What the proxy sees (Unkrillion's API, observed passively):
//   GET  /api/puzzle/today   { puzzle: { id, date } }                       which puzzle is today's
//   POST /api/round/submit   { puzzleId, roundIndex, question, final? }  -> { judgment: { rarity_tier }, points }
// A reply with no points to a prompt that isn't final is "nothing landed, try again": the round stays open. A reply
// with points, or to a final prompt (time ran out), settles the round. Seven settled rounds finish the game.
// Unlimited (/api/endless/judge) has no fixed games, so it isn't counted.
//
// Unkrillion keeps one game per puzzle per player, so a run is keyed by its puzzle and only its first settled
// answer for each round counts. Its day rolls over at midnight UTC.
import { metadata } from "../../database.js";
import { PROMPTS, dayIndex, parseJson, promptRunBoard, readPrompts, type RunRow } from "./prompt-runs.js";

export const GAME = "Unkrillion";
const TODAY_KEY = "lb_unkrillion_today";

export function unkrillionDay(at = Date.now()) {
  return new Date(at).toISOString().slice(0, 10);
}

const board = promptRunBoard({
  id: "unkrillion",
  title: "Unkrillion",
  game: GAME,
  summary: "Write the rarest prompt that still fits the answer. Results come straight from Unkrillion's own judge, and each daily or archive ascent counts once.",
  table: "unkrillion_runs",
  excludedKey: "lb_unkrillion_excluded_runs",
  tiers: {
    unkrillion: { score: 100, label: "One in an Unkrillion", color: "#ffd166" },
    deepcut: { score: 85, label: "Deep Cut", color: "#9d7bff" },
    rare: { score: 60, label: "Rare", color: "#ff5252" },
    schooler: { score: 30, label: "Schooler", color: "#4de3ff" },
    tooclever: { score: 15, label: "Too Clever", color: "#ff9f43" },
    plankton: { score: 10, label: "Plankton", color: "#8fa3c4" },
  },
  gems: "Unkrillions",
  daily: "daily ascent",
  splitTitle: "How rare the prompts get",
  gamesDescription: "Ascents finished: dailies and the archive.",
  day: unkrillionDay,
});
const { sql, tiers: TIERS, rebuild } = board;
export const { refreshStreaks, finishStaleRuns } = board;
export default board.adapter;

type Route = { action: "today" } | { action: "round" };

/** Which Unkrillion API calls the proxy should pass here. Anything else is ignored. */
export function unkrillionRoute(path: string, method?: string): Route | null {
  const bare = path.split("?")[0];
  if (bare === "/api/puzzle/today" && (method ?? "GET") === "GET") return { action: "today" };
  if (bare === "/api/round/submit" && (method ?? "POST") === "POST") return { action: "round" };
  return null;
}

/** Today's puzzle: the last one seen, moved on by the days since if nobody has loaded the game today. */
function todayPuzzle(now: number): { id: number; date: string } | null {
  const seen = parseJson(metadata.get(TODAY_KEY) ?? "");
  if (!seen || !Number.isSafeInteger(seen.id) || typeof seen.date !== "string") return null;
  const date = unkrillionDay(now);
  return { id: (seen.id as number) + dayIndex(date) - dayIndex(seen.date), date };
}

/** Called by the proxy after Unkrillion answered one of the routes above. Never throws. */
export function observeUnkrillion(player: string, path: string, requestText: string, status: number, responseText: string, now = Date.now()) {
  try {
    if (status !== 200) return;
    const route = unkrillionRoute(path);
    const output = parseJson(responseText);
    if (!route || !output) return;
    if (route.action === "today") {
      const puzzle = output.puzzle as Record<string, unknown> | undefined;
      if (puzzle && Number.isSafeInteger(puzzle.id) && typeof puzzle.date === "string" && puzzle.date === unkrillionDay(now)) {
        metadata.set(TODAY_KEY, JSON.stringify({ id: puzzle.id, date: puzzle.date }));
      }
      return;
    }
    const input = parseJson(requestText);
    if (!input) return;
    const { puzzleId, roundIndex } = input;
    if (!Number.isSafeInteger(puzzleId) || (puzzleId as number) < 1 || !Number.isSafeInteger(roundIndex) ||
        (roundIndex as number) < 0 || (roundIndex as number) >= PROMPTS) return;
    const judgment = output.judgment as Record<string, unknown> | undefined;
    const tier = typeof judgment?.rarity_tier === "string" ? judgment.rarity_tier : null;
    if (!tier || (tier !== "miss" && !Object.hasOwn(TIERS, tier))) return;
    const points = typeof output.points === "number" ? output.points : 0;
    // Nothing landed and time is left: the player tries again, so the round isn't settled.
    if (points <= 0 && input.final !== true) return;
    if (recordRound(player, puzzleId as number, roundIndex as number, tier === "miss" ? null : tier, now)) rebuild(player);
  } catch (error) {
    console.error("Unkrillion leaderboard: couldn't record a result:", error);
  }
}

function recordRound(player: string, puzzleId: number, roundIndex: number, tier: string | null, now: number) {
  const runId = `puzzle:${puzzleId}`;
  let run = sql.run.get(player, runId) as RunRow | undefined;
  if (!run) {
    const today = todayPuzzle(now);
    const daily = today?.id === puzzleId;
    sql.insert.run({
      player, run_id: runId, mode: daily ? "daily" : "archive", puzzle: daily ? `daily:${today!.date}` : `archive:${puzzleId}`,
      prompts: "{}", started_at: now, updated_at: now, completed_at: null, source: "proxy",
    });
    run = sql.run.get(player, runId) as RunRow;
  }
  if (run.completed_at !== null) return false;
  const prompts = readPrompts(run.prompts);
  const key = `r${roundIndex}`;
  if (prompts[key]) return false; // the first settled answer for a round counts
  prompts[key] = { t: tier, s: tier ? TIERS[tier].score : 0, n: 1 };
  sql.setPrompts.run(JSON.stringify(Object.fromEntries(Object.entries(prompts).sort())), now, player, runId);
  if (Object.keys(prompts).length < PROMPTS) return false;
  return sql.complete.run(now, null, player, runId).changes > 0;
}
