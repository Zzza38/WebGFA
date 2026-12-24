// Krillion (krillion.io) runs through WebGFA's proxy (src/krillion.ts), so the server sees every answer
// Krillion judges and every finished game, for each WebGFA player. Those results come from Krillion's
// own server, so they can't be edited in the browser the way a save can. This adapter records them.
//
// What the proxy sees (Krillion's API, observed passively):
//   POST /api/submit                         daily dive answer   { date, promptId, runId }   -> { accepted, tier, score }
//   POST /api/{unlimited|archive}/<n>/submit  numbered game       { round, runId }            -> same
//   POST /api/packs/<pack>/<n>/submit         themed pack game    { round, runId }            -> same
//   POST /api/today/complete, .../<n>/complete   game finished    { score, runId? }           -> { betterThan, dist }
// A reply with `correction` is only a spelling preview, not a judged answer. A wrong answer can be retried
// until time runs out, so a prompt's last accepted answer counts and every rejection is a wrong guess.
// Each game has 7 prompts worth 0 (miss) to 100 (a "krillion") points, so a game scores 0 to 700.
//
// Only a player's first finished run of each puzzle counts, the way Krillion itself records first runs,
// so replaying a game you already know the answers to doesn't raise your scores.
//
// Before the proxy started watching, results only lived in Krillion's localStorage (synced as saves):
//   krillion:stats:v1        { history: { "<date>": { runId, score, results: [{ promptId, tier, score }] } }, ... }
//   krillion-unlimited-done  { "<n>": { score, results: [...] } }
// Those are imported once, checked for consistency (tier scores add up, 7 prompts, 700 max), and only for
// games played before the proxy started watching. After that, saves are never used for Krillion.
import { db, metadata, users } from "../../database.js";
import { gamesWereReset } from "../store.js";
import { PROMPTS, dayIndex, dayMs, parseJson, promptRunBoard, readPrompts, type PromptResult, type RunRow } from "./prompt-runs.js";

export const GAME = "Krillion";

/** Krillion's day rolls over at midnight US Eastern. */
const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
export function krillionDay(at = Date.now()) {
  return dayFormat.format(at);
}

/** The date of Krillion's first daily (EPOCH_DATE in its own script). */
const FIRST_DAY = "2026-07-16";

const board = promptRunBoard({
  id: "krillion",
  title: "Krillion",
  game: GAME,
  summary: "Name the answer nobody else thinks of. Results come straight from Krillion's own judging, and only your first run of each puzzle counts.",
  table: "krillion_runs",
  excludedKey: "lb_krillion_excluded_runs",
  tiers: {
    krillion: { score: 100, label: "Krillion", color: "#ffd166" },
    deepcut: { score: 85, label: "Deep cut", color: "#c77dff" },
    rare: { score: 60, label: "Rare", color: "#5fd4bf" },
    schooler: { score: 30, label: "Schooler", color: "#4ea8ff" },
    tooclever: { score: 15, label: "Too clever", color: "#ff9f6b" },
    plankton: { score: 10, label: "Plankton", color: "#8fa3b8" },
  },
  gems: "Krillions",
  daily: "daily dive",
  splitTitle: "How deep the answers go",
  gamesDescription: "Puzzles finished: dailies, Unlimited, Archive and packs.",
  day: krillionDay,
  // Archive day #N is the daily of day N, so playing it again after the daily is a replay.
  puzzleKey(puzzle) {
    const day = Number(/^archive:(\d+)$/.exec(puzzle)?.[1] ?? 0);
    return day < 1 ? puzzle : `daily:${new Date(Date.parse(FIRST_DAY + "T12:00:00Z") + (day - 1) * dayMs).toISOString().slice(0, 10)}`;
  },
  init() {
    if (!metadata.get("lb_krillion_since")) metadata.set("lb_krillion_since", String(Date.now()));
    setImmediate(() => {
      try {
        importExistingSaves();
      } catch (error) {
        console.error("Krillion leaderboard: save import failed:", error);
      }
    });
  },
});
const { sql, tiers: TIERS, rebuild } = board;
export const { refreshStreaks, finishStaleRuns } = board;

// ---------- Recording from the proxy ----------

interface Route { action: "submit" | "complete"; mode: string; puzzle: string | null }

