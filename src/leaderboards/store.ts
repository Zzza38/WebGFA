// Leaderboard storage: current value per (board, stat, category, player), snapshots over time for the graphs,
// moderation flags, resets, and which boards are switched on. Players are analytics player keys:
// "account:<username>" or "guest:<hash>". Guests are stored (so nothing is lost when they sign up) but
// never shown publicly. `board` is an adapter id: a game without an adapter has no board.
// `cat` is "" or a JSON array of the stat's category values in dim order (version first), e.g. ["Slope v1.2"].
import { db } from "../database.js";
import type { Adapter, Dim, Reading, Readings, StatDef } from "./types.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS lb_current (
    board TEXT NOT NULL,
    stat TEXT NOT NULL,
    cat TEXT NOT NULL DEFAULT '',
    player TEXT NOT NULL,
    value REAL NOT NULL,
    updated_at INTEGER NOT NULL,
    first_at INTEGER NOT NULL,
    PRIMARY KEY (board, stat, cat, player)
  );
  CREATE INDEX IF NOT EXISTS idx_lb_current_player ON lb_current(player, board);

  CREATE TABLE IF NOT EXISTS lb_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    board TEXT NOT NULL,
    stat TEXT NOT NULL,
    cat TEXT NOT NULL DEFAULT '',
    player TEXT NOT NULL,
    value REAL NOT NULL,
    at INTEGER NOT NULL,
    ref TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_lb_snapshots_stat ON lb_snapshots(board, stat, at);
  CREATE INDEX IF NOT EXISTS idx_lb_snapshots_player ON lb_snapshots(player, board, stat, at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_lb_snapshots_ref ON lb_snapshots(board, stat, cat, player, ref) WHERE ref IS NOT NULL;

  -- stat '*' is the player's whole entry on that board (an admin removal).
  CREATE TABLE IF NOT EXISTS lb_flags (
    board TEXT NOT NULL,
    player TEXT NOT NULL,
    stat TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('flagged', 'removed', 'approved')),
    reason TEXT NOT NULL DEFAULT '',
    value REAL,
    at INTEGER NOT NULL,
    by TEXT,
    PRIMARY KEY (board, player, stat)
  );
  CREATE INDEX IF NOT EXISTS idx_lb_flags_status ON lb_flags(status, at);

  -- After an admin reset, a save-based stat ignores the save until it changes from this value.
  -- stat '*' marks a player whose recorded games were reset, so an old save can't bring them back.
  CREATE TABLE IF NOT EXISTS lb_resets (
    board TEXT NOT NULL,
    player TEXT NOT NULL,
    stat TEXT NOT NULL,
    cat TEXT NOT NULL DEFAULT '',
    baseline REAL,
    at INTEGER NOT NULL,
    PRIMARY KEY (board, player, stat, cat)
  );

  CREATE TABLE IF NOT EXISTS lb_boards (
    board TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    updated_at INTEGER NOT NULL,
    by TEXT
  );

  -- Hash of the last save each catalog entry's adapter read, so a startup pass only re-reads saves that changed.
  CREATE TABLE IF NOT EXISTS lb_save_seen (
    game TEXT NOT NULL,
    player TEXT NOT NULL,
    hash TEXT NOT NULL,
    PRIMARY KEY (game, player)
  );
