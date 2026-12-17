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
import { replacePlayer, clearPlayer, type SeriesPoint } from "../store.js";
import type { Adapter, ProfileExtra } from "../types.js";

export const GAME = "Krillion";
const PROMPTS = 7;
const TIERS: Record<string, { score: number; label: string; color: string }> = {
  krillion: { score: 100, label: "Krillion", color: "#ffd166" },
  deepcut: { score: 85, label: "Deep cut", color: "#c77dff" },
  rare: { score: 60, label: "Rare", color: "#5fd4bf" },
  schooler: { score: 30, label: "Schooler", color: "#4ea8ff" },
  tooclever: { score: 15, label: "Too clever", color: "#ff9f6b" },
  plankton: { score: 10, label: "Plankton", color: "#8fa3b8" },
};

db.exec(`
  CREATE TABLE IF NOT EXISTS krillion_runs (
    player TEXT NOT NULL,
    run_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    puzzle TEXT NOT NULL,
    prompts TEXT NOT NULL DEFAULT '{}',
    started_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    better_than REAL,
    source TEXT NOT NULL DEFAULT 'proxy',
    PRIMARY KEY (player, run_id)
  );
  CREATE INDEX IF NOT EXISTS idx_krillion_runs_puzzle ON krillion_runs(player, puzzle);
  CREATE INDEX IF NOT EXISTS idx_krillion_runs_open ON krillion_runs(completed_at, updated_at);
`);

interface PromptResult { t: string | null; s: number; n: number }
interface RunRow {
  player: string; run_id: string; mode: string; puzzle: string; prompts: string;
  started_at: number; updated_at: number; completed_at: number | null; better_than: number | null; source: string;
}

const sql = {
  run: db.prepare("SELECT * FROM krillion_runs WHERE player = ? AND run_id = ?"),
  openRun: db.prepare("SELECT * FROM krillion_runs WHERE player = ? AND puzzle = ? AND completed_at IS NULL ORDER BY updated_at DESC LIMIT 1"),
  insert: db.prepare(`INSERT OR IGNORE INTO krillion_runs (player, run_id, mode, puzzle, prompts, started_at, updated_at, completed_at, source)
    VALUES (@player, @run_id, @mode, @puzzle, @prompts, @started_at, @updated_at, @completed_at, @source)`),
  setPrompts: db.prepare("UPDATE krillion_runs SET prompts = ?, updated_at = ? WHERE player = ? AND run_id = ?"),
  complete: db.prepare("UPDATE krillion_runs SET completed_at = ?, better_than = coalesce(?, better_than) WHERE player = ? AND run_id = ? AND completed_at IS NULL"),
  finished: db.prepare("SELECT * FROM krillion_runs WHERE player = ? AND completed_at IS NOT NULL ORDER BY completed_at, run_id"),
  stale: db.prepare("SELECT player, run_id, prompts, updated_at FROM krillion_runs WHERE completed_at IS NULL AND updated_at < ? LIMIT 500"),
};

/** Krillion's day rolls over at midnight US Eastern. */
const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
export function krillionDay(at = Date.now()) {
  return dayFormat.format(at);
}
const dayMs = 86_400_000;
const dayIndex = (date: string) => Math.round(Date.parse(date + "T12:00:00Z") / dayMs);