/** Which Krillion API calls carry results. Anything else is ignored. */
export function krillionRoute(path: string): Route | null {
  const bare = path.split("?")[0];
  if (bare === "/api/submit") return { action: "submit", mode: "daily", puzzle: null };
  if (bare === "/api/today/complete") return { action: "complete", mode: "daily", puzzle: null };
  let match = /^\/api\/(unlimited|archive)\/(\d{1,6})\/(submit|complete)$/.exec(bare);
  if (match) return { action: match[3] as Route["action"], mode: match[1], puzzle: `${match[1]}:${Number(match[2])}` };
  match = /^\/api\/packs\/([a-z0-9-]{1,40})\/(\d{1,6})\/(submit|complete)$/.exec(bare);
  if (match) return { action: match[3] as Route["action"], mode: "pack", puzzle: `pack:${match[1]}:${Number(match[2])}` };
  return null;
}

const validDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Math.abs(dayIndex(value) - dayIndex(krillionDay())) <= 1;
/** A day Krillion had a daily on, written as a real date. Saves can claim any text here. */
function hadDaily(date: string) {
  const time = Date.parse(date + "T12:00:00Z");
  return date >= FIRST_DAY && Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
}
const validId = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);

/**
 * Called by the proxy after Krillion answered one of the routes above. Never throws.
 * `player` is the WebGFA player key; guests are recorded too so nothing is lost when they sign up.
 */
export function observeKrillion(player: string, path: string, requestText: string, status: number, responseText: string, now = Date.now()) {
  try {
    if (status !== 200) return;
    const route = krillionRoute(path);
    if (!route) return;
    const input = parseJson(requestText);
    const output = parseJson(responseText);
    if (!input || !output) return;
    let puzzle = route.puzzle;
    if (route.mode === "daily") {
      const date = validDate(input.date) ? input.date : route.action === "complete" ? krillionDay(now) : null;
      if (!date) return;
      puzzle = `daily:${date}`;
    }
    if (!puzzle) return;
    const runId = validId(input.runId, /^[\w:-]{4,100}$/) ? input.runId : null;
    let changed = false;
    db.transaction(() => {
      if (route.action === "submit") changed = recordAnswer(player, route.mode, puzzle!, runId, input, output, now);
      else changed = recordFinish(player, puzzle!, runId, output, now);
    }).immediate();
    if (changed) rebuild(player);
  } catch (error) {
    console.error("Krillion leaderboard: couldn't record a result:", error);
  }
}

function recordAnswer(player: string, mode: string, puzzle: string, runId: string | null, input: Record<string, unknown>, output: Record<string, unknown>, now: number) {
  if (output.correction) return false; // a spelling preview, not a judged answer
  const prompt = mode === "daily" ? input.promptId : input.round;
  if (!validId(prompt, /^[a-z]{1,3}\d{1,2}$/)) return false;
  // Mixed "shuffle" rounds don't send a run id; group them per puzzle per day.
  const id = runId ?? `day:${puzzle}:${krillionDay(now)}`;
  let run = sql.run.get(player, id) as RunRow | undefined;
  if (!run) {
    sql.insert.run({ player, run_id: id, mode, puzzle, prompts: "{}", started_at: now, updated_at: now, completed_at: null, source: "proxy" });
    run = sql.run.get(player, id) as RunRow;
  }
  if (run.completed_at !== null) return false;
  const prompts = readPrompts(run.prompts);
  if (!prompts[prompt] && Object.keys(prompts).length >= 12) return false;
  const result = prompts[prompt] ?? { t: null, s: 0, n: 0 };
  result.n = Math.min(result.n + 1, 999);
  const tier = typeof output.tier === "string" && Object.hasOwn(TIERS, output.tier) ? output.tier : null;
  if (output.accepted === true && tier) {
    result.t = tier;
    result.s = TIERS[tier].score;
  }
  prompts[prompt] = result;
  sql.setPrompts.run(JSON.stringify(prompts), now, player, id);
  return false; // stats only change when a game finishes
}

function recordFinish(player: string, puzzle: string, runId: string | null, output: Record<string, unknown>, now: number) {
  const run = (runId ? sql.run.get(player, runId) : undefined) as RunRow | undefined ?? sql.openRun.get(player, puzzle) as RunRow | undefined;
  if (!run || run.puzzle !== puzzle || run.completed_at !== null) return false;
  const betterThan = typeof output.betterThan === "number" && Number.isFinite(output.betterThan) ? Math.max(0, Math.min(100, output.betterThan)) : null;
  return sql.complete.run(now, betterThan, player, run.run_id).changes > 0;
}