`);

let version = 1;
/** Bumped on every write, so cached boards in this process know to rebuild. */
export function dataVersion() { return version; }
export function touch() { version++; }
/** Public boards never show guests, so a guest's new score doesn't need them rebuilt. */
function touchFor(player: string) { if (!player.startsWith("guest:")) touch(); }

/** The most rows one player can have on a board. Category names come from saves, so a made-up one could add thousands. */
const MAX_CATEGORIES = 1000;

const sql = {
  current: db.prepare("SELECT value FROM lb_current WHERE board = ? AND stat = ? AND cat = ? AND player = ?"),
  putCurrent: db.prepare(`
    INSERT INTO lb_current (board, stat, cat, player, value, updated_at, first_at) VALUES (@board, @stat, @cat, @player, @value, @at, @at)
    ON CONFLICT(board, stat, cat, player) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `),
  countRows: db.prepare("SELECT count(*) FROM lb_current WHERE board = ? AND player = ?").pluck(),
  snapshotSince: db.prepare(`SELECT id, value, at FROM lb_snapshots WHERE board = ? AND stat = ? AND cat = ? AND player = ? AND at >= ? AND ref IS NULL
    ORDER BY at DESC, id DESC LIMIT 1`),
  raiseSnapshot: db.prepare("UPDATE lb_snapshots SET value = ? WHERE id = ?"),
  dropSnapshots: db.prepare("DELETE FROM lb_snapshots WHERE board = ? AND stat = ? AND cat = ? AND player = ?"),
  snapshot: db.prepare("INSERT INTO lb_snapshots (board, stat, cat, player, value, at, ref) VALUES (?, ?, ?, ?, ?, ?, ?)"),
  snapshotRef: db.prepare(`
    INSERT INTO lb_snapshots (board, stat, cat, player, value, at, ref) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(board, stat, cat, player, ref) WHERE ref IS NOT NULL DO UPDATE SET value = excluded.value, at = excluded.at
  `),
  flag: db.prepare("SELECT status, value FROM lb_flags WHERE board = ? AND player = ? AND stat = ?"),
  putFlag: db.prepare(`
    INSERT INTO lb_flags (board, player, stat, status, reason, value, at, by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(board, player, stat) DO UPDATE SET status = excluded.status, reason = excluded.reason,
      value = excluded.value, at = excluded.at, by = excluded.by
  `),
  reset: db.prepare("SELECT baseline FROM lb_resets WHERE board = ? AND player = ? AND stat = ? AND cat = ?"),
  clearReset: db.prepare("DELETE FROM lb_resets WHERE board = ? AND player = ? AND stat = ? AND cat = ?"),
  playerRows: db.prepare("SELECT stat, cat, value, updated_at FROM lb_current WHERE board = ? AND player = ?"),
};

// ---------- Categories ----------

/** The dims a stat really has on its board: a version filter first when the board has several catalog entries. */
export function dimsOf(adapter: Pick<Adapter, "games" | "versions"> | undefined, stat: Pick<StatDef, "dims">): Dim[] {
  const dims: Dim[] = [];
  // Copies of one game that share a save (same version label) are one version, so they get no filter.
  const versions = [...new Set(adapter?.games.map(entry => entry.version ?? entry.name) ?? [])];
  if (versions.length > 1) {
    dims.push({
      id: "version", label: adapter?.versions?.label ?? "Version", all: adapter?.versions?.comparable !== false,
      order: versions,
    });
  }
  return [...dims, ...(stat.dims ?? [])];
}

export function catKey(values: string[]): string {
  return values.length ? JSON.stringify(values) : "";
}

export function catValues(key: string): string[] {
  if (!key) return [];
  try {
    const value = JSON.parse(key);
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
}

const cleanCat = (value: unknown) => typeof value === "string" || typeof value === "number"
  ? String(value).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80) : "";

/** Turns an adapter's readings into (stat, cat, value) rows. Readings missing a category value are dropped. */
export function normalizeReadings(adapter: Adapter, readings: Readings, version: string): { stat: StatDef; cat: string; value: number }[] {
  const list: Reading[] = Array.isArray(readings) ? readings : Object.entries(readings).map(([stat, value]) => ({ stat, value }));
  const out: { stat: StatDef; cat: string; value: number }[] = [];
  for (const reading of list) {
    if (out.length >= MAX_CATEGORIES) break;
    const stat = adapter.stats.find(entry => entry.id === reading?.stat);
    if (!stat || stat.ratio || typeof reading.value !== "number" || !Number.isFinite(reading.value)) continue;
    const values: string[] = [];
    let complete = true;
    for (const dim of dimsOf(adapter, stat)) {
      const value = dim.id === "version" ? version : cleanCat(reading.cat?.[dim.id]);
      if (!value) complete = false;
      values.push(value);
    }
    if (complete) out.push({ stat, cat: catKey(values), value: reading.value });
  }
  return out;
}

// ---------- Writing values ----------

function sameNumber(a: number, b: number) {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

/** Why a value can't be believed, or null when it's fine. */
export function boundsProblem(stat: StatDef, value: number, previous?: number): string | null {
  const bounds = stat.bounds;
  if (!Number.isFinite(value)) return "Not a number";
  if (!bounds) return null;
  if (bounds.integer && !Number.isInteger(value)) return "Not a whole number";
  if (bounds.min !== undefined && value < bounds.min) return `Below ${bounds.min}`;
  if (bounds.max !== undefined && value > bounds.max) return `Above the believable max (${bounds.max})`;
  if (bounds.maxJump !== undefined && previous !== undefined && Math.abs(value - previous) > bounds.maxJump) {
    return `Jumped by ${+Math.abs(value - previous).toPrecision(4)} at once (limit ${bounds.maxJump})`;
  }
  return bounds.check?.(value) ?? null;
}

function flagIfNeeded(board: string, player: string, stat: StatDef, value: number, previous: number | undefined, at: number) {
  const problem = boundsProblem(stat, value, previous);
  if (!problem) return;
  const existing = sql.flag.get(board, player, stat.id) as { status: string; value: number | null } | undefined;
  // An admin approved this player's value; only something beyond it (a faster time, a higher score) gets flagged again.
  if (existing?.status === "approved" && existing.value !== null &&
      (stat.sort === "asc" ? value >= existing.value : Math.abs(value) <= Math.abs(existing.value))) return;
  sql.putFlag.run(board, player, stat.id, "flagged", problem, value, at, null);
}

/** One category's stored value after a new reading, by the stat's `keep` rule. */
export function combine(rule: StatDef["keep"], stored: number | undefined, next: number) {
  if (stored === undefined) return next;
  if (rule === "max") return Math.max(stored, next);
  if (rule === "min") return Math.min(stored, next);
  return next;
}

/**
 * Idle games raise a best every minute, so a better value within the same clock hour replaces the last snapshot's value
 * instead of adding a row. Weeks and months start on the hour, so their boards don't change.
 */
function raisedThisHour(board: string, player: string, stat: StatDef, cat: string, value: number, at: number) {
  if ((stat.keep !== "max" && stat.keep !== "min") || boundsProblem(stat, value)) return false;
  const last = sql.snapshotSince.get(board, stat.id, cat, player, new Date(at).setMinutes(0, 0, 0)) as { id: number; value: number; at: number } | undefined;
  if (!last || last.at > at || combine(stat.keep, last.value, value) !== value) return false;
  sql.raiseSnapshot.run(value, last.id);
  return true;
}

function writeValue(board: string, player: string, stat: StatDef, cat: string, value: number, at: number) {
  const current = sql.current.get(board, stat.id, cat, player) as { value: number } | undefined;
  if (current && sameNumber(current.value, value)) return false;
  flagIfNeeded(board, player, stat, value, current?.value, at);
  if (!current || !raisedThisHour(board, player, stat, cat, value, at)) sql.snapshot.run(board, stat.id, cat, player, value, at, null);
  sql.putCurrent.run({ board, stat: stat.id, cat, player, value, at });
  return true;
}

function updateRatios(adapter: Adapter, player: string, at: number) {
  for (const stat of adapter.stats) {
    if (!stat.ratio) continue;
    const [top, bottom] = stat.ratio;
    const tops = db.prepare("SELECT cat, value FROM lb_current WHERE board = ? AND stat = ? AND player = ?").all(adapter.id, top, player) as { cat: string; value: number }[];
    for (const row of tops) {
      const under = (sql.current.get(adapter.id, bottom, row.cat, player) as { value: number } | undefined)?.value;
      if (under) writeValue(adapter.id, player, stat, row.cat, row.value / under, at);
    }
  }
}

/** Readings from a save (or a guest's report). Applies keep rules, resets and sanity bounds, then snapshots changes. */
export const observe = db.transaction((adapter: Adapter, player: string, readings: Readings, version: string, at = Date.now()) => {
  let changed = false;
  let rows = sql.countRows.get(adapter.id, player) as number;
  for (const { stat, cat, value: raw } of normalizeReadings(adapter, readings, version)) {
    const reset = sql.reset.get(adapter.id, player, stat.id, cat) as { baseline: number | null } | undefined;
    if (reset) {
      if (reset.baseline !== null && sameNumber(reset.baseline, raw)) continue;
      sql.clearReset.run(adapter.id, player, stat.id, cat);
    }
    const stored = (sql.current.get(adapter.id, stat.id, cat, player) as { value: number } | undefined)?.value;
    if (stored === undefined && ++rows > MAX_CATEGORIES) continue;
    // A reading that's out of bounds is kept (and flagged) as read, not folded into a best.
    const next = boundsProblem(stat, raw) ? raw : combine(stat.keep, stored, raw);
    if (writeValue(adapter.id, player, stat, cat, next, at)) changed = true;
  }
  if (changed) {
    updateRatios(adapter, player, at);
    touchFor(player);
  }
  return changed;
});

export interface SeriesPoint { stat: string; cat?: string; value: number; at: number; ref: string }

/** Server adapters rebuild a player's whole history from their own records: snapshots and current values. */
export const replacePlayer = db.transaction((adapter: Adapter, player: string, points: SeriesPoint[],
  finals: { stat: string; cat?: string; value: number; at: number }[]) => {
  const board = adapter.id;
  // A new game only adds its own points, so the snapshots already stored are compared, not written again.
  const key = (row: { stat: string; cat: string; ref: string | null }) => JSON.stringify([row.stat, row.cat, row.ref]);
  const old = new Map<string, { id: number; value: number; at: number }>();
  const leftover = new Set<number>();
  for (const row of db.prepare("SELECT id, stat, cat, value, at, ref FROM lb_snapshots WHERE board = ? AND player = ?").all(board, player) as
    { id: number; stat: string; cat: string; value: number; at: number; ref: string | null }[]) {
    leftover.add(row.id);
    if (row.ref !== null) old.set(key(row), row);
  }
  db.prepare("DELETE FROM lb_current WHERE board = ? AND player = ?").run(board, player);
  const byId = new Map(adapter.stats.map(stat => [stat.id, stat]));
  const firstAt = new Map<string, number>();
  for (const point of points) {
    const cat = point.cat ?? "";
    const same = old.get(key({ stat: point.stat, cat, ref: point.ref }));
    if (same) leftover.delete(same.id);
    if (!same || same.value !== point.value || same.at !== point.at) sql.snapshotRef.run(board, point.stat, cat, player, point.value, point.at, point.ref);
    if (!firstAt.has(point.stat + cat)) firstAt.set(point.stat + cat, point.at);
    const stat = byId.get(point.stat);
    if (stat && !stat.ratio) flagIfNeeded(board, player, stat, point.value, undefined, point.at);
  }
  const drop = db.prepare("DELETE FROM lb_snapshots WHERE id = ?");
  for (const id of leftover) drop.run(id);
  for (const final of finals) {
    const stat = byId.get(final.stat);
    if (!stat) continue;
    const cat = final.cat ?? "";
    db.prepare("INSERT INTO lb_current (board, stat, cat, player, value, updated_at, first_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(board, stat.id, cat, player, final.value, final.at, firstAt.get(stat.id + cat) ?? final.at);
    if (!stat.ratio) flagIfNeeded(board, player, stat, final.value, undefined, final.at);
  }
  touchFor(player);
});

export interface PlayerRow { stat: string; cat: string; value: number; updated_at: number }

/** Every stored value this player has on a board. */
export function playerRows(board: string, player: string): PlayerRow[] {
  return sql.playerRows.all(board, player) as PlayerRow[];
}

export function lastSaveHash(game: string, player: string): string | undefined {
  return (db.prepare("SELECT hash FROM lb_save_seen WHERE game = ? AND player = ?").get(game, player) as { hash: string } | undefined)?.hash;
}

export function rememberSaveHash(game: string, player: string, hash: string) {
  db.prepare(`INSERT INTO lb_save_seen (game, player, hash) VALUES (?, ?, ?)
    ON CONFLICT(game, player) DO UPDATE SET hash = excluded.hash`).run(game, player, hash);
}

// ---------- Boards switched on or off ----------

export function boardEnabled(board: string): boolean {
  const row = db.prepare("SELECT enabled FROM lb_boards WHERE board = ?").get(board) as { enabled: number } | undefined;
  return row ? row.enabled === 1 : true;
}

export function disabledBoards(): Set<string> {
  return new Set((db.prepare("SELECT board FROM lb_boards WHERE enabled = 0").all() as { board: string }[]).map(row => row.board));
}

export function setBoardEnabled(board: string, enabled: boolean, by: string) {
  db.prepare(`INSERT INTO lb_boards (board, enabled, updated_at, by) VALUES (?, ?, ?, ?)
    ON CONFLICT(board) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at, by = excluded.by`)
    .run(board, enabled ? 1 : 0, Date.now(), by);
  touch();
}

// ---------- Moderation ----------

export interface FlagRow { board: string; player: string; stat: string; status: string; reason: string; value: number | null; at: number; by: string | null }

export function listFlags(): FlagRow[] {
  // A removed player's flagged values wait until the player is back.
  return db.prepare(`SELECT * FROM lb_flags f WHERE status IN ('flagged', 'removed') AND player LIKE 'account:%'
    AND NOT (status = 'flagged' AND EXISTS (SELECT 1 FROM lb_flags r WHERE r.board = f.board AND r.player = f.player AND r.stat = '*' AND r.status = 'removed'))
    ORDER BY at DESC LIMIT 500`).all() as FlagRow[];
}

/** Takes a player's whole entry on a board off the public board. */
export function removeEntry(board: string, player: string, by: string, reason = "Removed by an admin") {
  sql.putFlag.run(board, player, "*", "removed", reason, null, Date.now(), by);
  touch();
}

/** Puts an entry back: undoes a removal and approves anything that was flagged, at its current value (the best one). */
export const restoreEntry = db.transaction((board: string, player: string, by: string, stats: StatDef[], stat?: string) => {
  const now = Date.now();
  const one = stat && stat !== "*";
  if (!one) db.prepare("DELETE FROM lb_flags WHERE board = ? AND player = ? AND stat = '*'").run(board, player);
  const flagged = db.prepare(`SELECT stat, value FROM lb_flags WHERE board = ? AND player = ? AND status = 'flagged'${one ? " AND stat = ?" : ""}`)
    .all(...(one ? [board, player, stat] : [board, player])) as { stat: string; value: number | null }[];
  for (const row of flagged) {
    const values = (db.prepare("SELECT value FROM lb_current WHERE board = ? AND player = ? AND stat = ?").all(board, player, row.stat) as { value: number }[])
      .map(entry => entry.value);
    if (row.value !== null) values.push(row.value);
    const lowerIsBetter = stats.find(entry => entry.id === row.stat)?.sort === "asc";
    const approved = lowerIsBetter ? (values.length ? values.reduce((a, b) => Math.min(a, b)) : null)
      : values.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    sql.putFlag.run(board, player, row.stat, "approved", "Approved by an admin", approved, now, by);
  }
  touch();
});

/** Clears one stat (every category) for a save-based board. The next save only counts once it differs. */
export const resetStat = db.transaction((board: string, player: string, stat: string) => {
  const now = Date.now();
  for (const row of db.prepare("SELECT cat, value FROM lb_current WHERE board = ? AND player = ? AND stat = ?").all(board, player, stat) as { cat: string; value: number }[]) {
    db.prepare(`INSERT INTO lb_resets (board, player, stat, cat, baseline, at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(board, player, stat, cat) DO UPDATE SET baseline = excluded.baseline, at = excluded.at`).run(board, player, stat, row.cat, row.value, now);
  }
  for (const table of ["lb_current", "lb_snapshots", "lb_flags"]) {
    db.prepare(`DELETE FROM ${table} WHERE board = ? AND player = ? AND stat = ?`).run(board, player, stat);
  }
  touch();
});

/**
 * Clears everything a player has on one board (server adapters reset their own records first).
 * An admin's removal and the mark that their games were reset (both stat '*') stay.
 */
export const clearPlayer = db.transaction((board: string, player: string) => {
  for (const table of ["lb_current", "lb_snapshots", "lb_flags", "lb_resets"]) {
    db.prepare(`DELETE FROM ${table} WHERE board = ? AND player = ? AND stat != '*'`).run(board, player);
  }
  touchFor(player);
});

/** Remembers that an admin cleared this player's recorded games. */
export function markGamesReset(board: string, player: string) {
  db.prepare("INSERT OR REPLACE INTO lb_resets (board, player, stat, cat, baseline, at) VALUES (?, ?, '*', '', NULL, ?)").run(board, player, Date.now());
}

export function gamesWereReset(board: string, player: string) {
  return sql.reset.get(board, player, "*", "") !== undefined;
}

// ---------- Guests ----------

/** Moves a guest's save-based stats to an account. Bests take the better value, counts add up, snapshots keep their times. */
export const mergeSaveStats = db.transaction((adapter: Adapter, guest: string, account: string) => {
  const board = adapter.id;
  const allRows = playerRows(board, guest);
  if (!allRows.length) return;
  const now = Date.now();
  const guestRows = allRows.filter(row => {
    const stat = adapter.stats.find(entry => entry.id === row.stat);
    // An admin reset this value. The game's own storage still had it after logging out, so it isn't a new score.
    // The reset stays: the account's save can hold the same value too.
    const reset = sql.reset.get(board, account, row.stat, row.cat) as { baseline: number | null } | undefined;
    const wasReset = typeof reset?.baseline === "number" && sameNumber(reset.baseline, row.value);
    // Without a best to keep, the account's own value wins, so the guest's history isn't part of it either.
    const accountWins = (stat?.merge ?? stat?.keep ?? "latest") === "latest" && sql.current.get(board, row.stat, row.cat, account) !== undefined;
    if (wasReset || accountWins) sql.dropSnapshots.run(board, row.stat, row.cat, guest);
    return !wasReset && !accountWins;
  });
  db.prepare("UPDATE lb_snapshots SET player = ? WHERE board = ? AND player = ?").run(account, board, guest);
  for (const row of guestRows) {
    const stat = adapter.stats.find(entry => entry.id === row.stat);
    if (!stat || stat.ratio) continue;
    const theirs = (sql.current.get(board, row.stat, row.cat, account) as { value: number } | undefined)?.value;
    const rule = stat.merge ?? stat.keep ?? "latest";
    const value = theirs === undefined ? row.value
      : rule === "max" ? Math.max(row.value, theirs)
      : rule === "min" ? Math.min(row.value, theirs)
      : rule === "sum" ? row.value + theirs
      : theirs;
    if (theirs !== undefined && sameNumber(theirs, value)) continue;
    if (theirs !== undefined) sql.snapshot.run(board, row.stat, row.cat, account, value, now, null);
    // The guest's flags don't move over, so check the value again. No previous value: a whole history arriving at once isn't a jump.
    flagIfNeeded(board, account, stat, value, undefined, now);
    sql.putCurrent.run({ board, stat: row.stat, cat: row.cat, player: account, value, at: theirs === undefined ? row.updated_at : now });
  }
  updateRatios(adapter, account, now);
  for (const table of ["lb_current", "lb_flags", "lb_resets"]) {
    db.prepare(`DELETE FROM ${table} WHERE board = ? AND player = ?`).run(board, guest);
  }
  db.prepare("DELETE FROM lb_save_seen WHERE player = ?").run(guest);
  touch();
});
