// Shared by the Krillion and Unkrillion boards (games/krillion.ts, games/unkrillion.ts). Both games are 7 prompts
// judged into the same rarity tiers (0 to 100 points each, so 0 to 700 a game), both run through WebGFA's proxy,
// and the server records what their own judges said. Each game decides which API calls are results; this file
// keeps the runs and turns them into stats.
//
// Only a player's first finished run of each puzzle counts, the way the games themselves record first runs,
// so replaying a game you already know the answers to doesn't raise your scores.
import { db, metadata } from "../../database.js";
import { clearPlayer, markGamesReset, replacePlayer, type SeriesPoint } from "../store.js";
import type { Adapter, ProfileExtra } from "../types.js";

export const PROMPTS = 7;
export const dayMs = 86_400_000;
export const dayIndex = (date: string) => Math.round(Date.parse(date + "T12:00:00Z") / dayMs);

export interface Tier { score: number; label: string; color: string }
export interface PromptResult { t: string | null; s: number; n: number }
export interface RunRow {
  player: string; run_id: string; mode: string; puzzle: string; prompts: string;
  started_at: number; updated_at: number; completed_at: number | null; better_than: number | null; source: string;
  /** 1 when an admin took this game out of Best. */
  excluded: number;
}
interface Game { run: RunRow; score: number; correct: number; gems: number; tiers: (string | null)[] }

export interface PromptBoardConfig {
  id: string;
  title: string;
  /** Catalog name. */
  game: string;
  summary: string;
  /** Runs table, e.g. "krillion_runs". */
  table: string;
  /** Metadata key that used to hold the run ids an admin took out of Best. The runs table marks them now. */
  excludedKey: string;
  /** Tiers by id, best first. The first one is the top tier counted as a "gem". */
  tiers: Record<string, Tier>;
  /** Stat label for top-tier answers, e.g. "Krillions". */
  gems: string;
  /** "daily dive": what one daily game is called. */
  daily: string;
  /** Profile chart title for the tier split. */
  splitTitle: string;
  gamesDescription: string;
  /** The game's calendar day ("YYYY-MM-DD") at a time. Daily runs use the puzzle "daily:<day>". */
  day: (at?: number) => string;
  /** The puzzle a run counts as, when the game offers the same one under two names. Defaults to its own. */
  puzzleKey?: (puzzle: string) => string;
  init?: () => void;
}