// ---------- One-time import from saves made before the proxy watched ----------

function runFromResults(results: unknown, claimedScore: unknown): Record<string, PromptResult> | null {
  if (!Array.isArray(results) || results.length !== PROMPTS) return null;
  const prompts: Record<string, PromptResult> = {};
  let sum = 0;
  for (const [index, result] of results.entries()) {
    const tier = typeof result?.tier === "string" && Object.hasOwn(TIERS, result.tier) ? result.tier : null;
    const score = tier ? TIERS[tier].score : 0;
    if (typeof result?.score === "number" && result.score !== score) return null; // doesn't add up: not trusted
    sum += score;
    const id = typeof result?.promptId === "string" && /^[a-z]{1,3}\d{1,2}$/.test(result.promptId) ? result.promptId : `p${index + 1}`;
    prompts[id] = { t: tier, s: score, n: 1 };
  }
  if (typeof claimedScore === "number" && claimedScore !== sum) return null;
  return prompts;
}

/** Reads one account's Krillion save. Dailies only count if played before the proxy started watching. */
export function importFromSave(username: string, storage: Record<string, string>, savedAt: number, includeNumbered: boolean) {
  const cutoff = Number(metadata.get("lb_krillion_since"));
  if (!Number.isFinite(cutoff)) return;
  const cutoffDay = krillionDay(cutoff);
  const player = `account:${username}`;
  if (gamesWereReset("krillion", player)) return; // these are the games an admin cleared
  let added = 0;
  const add = (runId: string, mode: string, puzzle: string, prompts: Record<string, PromptResult>, at: number) => {
    added += sql.insert.run({
      player, run_id: runId.slice(0, 100), mode, puzzle, prompts: JSON.stringify(prompts),
      started_at: at, updated_at: at, completed_at: at, source: "save",
    }).changes;
  };
  db.transaction(() => {
    const stats = parseJson(storage["krillion:stats:v1"] ?? "");
    const history = stats?.history && typeof stats.history === "object" ? stats.history as Record<string, Record<string, unknown>> : {};
    for (const [date, entry] of Object.entries(history)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > cutoffDay || !hadDaily(date) || !entry) continue;
      const prompts = runFromResults(entry.results, entry.score);
      if (!prompts) continue;
      const runId = typeof entry.runId === "string" && entry.runId ? entry.runId : `save:daily:${date}`;
      add(runId, "daily", `daily:${date}`, prompts, Math.min(Date.parse(date + "T17:00:00Z"), cutoff));
    }
    if (!includeNumbered) return;
    const done = parseJson(storage["krillion-unlimited-done"] ?? "") ?? {};
    const numbers = Object.keys(done).filter(key => /^\d{1,6}$/.test(key)).sort((a, b) => Number(a) - Number(b));
    for (const [index, key] of numbers.entries()) {
      const entry = done[key] as Record<string, unknown> | null;
      const prompts = runFromResults(entry?.results, entry?.score);
      // No timestamps in this key: space the games a minute apart, ending when the save was made.
      if (prompts) add(`save:unlimited:${key}`, "unlimited", `unlimited:${Number(key)}`, prompts, Math.min(savedAt, cutoff) - (numbers.length - index) * 60_000);
    }
  }).immediate();
  if (added) rebuild(player);
}

function importExistingSaves() {
  if (metadata.get("lb_krillion_imported")) return;
  const cutoff = Number(metadata.get("lb_krillion_since"));
  const rows = db.prepare("SELECT username, data, updated_at FROM game_saves WHERE game = ? AND uploaded_at <= ?").all(GAME, cutoff) as { username: string; data: string; updated_at: number }[];
  for (const row of rows) {
    try {
      const storage = (parseJson(row.data)?.localStorage ?? {}) as Record<string, string>;
      importFromSave(row.username, storage, row.updated_at, true);
    } catch (error) {
      console.error(`Krillion leaderboard: couldn't import ${row.username}'s save:`, error);
    }
  }
  metadata.set("lb_krillion_imported", new Date().toISOString());
}

export default board.adapter;

/** Save sync hook: dailies from before the proxy watched can still arrive in a save uploaded later. */
export function krillionSaveUploaded(username: string, storage: Record<string, string>, savedAt: number) {
  if (!users.get(username)) return;
  importFromSave(username, storage, savedAt, false);
}