function readPrompts(text: string): Record<string, PromptResult> {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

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

/** A game whose 7 prompts all got an answer but never sent "complete" (closed tab, lost connection) counts once it goes quiet. */
export function finishStaleRuns(now = Date.now()) {
  const players = new Set<string>();
  db.transaction(() => {
    for (const row of sql.stale.all(now - 20 * 60_000) as Pick<RunRow, "player" | "run_id" | "prompts" | "updated_at">[]) {
      if (Object.keys(readPrompts(row.prompts)).length < PROMPTS) continue;
      sql.complete.run(row.updated_at, null, row.player, row.run_id);
      players.add(row.player);
    }
  }).immediate();
  for (const player of players) rebuild(player);
  // Unfinished runs older than two weeks are dropped.
  db.prepare("DELETE FROM krillion_runs WHERE completed_at IS NULL AND updated_at < ?").run(now - 14 * dayMs);
}

// ---------- Stats from the recorded games ----------

interface Game { run: RunRow; score: number; correct: number; gems: number; tiers: (string | null)[] }

function scoreRun(run: RunRow): Game {
  const prompts = Object.values(readPrompts(run.prompts)).slice(0, PROMPTS);
  const tiers = prompts.map(prompt => prompt.t && Object.hasOwn(TIERS, prompt.t) ? prompt.t : null);
  while (tiers.length < PROMPTS) tiers.push(null);
  const score = tiers.reduce((sum, tier) => sum + (tier ? TIERS[tier].score : 0), 0);
  return { run, score, correct: tiers.filter(Boolean).length, gems: tiers.filter(tier => tier === "krillion").length, tiers };
}

/** The player's counted games: the first finished run of each puzzle, oldest first. */
function countedGames(player: string): Game[] {
  const seen = new Set<string>();
  const games: Game[] = [];
  for (const run of sql.finished.all(player) as RunRow[]) {
    if (seen.has(run.puzzle)) continue;
    seen.add(run.puzzle);
    games.push(scoreRun(run));
  }
  return games;
}

function streakEnding(days: Set<number>, last: number) {
  let streak = 0;
  while (days.has(last - streak)) streak++;
  return streak;
}

// Runs an admin took out of Best: a JSON list of run_ids. They still count for games, average, accuracy,
// Krillions and streaks; only Best and the per-game series (which feeds week and month Best) skip them.
const EXCLUDED_KEY = "lb_krillion_excluded_runs";

function excludedRuns(): Set<string> {
  try {
    const list = JSON.parse(metadata.get(EXCLUDED_KEY) ?? "[]");
    return new Set(Array.isArray(list) ? list.filter(id => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

export function excludeRun(runId: string) {
  const runs = excludedRuns();
  runs.add(runId);
  metadata.set(EXCLUDED_KEY, JSON.stringify([...runs]));
}

/** Rebuilds a player's Krillion stats and their history from the recorded games. Idempotent. */
export function rebuild(player: string) {
  const games = countedGames(player);
  const excluded = excludedRuns();
  const points: SeriesPoint[] = [];
  let total = 0, best = 0, correct = 0, answered = 0, gems = 0, bestStreak = 0, streak = 0;
  const days = new Set<number>();
  for (const [index, game] of games.entries()) {
    const at = game.run.completed_at!;
    const ref = game.run.run_id;
    const ranked = !excluded.has(game.run.run_id);
    total += game.score;
    if (ranked) best = Math.max(best, game.score);
    correct += game.correct;
    answered += PROMPTS;
    gems += game.gems;
    if (game.run.mode === "daily") {
      const day = dayIndex(game.run.puzzle.slice(6));
      days.add(day);
      streak = streakEnding(days, day);
      bestStreak = Math.max(bestStreak, streak);
    }
    const played = index + 1;
    const add = (stat: string, value: number) => points.push({ stat, value, at, ref });
    if (ranked) add("game", game.score);
    add("games", played);
    add("avg", total / played);
    add("best", best);
    add("correct", correct);
    add("answered", answered);
    add("accuracy", correct / answered);
    add("gems", gems);
    add("best_streak", bestStreak);
    if (game.run.mode === "daily") add("streak", streak);
  }
  if (!games.length) {
    clearPlayer(adapter.id, player);
    return;
  }
  const lastAt = games[games.length - 1].run.completed_at!;
  // A streak is still alive if the last daily was today or yesterday (Krillion time).
  const today = dayIndex(krillionDay());
  const current = days.has(today) ? streakEnding(days, today) : days.has(today - 1) ? streakEnding(days, today - 1) : 0;
  const finals = { games: games.length, avg: total / games.length, best, correct, answered, accuracy: correct / answered, gems, streak: current, best_streak: bestStreak };
  replacePlayer(adapter, player, points, Object.entries(finals).map(([stat, value]) => ({ stat, value, at: lastAt })));
}

/** Streaks end at midnight even when nobody plays, so recheck the players who had one going. */
export function refreshStreaks() {
  const players = db.prepare("SELECT player FROM lb_current WHERE board = ? AND stat = 'streak' AND value > 0").all(adapter.id) as { player: string }[];
  for (const { player } of players) rebuild(player);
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
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > cutoffDay || !entry) continue;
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

// ---------- Profile extras ----------

function profileExtras(player: string): ProfileExtra[] {
  const games = countedGames(player);
  const dailies = games.filter(game => game.run.mode === "daily").slice(-30);
  const tierCounts = new Map<string, number>();
  let misses = 0;
  for (const game of games) {
    for (const tier of game.tiers) {
      if (tier) tierCounts.set(tier, (tierCounts.get(tier) ?? 0) + 1);
      else misses++;
    }
  }
  const extras: ProfileExtra[] = [];
  if (dailies.length) {
    extras.push({
      kind: "bars", title: "Daily dive results", note: "Last 30 daily dives, out of 700", max: 700,
      points: dailies.map(game => ({ label: game.run.puzzle.slice(6), value: game.score, at: game.run.completed_at! })),
    });
  }
  if (games.length) {
    extras.push({
      kind: "split", title: "How deep the answers go", note: `${games.length * PROMPTS} prompts`,
      parts: [
        ...Object.entries(TIERS).map(([id, tier]) => ({ label: tier.label, value: tierCounts.get(id) ?? 0, color: tier.color })),
        { label: "Miss", value: misses, color: "#5a6472" },
      ],
    });
  }
  return extras;
}

// ---------- Adapter ----------

const adapter: Adapter = {
  id: "krillion",
  title: "Krillion",
  games: [{ name: GAME }],
  summary: "Name the answer nobody else thinks of. Results come straight from Krillion's own judging, and only your first run of each puzzle counts.",
  source: "server",
  primary: "best",
  charts: ["avg", "game", "accuracy"],
  stats: [
    {
      id: "best", label: "Best game", type: "score", sort: "desc", format: "int",
      description: "Highest score in one game, out of 700.",
      period: { agg: "max", of: "game" }, bounds: { min: 0, max: 700, integer: true },
    },
    {
      id: "avg", label: "Average", type: "rating", sort: "desc", format: "decimal",
      description: "Average score per game, out of 700. Needs 3 games.",
      qualify: { stat: "games", min: 3 }, period: { agg: "avg", of: "game", min: 3 },
      bounds: { min: 0, max: 700 },
    },
    {
      id: "games", label: "Games", type: "count", sort: "desc", format: "int",
      description: "Puzzles finished: dailies, Unlimited, Archive and packs.",
      period: { agg: "count", of: "game" }, bounds: { min: 0, integer: true },
    },
    {
      id: "accuracy", label: "Accuracy", type: "ratio", sort: "desc", format: "percent",
      description: "Share of prompts answered (anything but a miss). Needs 3 games.",
      ratio: ["correct", "answered"], qualify: { stat: "games", min: 3 }, period: { agg: "delta" },
    },
    {
      id: "gems", label: "Krillions", type: "count", sort: "desc", format: "int",
      description: "Answers in the 100-point top tier.",
      period: { agg: "delta" }, bounds: { min: 0, integer: true },
    },
    {
      id: "streak", label: "Daily streak", type: "count", sort: "desc", format: "int",
      description: "Daily dives finished in a row, up to today.",
      bounds: { min: 0, integer: true },
    },
    {
      id: "best_streak", label: "Best streak", type: "count", sort: "desc", format: "int",
      description: "Longest run of daily dives in a row.",
      bounds: { min: 0, integer: true },
    },
    { id: "game", label: "Game score", type: "score", sort: "desc", format: "int", hidden: true, bounds: { min: 0, max: 700, integer: true } },
    { id: "correct", label: "Answered", type: "count", sort: "desc", format: "int", hidden: true },
    { id: "answered", label: "Prompts", type: "count", sort: "desc", format: "int", hidden: true },
  ],
  mergeGuest(guest, account) {
    db.transaction(() => {
      db.prepare("UPDATE OR IGNORE krillion_runs SET player = ? WHERE player = ?").run(account, guest);
      db.prepare("DELETE FROM krillion_runs WHERE player = ?").run(guest);
    }).immediate();
    clearPlayer(adapter.id, guest);
    rebuild(account);
  },
  reset(player) {
    db.prepare("DELETE FROM krillion_runs WHERE player = ?").run(player);
  },
  excludeBest(player) {
    const excluded = excludedRuns();
    const top = countedGames(player).filter(game => !excluded.has(game.run.run_id))
      .reduce<Game | null>((most, game) => !most || game.score > most.score ? game : most, null);
    if (!top) return null;
    excludeRun(top.run.run_id);
    rebuild(player);
    return top.score;
  },
  profileExtras,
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
};

/** Save sync hook: dailies from before the proxy watched can still arrive in a save uploaded later. */
export function krillionSaveUploaded(username: string, storage: Record<string, string>, savedAt: number) {
  if (!users.get(username)) return;
  importFromSave(username, storage, savedAt, false);
}

export default adapter;