export function parseJson(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function readPrompts(text: string): Record<string, PromptResult> {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

const capitalize = (text: string) => text[0].toUpperCase() + text.slice(1);

export function promptRunBoard(config: PromptBoardConfig) {
  const { table, tiers: TIERS } = config;
  if (!/^[a-z_]+$/.test(table)) throw new Error(`Bad runs table name ${table}`);
  const topTier = Object.keys(TIERS)[0];
  const topScore = TIERS[topTier].score;
  const maxScore = PROMPTS * topScore;

  db.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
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
      excluded INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (player, run_id)
    );
    CREATE INDEX IF NOT EXISTS idx_${table}_puzzle ON ${table}(player, puzzle);
    CREATE INDEX IF NOT EXISTS idx_${table}_open ON ${table}(completed_at, updated_at);
  `);
  if (!(db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(column => column.name === "excluded")) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN excluded INTEGER NOT NULL DEFAULT 0`);
  }

  const sql = {
    run: db.prepare(`SELECT * FROM ${table} WHERE player = ? AND run_id = ?`),
    openRun: db.prepare(`SELECT * FROM ${table} WHERE player = ? AND puzzle = ? AND completed_at IS NULL ORDER BY updated_at DESC LIMIT 1`),
    insert: db.prepare(`INSERT OR IGNORE INTO ${table} (player, run_id, mode, puzzle, prompts, started_at, updated_at, completed_at, source)
      VALUES (@player, @run_id, @mode, @puzzle, @prompts, @started_at, @updated_at, @completed_at, @source)`),
    setPrompts: db.prepare(`UPDATE ${table} SET prompts = ?, updated_at = ? WHERE player = ? AND run_id = ?`),
    complete: db.prepare(`UPDATE ${table} SET completed_at = ?, better_than = coalesce(?, better_than) WHERE player = ? AND run_id = ? AND completed_at IS NULL`),
    finished: db.prepare(`SELECT * FROM ${table} WHERE player = ? AND completed_at IS NOT NULL ORDER BY completed_at, run_id`),
    stale: db.prepare(`SELECT player, run_id, prompts, updated_at FROM ${table} WHERE completed_at IS NULL AND updated_at < ?
      AND CASE WHEN json_valid(prompts) THEN (SELECT count(*) FROM json_each(prompts)) END >= ${PROMPTS} LIMIT 500`),
  };

  function scoreRun(run: RunRow): Game {
    const prompts = Object.values(readPrompts(run.prompts)).slice(0, PROMPTS);
    const tiers = prompts.map(prompt => prompt.t && Object.hasOwn(TIERS, prompt.t) ? prompt.t : null);
    while (tiers.length < PROMPTS) tiers.push(null);
    const score = tiers.reduce((sum, tier) => sum + (tier ? TIERS[tier].score : 0), 0);
    return { run, score, correct: tiers.filter(Boolean).length, gems: tiers.filter(tier => tier === topTier).length, tiers };
  }

  /** The player's counted games: the first finished run of each puzzle, oldest first. */
  function countedGames(player: string): Game[] {
    const seen = new Set<string>();
    const games: Game[] = [];
    for (const run of sql.finished.all(player) as RunRow[]) {
      const puzzle = config.puzzleKey?.(run.puzzle) ?? run.puzzle;
      if (seen.has(puzzle)) continue;
      seen.add(puzzle);
      games.push(scoreRun(run));
    }
    return games;
  }

  function streakEnding(days: Set<number>, last: number) {
    let streak = 0;
    while (days.has(last - streak)) streak++;
    return streak;
  }

  /**
   * Games an admin took out of Best used to be one list of run ids for everyone, although players can share an id
   * ("puzzle:<n>"). Marks each listed id in the table once. The list doesn't say whose game was meant, so everyone
   * with a listed id keeps it out of Best, as before. The list stays for the release before this one, which adds to it
   * if it runs again after a rollback, so the ids already moved are remembered instead of just that it happened. That
   * release doesn't know the marks either, so the few players who have one are rebuilt on every start.
   */
  function moveExcludedRuns() {
    const movedKey = `${config.excludedKey}_moved`;
    const moved = readIds(movedKey);
    const added = [...readIds(config.excludedKey)].filter(id => !moved.has(id));
    const mark = db.prepare(`UPDATE ${table} SET excluded = 1 WHERE run_id = ?`);
    db.transaction(() => {
      for (const id of added) mark.run(id);
      for (const player of db.prepare(`SELECT DISTINCT player FROM ${table} WHERE excluded = 1`).pluck().all() as string[]) rebuild(player);
      metadata.set(movedKey, JSON.stringify([...moved, ...added]));
    }).immediate();
  }

  /** A list of run ids kept in metadata. Anything unreadable is an empty list. */
  function readIds(key: string): Set<string> {
    try {
      const list: unknown = JSON.parse(metadata.get(key) ?? "[]");
      return new Set(Array.isArray(list) ? list.filter(id => typeof id === "string") : []);
    } catch {
      return new Set();
    }
  }

  /** Rebuilds a player's stats and their history from the recorded games. Idempotent. */
  function rebuild(player: string) {
    const games = countedGames(player);
    const points: SeriesPoint[] = [];
    // No best at all while every game so far was dropped. A real game can still score 0.
    let best: number | undefined;
    let total = 0, correct = 0, answered = 0, gems = 0, bestStreak = 0, streak = 0;
    const days = new Set<number>();
    for (const [index, game] of games.entries()) {
      const at = game.run.completed_at!;
      const ref = game.run.run_id;
      // Games an admin took out of Best still count everywhere else. Week and month Best only read "game".
      const ranked = !game.run.excluded;
      total += game.score;
      if (ranked) best = Math.max(best ?? 0, game.score);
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
      add(ranked ? "game" : "dropped_game", game.score);
      add("games", played);
      add("avg", total / played);
      if (best !== undefined) add("best", best);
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
    // A streak is still alive if the last daily was today or yesterday (the game's own day).
    const today = dayIndex(config.day());
    const current = days.has(today) ? streakEnding(days, today) : days.has(today - 1) ? streakEnding(days, today - 1) : 0;
    const finals = { games: games.length, avg: total / games.length, ...(best === undefined ? {} : { best }), correct, answered, accuracy: correct / answered, gems, streak: current, best_streak: bestStreak };
    replacePlayer(adapter, player, points, Object.entries(finals).map(([stat, value]) => ({ stat, value, at: lastAt })));
  }

  /**
   * Streaks end at midnight even when nobody plays, so end the ones without a daily today or yesterday. A device whose
   * clock is fast can finish today's daily before midnight, when it didn't count yet, so those are rebuilt too.
   */
  function refreshStreaks() {
    const today = config.day();
    // Counted back on the calendar: 24 hours ago is two days back just after midnight when the clocks went forward.
    const yesterday = new Date(Date.parse(today + "T12:00:00Z") - dayMs).toISOString().slice(0, 10);
    const finished = `EXISTS (SELECT 1 FROM ${table} r WHERE r.player = c.player AND r.puzzle = ? AND r.mode = 'daily' AND r.completed_at IS NOT NULL)`;
    const players = db.prepare(`SELECT c.player FROM lb_current c WHERE c.board = ? AND c.stat = 'streak'
      AND (${finished} OR (c.value > 0 AND NOT ${finished}))`)
      .all(adapter.id, `daily:${today}`, `daily:${yesterday}`) as { player: string }[];
    for (const { player } of players) rebuild(player);
  }

  /** A game whose prompts all got an answer but never finished (closed tab, lost connection) counts once it goes quiet. */
  function finishStaleRuns(now = Date.now()) {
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
    db.prepare(`DELETE FROM ${table} WHERE completed_at IS NULL AND updated_at < ?`).run(now - 14 * dayMs);
  }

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
        kind: "bars", title: `${capitalize(config.daily)} results`, note: `Last 30 ${config.daily}s, out of ${maxScore}`, max: maxScore,
        points: dailies.map(game => ({ label: game.run.puzzle.slice(6), value: game.score, at: game.run.completed_at! })),
      });
    }
    if (games.length) {
      extras.push({
        kind: "split", title: config.splitTitle, note: `${games.length * PROMPTS} prompts`,
        parts: [
          ...Object.entries(TIERS).map(([id, tier]) => ({ label: tier.label, value: tierCounts.get(id) ?? 0, color: tier.color })),
          { label: "Miss", value: misses, color: "#5a6472" },
        ],
      });
    }
    return extras;
  }

  const adapter: Adapter = {
    id: config.id,
    title: config.title,
    games: [{ name: config.game }],
    summary: config.summary,
    source: "server",
    primary: "best",
    charts: ["avg", "game", "accuracy"],
    stats: [
      {
        id: "best", label: "Best game", type: "score", sort: "desc", format: "int",
        description: `Highest score in one game, out of ${maxScore}.`,
        period: { agg: "max", of: "game" }, bounds: { min: 0, max: maxScore, integer: true },
      },
      {
        id: "avg", label: "Average", type: "rating", sort: "desc", format: "decimal",
        description: `Average score per game, out of ${maxScore}. Needs 3 games.`,
        qualify: { stat: "games", min: 3 }, period: { agg: "avg", of: ["game", "dropped_game"], min: 3 },
        bounds: { min: 0, max: maxScore },
      },
      {
        id: "games", label: "Games", type: "count", sort: "desc", format: "int",
        description: config.gamesDescription,
        period: { agg: "count", of: ["game", "dropped_game"] }, bounds: { min: 0, integer: true },
      },
      {
        id: "accuracy", label: "Accuracy", type: "ratio", sort: "desc", format: "percent",
        description: "Share of prompts answered (anything but a miss). Needs 3 games.",
        ratio: ["correct", "answered"], qualify: { stat: "games", min: 3 }, period: { agg: "delta" },
      },
      {
        id: "gems", label: config.gems, type: "count", sort: "desc", format: "int",
        description: `Answers in the ${topScore}-point top tier.`,
        period: { agg: "delta" }, bounds: { min: 0, integer: true },
      },
      {
        id: "streak", label: "Daily streak", type: "count", sort: "desc", format: "int",
        description: `${capitalize(config.daily)}s finished in a row, up to today.`,
        bounds: { min: 0, integer: true },
      },
      {
        id: "best_streak", label: "Best streak", type: "count", sort: "desc", format: "int",
        description: `Longest run of ${config.daily}s in a row.`,
        bounds: { min: 0, integer: true },
      },
      { id: "game", label: "Game score", type: "score", sort: "desc", format: "int", hidden: true, bounds: { min: 0, max: maxScore, integer: true } },
      { id: "dropped_game", label: "Game score (not in Best)", type: "score", sort: "desc", format: "int", hidden: true },
      { id: "correct", label: "Answered", type: "count", sort: "desc", format: "int", hidden: true },
      { id: "answered", label: "Prompts", type: "count", sort: "desc", format: "int", hidden: true },
    ],
    mergeGuest(guest, account) {
      if (!db.prepare(`SELECT 1 FROM ${table} WHERE player = ? LIMIT 1`).get(guest)) return;
      db.transaction(() => {
        // A game the account only started mustn't keep out the same one the guest finished.
        db.prepare(`DELETE FROM ${table} WHERE player = ? AND completed_at IS NULL
          AND run_id IN (SELECT run_id FROM ${table} WHERE player = ? AND completed_at IS NOT NULL)`).run(account, guest);
        db.prepare(`UPDATE OR IGNORE ${table} SET player = ? WHERE player = ?`).run(account, guest);
        db.prepare(`DELETE FROM ${table} WHERE player = ?`).run(guest);
      }).immediate();
      clearPlayer(adapter.id, guest);
      rebuild(account);
    },
    reset(player) {
      db.prepare(`DELETE FROM ${table} WHERE player = ?`).run(player);
      markGamesReset(adapter.id, player);
    },
    excludeBest(player) {
      const top = countedGames(player).filter(game => !game.run.excluded)
        .reduce<Game | null>((most, game) => !most || game.score > most.score ? game : most, null);
      if (!top) return null;
      db.prepare(`UPDATE ${table} SET excluded = 1 WHERE player = ? AND run_id = ?`).run(player, top.run.run_id);
      rebuild(player);
      return top.score;
    },
    profileExtras,
    init() {
      moveExcludedRuns();
      config.init?.();
    },
  };

  return { adapter, sql, tiers: TIERS, rebuild, refreshStreaks, finishStaleRuns };
}
