// Read-only analytics for the admin panel. Everything here aggregates in SQL and returns
// compact JSON; the browser only draws it. Sources:
// - analytics_hours: hourly plays / active ms per player and game, since metadata.analytics_since
// - taste_sessions: one row per game page view (start time, first input, active ms)
// - user_game_activity: all-time plays and focused playtime per player and game
// - rec_* tables: recommendation feedback, impressions, lane choices and clicks
// Reads go through the counted_* views, which leave out test accounts (see test_players in database.ts).
import type { FastifyReply } from "fastify";
import catalog from "./catalog.js";
import { db, hasRole, isTestAccount, users } from "./database.js";
import { buildFeed, describeTaste } from "./recommendations.js";
import { allowedTools } from "./recommendation-api.js";
import { localMidnight, toolHoursSince, validTimeZone, zoneOffset } from "./player-analytics.js";
import "./taste-activity.js";

const hour = 3_600_000;
const day = 24 * hour;
const pageSize = 25;

db.exec(`
  CREATE INDEX IF NOT EXISTS analytics_player ON analytics_hours(player, bucket);
  CREATE INDEX IF NOT EXISTS analytics_game ON analytics_hours(game, bucket);
  CREATE INDEX IF NOT EXISTS taste_player_started ON taste_sessions(player, started_at DESC);
  -- Dates sit behind each account's old backup in the row, so counting new accounts without this reads every backup.
  CREATE INDEX IF NOT EXISTS idx_users_creation_date ON users(creation_date);
`);

type Query = Record<string, unknown>;
type Num = number | null;

function since() {
  const row = db.prepare("SELECT value FROM metadata WHERE key='analytics_since'").get() as { value: string } | undefined;
  return row ? Number(row.value) : Date.now();
}

function sessionsSince() {
  return (db.prepare("SELECT min(started_at) AS t FROM counted_taste_sessions").get() as { t: Num }).t;
}

function readDays(q: Query, allowAll = false): number | "all" {
  if (allowAll && q.days === "all") return "all";
  const days = Number(q.days ?? 30);
  return [7, 30, 90].includes(days) ? days : 30;
}

// The browser sends its IANA zone; every day boundary below is local midnight there.
function readZone(q: Query) {
  return validTimeZone(q.tz) ? q.tz : "UTC";
}

type Range = [start: number, end: number];

// The last `days` local calendar days ending with today, oldest first. A day can be 23 or 25 h
// long around daylight-saving changes, so each edge comes from localMidnight, never from +24 h.
function localDays(days: number, zone: string, now = Date.now()): Range[] {
  let end = localMidnight(localMidnight(now, zone) + day + 2 * hour, zone);
  const out: Range[] = [];
  while (out.length < days) {
    const start = localMidnight(end - 1, zone);
    out.unshift([start, end]);
    end = start;
  }
  return out;
}

function slotsFor(ranges: Range[], from: number) {
  return ranges.map(([start, end]) => ({ start, end, available: end > from }));
}

// Groups counted_hours rows into the given local days in SQL. `i` is the index into ranges.
// CROSS JOIN makes SQLite go day by day through the index, instead of checking every day for every row.
function byDay<T>(ranges: Range[], columns: string, where = "", params: Record<string, unknown> = {}, groupExtra = "") {
  return db.prepare(`WITH d(i, s, e) AS (
      SELECT CAST(key AS INTEGER), json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(@days))
    SELECT d.i AS i, ${columns} FROM d CROSS JOIN counted_hours a ON a.bucket >= d.s AND a.bucket < d.e
    ${where ? "AND " + where : ""} GROUP BY d.i${groupExtra}`).all({ ...params, days: JSON.stringify(ranges) }) as (T & { i: number })[];
}

function dayIndex(ranges: Range[], t: number) {
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t < ranges[mid][0]) hi = mid - 1;
    else if (t >= ranges[mid][1]) lo = mid + 1;
    else return mid;
  }
  return -1;
}

export function playerLabel(key: string) {
  if (key.startsWith("account:")) return { kind: "account" as const, name: key.slice(8), short: key.slice(8) };
  return { kind: "guest" as const, name: "Guest " + key.slice(6, 12), short: key.slice(6, 12) };
}

const validKey = (key: unknown): key is string =>
  typeof key === "string" && (/^account:.{1,64}$/s.test(key) || /^guest:[\da-f]{64}$/.test(key));

function accountInfo(keys: string[]) {
  const names = keys.filter(k => k.startsWith("account:")).map(k => k.slice(8));
  const map = new Map<string, { created: string | null; admin: boolean; test: boolean }>();
  for (let i = 0; i < names.length; i += 500) {
    const chunk = names.slice(i, i + 500);
    const rows = db.prepare(`SELECT username, creation_date, permissions FROM users WHERE username IN (${chunk.map(() => "?").join(",")})`)
      .all(...chunk) as { username: string; creation_date: string | null; permissions: string }[];
    for (const r of rows) map.set(r.username, { created: r.creation_date, admin: hasRole(r, "admin"), test: isTestAccount(r) });
  }
  return map;
}

function describePlayers<T extends { player: string }>(rows: T[]) {
  const info = accountInfo(rows.map(r => r.player));
  return rows.map(r => {
    const label = playerLabel(r.player);
    return { ...r, ...label, exists: label.kind === "guest" || info.has(label.name),
      admin: info.get(label.name)?.admin ?? false, test: info.get(label.name)?.test ?? false };
  });
}

// ---------- Overview ----------

function periodTotals(start: number, end: number) {
  return db.prepare(`SELECT coalesce(sum(plays),0) AS plays, coalesce(sum(ms),0) AS ms, count(DISTINCT player) AS players,
      count(DISTINCT CASE WHEN player LIKE 'guest:%' THEN player END) AS guests, count(DISTINCT game) AS games
    FROM counted_hours WHERE bucket >= ? AND bucket < ?`).get(start, end) as
    { plays: number; ms: number; players: number; guests: number; games: number };
}

function newAccounts(start: number, end: number) {
  return (db.prepare(`SELECT creation_date AS c FROM users WHERE creation_date >= ? AND creation_date < ?
      AND username NOT IN (SELECT username FROM test_players)`)
    .all(new Date(start).toISOString(), new Date(end).toISOString()) as { c: string }[]).map(r => Date.parse(r.c));
}

// Weekday x hour of active playtime in the viewer's zone. Hour sums add up, so SQL groups by
// UTC hour and each hour is placed by its own local offset (correct on both sides of a DST change).
function heatmap(zone: string, where: string, ...args: unknown[]) {
  const cells = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const rows = db.prepare(`SELECT bucket, sum(ms) AS ms FROM counted_hours WHERE ${where} GROUP BY bucket`).all(...args) as
    { bucket: number; ms: number }[];
  for (const r of rows) {
    const local = new Date(r.bucket + zoneOffset(r.bucket, zone));
    cells[local.getUTCDay()][local.getUTCHours()] += r.ms;
  }
  return cells;
}

export function overview(q: Query) {
  const days = readDays(q) as number;
  const zone = readZone(q);
  const from = since();
  const ranges = localDays(days, zone);
  const [start, end] = [ranges[0][0], ranges.at(-1)![1]];
  const rows = new Map(byDay<{ plays: number; ms: number; players: number; guests: number }>(ranges,
    `sum(a.plays) AS plays, sum(a.ms) AS ms, count(DISTINCT a.player) AS players,
     count(DISTINCT CASE WHEN a.player LIKE 'guest:%' THEN a.player END) AS guests`).map(r => [r.i, r]));
  const signups = newAccounts(start, end);
  const signupDays = new Array(days).fill(0);
  for (const t of signups) { const i = dayIndex(ranges, t); if (i >= 0) signupDays[i]++; }
  const series = slotsFor(ranges, from).map((slot, i) => {
    const r = rows.get(i);
    if (!slot.available) return { ...slot, plays: null, ms: null, players: null, guests: null, accounts: null, signups: signupDays[i] };
    return { ...slot, plays: r?.plays ?? 0, ms: r?.ms ?? 0, players: r?.players ?? 0, guests: r?.guests ?? 0,
      accounts: (r?.players ?? 0) - (r?.guests ?? 0), signups: signupDays[i] };
  });
  const games = db.prepare(`SELECT game AS name, sum(plays) AS plays, sum(ms) AS ms, count(DISTINCT player) AS players
    FROM counted_hours WHERE bucket >= ? AND bucket < ? GROUP BY game`).all(start, end) as
    { name: string; plays: number; ms: number; players: number }[];
  const topPlayers = describePlayers(db.prepare(`SELECT player, sum(plays) AS plays, sum(ms) AS ms, count(DISTINCT game) AS games, max(bucket) AS last
    FROM counted_hours WHERE bucket >= ? AND bucket < ? GROUP BY player ORDER BY ms DESC, plays DESC LIMIT 10`).all(start, end) as
    { player: string; plays: number; ms: number; games: number; last: number }[]);
  const totals = periodTotals(start, end);
  // Compare with the same number of local days just before, only when tracking covered most of them.
  const prevStart = localDays(days, zone, start - 1)[0][0];
  const previous = prevStart >= from - day ? periodTotals(prevStart, start) : null;
  // Popup signups that never entered their code still have a row.
  const accounts = (db.prepare(`SELECT count(*) AS n FROM users WHERE username NOT IN (SELECT username FROM test_players)
    AND username <> 'guest' AND (creation_id IS NULL OR creation_id NOT LIKE 'signup:%')`).get() as { n: number }).n;
  return {
    days, zone, since: from, sessionsSince: sessionsSince(), series,
    totals: { ...totals, accounts: totals.players - totals.guests, signups: signups.length, totalAccounts: accounts },
    previous: previous && { ...previous, accounts: previous.players - previous.guests, signups: newAccounts(prevStart, start).length },
    topByPlays: [...games].sort((a, b) => b.plays - a.plays || b.ms - a.ms).slice(0, 10).map(withUrl),
    topByTime: [...games].sort((a, b) => b.ms - a.ms || b.plays - a.plays).slice(0, 10).map(withUrl),
    topPlayers,
    heatmap: heatmap(zone, "bucket >= ? AND bucket < ?", start, end),
  };
}

function withUrl<T extends { name: string }>(row: T) {
  return { ...row, url: catalog.games[row.name] ?? null };
}

// ---------- Players table ----------

const playerSorts: Record<string, string> = { toolMs: "toolMs", opens: "opens", plays: "plays", ms: "ms", games: "games", last: "last", name: "player COLLATE NOCASE" };

export function players(q: Query) {
  const days = readDays(q, true);
  const zone = readZone(q);
  const sort = playerSorts[String(q.sort)] ?? "ms";
  const dir = q.dir === "asc" ? "ASC" : "DESC";
  const page = Math.max(0, Math.min(10_000, Number.parseInt(String(q.page ?? 0), 10) || 0));
  const kind = q.kind === "guest" ? "guest:%" : q.kind === "account" ? "account:%" : "%";
  const search = String(q.q ?? "").slice(0, 80).trim().toLowerCase();
  const like = "%" + search.replace(/[\\%_]/g, c => "\\" + c) + "%";
  // Search account names and whole guest ids. The word "guest" only counts when the search starts with it, or "st" would find every guest.
  const filters = `WHERE p LIKE @kind AND lower(CASE WHEN p LIKE 'guest:%' THEN @guestWord || substr(p, 7) ELSE substr(p, 9) END)
    LIKE @like ESCAPE '\\'`;
  let source: string, tools: string;
  const params: Record<string, unknown> = { kind, like, guestWord: search.startsWith("guest") ? "guest " : "", limit: pageSize, offset: page * pageSize };
  if (days === "all") {
    source = `SELECT player_key AS p, sum(plays) AS plays, sum(playtime_ms) AS ms, count(*) AS games, max(last_counted_at) AS last
      FROM counted_game_activity GROUP BY player_key`;
    tools = `SELECT player AS p, sum(opens) AS opens, max(last_at) AS last FROM rec_tools
      WHERE player NOT IN (SELECT player_key FROM test_players) GROUP BY player`;
  } else {
    const ranges = localDays(days, zone);
    Object.assign(params, { start: ranges[0][0], end: ranges.at(-1)![1] });
    source = `SELECT player AS p, sum(plays) AS plays, sum(ms) AS ms, count(DISTINCT game) AS games, max(bucket) AS last
      FROM counted_hours WHERE bucket >= @start AND bucket < @end GROUP BY player`;
    tools = `SELECT player AS p, sum(opens) AS opens, max(bucket) AS last FROM counted_tool_hours
      WHERE bucket >= @start AND bucket < @end GROUP BY player`;
  }
  // The hourly tables only know the hour someone was last active. The player panel has the exact time, so show that here too.
  // Looking it up takes a moment per player, so all of them only get one when it decides the order.
  const exact = days === "all" ? "last" : `max(last, coalesce((SELECT max(last_at) FROM counted_taste_sessions WHERE player = found.player), 0),
    coalesce((SELECT max(last_at) FROM rec_tools WHERE player = found.player), 0))`;
  const rows = db.prepare(`WITH gameTotals AS (${source}), toolTotals AS (${tools}),
    toolTime AS (SELECT player AS p, sum(ms) AS toolMs FROM counted_tool_hours
      ${days === "all" ? "" : "WHERE bucket >= @start AND bucket < @end"} GROUP BY player),
    found AS (SELECT p AS player, coalesce(plays,0) AS plays, coalesce(ms,0) AS ms, coalesce(games,0) AS games,
      coalesce(opens,0) AS opens, coalesce(toolMs,0) AS toolMs,
      max(coalesce(gameTotals.last,0),coalesce(toolTotals.last,0)) AS last, count(*) OVER () AS total
    FROM gameTotals FULL JOIN toolTotals USING(p) LEFT JOIN toolTime USING(p) ${filters})
    SELECT player, plays, ms, games, opens, toolMs, ${exact} AS last, total
    FROM found ORDER BY ${sort === "last" ? exact : sort} ${dir}, player LIMIT @limit OFFSET @offset`).all(params) as
    { player: string; plays: number; ms: number; games: number; opens: number; toolMs: number; last: number; total: number }[];
  return { days, page, pageSize, total: rows[0]?.total ?? 0, rows: describePlayers(rows.map(({ total, ...r }) => r)) };
}

// ---------- Games table ----------

export function games(q: Query) {
  const days = readDays(q) as number;
  const zone = readZone(q);
  const ranges = localDays(days, zone);
  const [start, end] = [ranges[0][0], ranges.at(-1)![1]];
  const from = since();
  const map = new Map<string, {
    name: string; url: string | null; inCatalog: boolean; allTime: number; weekly: number; monthly: number; players: number; plays: number; ms: number;
    sessions: number; avgMs: Num; last: Num; windowPlays: number; windowMs: number; windowPlayers: number; trendMs: number[];
  }>();
  const entry = (name: string) => {
    let e = map.get(name);
    if (!e) {
      e = { name, url: catalog.games[name] ?? null, inCatalog: Object.hasOwn(catalog.games, name), allTime: 0, weekly: 0, monthly: 0, players: 0, plays: 0, ms: 0, sessions: 0, avgMs: null,
        last: null, windowPlays: 0, windowMs: 0, windowPlayers: 0, trendMs: new Array(days).fill(0) };
      map.set(name, e);
    }
    return e;
  };
  for (const r of db.prepare("SELECT game_name, url, all_time, weekly, monthly FROM game_popularity").all() as
    { game_name: string; url: string; all_time: number; weekly: number; monthly: number }[]) {
    const e = entry(r.game_name);
    Object.assign(e, { allTime: r.all_time, weekly: r.weekly, monthly: r.monthly });
    e.url ??= r.url;
  }
  for (const r of db.prepare(`SELECT game_name, count(*) AS players, sum(plays) AS plays, sum(playtime_ms) AS ms, max(last_counted_at) AS last
    FROM counted_game_activity GROUP BY game_name`).all() as { game_name: string; players: number; plays: number; ms: number; last: number }[]) {
    Object.assign(entry(r.game_name), { players: r.players, plays: r.plays, ms: r.ms, last: r.last });
  }
  for (const r of db.prepare(`SELECT game, count(*) AS n, avg(active_ms) AS avg, max(last_at) AS last FROM counted_taste_sessions
    WHERE input_at IS NOT NULL AND active_ms > 0 GROUP BY game`).all() as { game: string; n: number; avg: number; last: number }[]) {
    const e = entry(r.game);
    e.sessions = r.n;
    e.avgMs = Math.round(r.avg);
    e.last = Math.max(e.last ?? 0, r.last);
  }
  for (const r of db.prepare(`SELECT game, sum(plays) AS plays, sum(ms) AS ms, count(DISTINCT player) AS players
    FROM counted_hours WHERE bucket >= ? AND bucket < ? GROUP BY game`).all(start, end) as
    { game: string; plays: number; ms: number; players: number }[]) {
    Object.assign(entry(r.game), { windowPlays: r.plays, windowMs: r.ms, windowPlayers: r.players });
  }
  for (const r of byDay<{ game: string; ms: number }>(ranges, "a.game AS game, sum(a.ms) AS ms", "", {}, ", a.game")) {
    entry(r.game).trendMs[r.i] = r.ms;
  }
  const tools = db.prepare(`WITH history AS (
      SELECT name, sum(opens) AS opens, max(last_at) AS last FROM rec_tools
      WHERE player NOT IN (SELECT player_key FROM test_players) GROUP BY name
    ), recent AS (
      SELECT name, sum(ms) AS ms, sum(opens) AS windowOpens, count(DISTINCT player) AS users
      FROM counted_tool_hours WHERE bucket >= ? AND bucket < ? GROUP BY name
    )
    SELECT name, opens, last, coalesce(windowOpens,0) AS windowOpens, coalesce(ms,0) AS ms, coalesce(users,0) AS users
    FROM history LEFT JOIN recent USING(name)`).all(start, end);
  return { days, zone, since: from, sessionsSince: sessionsSince(), slots: slotsFor(ranges, from), games: [...map.values()], tools, toolHoursSince };
}

// ---------- Game detail ----------

export function game(q: Query) {
  const name = String(q.name ?? "");
  if (!name || name.length > 300) return null;
  const days = readDays(q) as number;
  const zone = readZone(q);
  const from = since();
  const ranges = localDays(days, zone);
  const totals = db.prepare(`SELECT count(*) AS players, coalesce(sum(plays),0) AS plays, coalesce(sum(playtime_ms),0) AS ms,
      max(last_counted_at) AS last FROM counted_game_activity WHERE game_name = ?`).get(name) as { players: number; plays: number; ms: number; last: Num };
  const pop = db.prepare("SELECT url, all_time AS allTime, monthly, weekly FROM game_popularity WHERE game_name = ?").get(name) as
    { url: string; allTime: number; monthly: number; weekly: number } | undefined;
  const durations = (db.prepare(`SELECT active_ms AS ms FROM counted_taste_sessions WHERE game = ? AND input_at IS NOT NULL AND active_ms > 0
    ORDER BY active_ms`).all(name) as { ms: number }[]).map(r => r.ms);
  const sessions = {
    count: durations.length,
    avgMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
    medianMs: durations.length ? durations[Math.floor(durations.length / 2)] : null,
  };
  const daily = new Map(byDay<{ plays: number; ms: number; players: number }>(ranges,
    "sum(a.plays) AS plays, sum(a.ms) AS ms, count(DISTINCT a.player) AS players", "a.game = @name", { name }).map(r => [r.i, r]));
  const series = slotsFor(ranges, from).map((slot, i) => {
    const r = daily.get(i);
    return slot.available ? { ...slot, plays: r?.plays ?? 0, ms: r?.ms ?? 0, players: r?.players ?? 0 } : { ...slot, plays: null, ms: null, players: null };
  });
  if (!totals.players && !pop && !durations.length && !daily.size && !Object.hasOwn(catalog.games, name)) return null;
  const topPlayers = describePlayers(db.prepare(`SELECT player_key AS player, plays, playtime_ms AS ms, last_counted_at AS last
    FROM counted_game_activity WHERE game_name = ? ORDER BY playtime_ms DESC, plays DESC LIMIT 25`).all(name) as
    { player: string; plays: number; ms: number; last: number }[]);
  const recent = describePlayers(db.prepare(`SELECT player, started_at AS started, input_at AS input, active_ms AS ms, last_at AS lastAt
    FROM counted_taste_sessions WHERE game = ? AND input_at IS NOT NULL ORDER BY input_at DESC LIMIT 30`).all(name) as
    { player: string; started: number; input: number; ms: number; lastAt: number }[]);
  const alsoPlayed = db.prepare(`SELECT b.game_name AS name, count(*) AS shared, sum(b.playtime_ms) AS ms
    FROM counted_game_activity a JOIN counted_game_activity b ON b.player_key = a.player_key AND b.game_name <> a.game_name
    WHERE a.game_name = ? GROUP BY b.game_name ORDER BY shared DESC, ms DESC LIMIT 10`).all(name) as { name: string; shared: number; ms: number }[];
  return {
    name, url: catalog.games[name] ?? pop?.url ?? null, inCatalog: Object.hasOwn(catalog.games, name), days, zone, since: from,
    sessionsSince: sessionsSince(), totals: { ...totals, ...(pop ?? { allTime: 0, monthly: 0, weekly: 0 }) }, sessions, series,
    topPlayers, recent, alsoPlayed: alsoPlayed.map(withUrl),
    heatmap: heatmap(zone, "game = ?", name),
  };
}

// ---------- Player detail ----------

export function player(q: Query) {
  const key = q.key;
  if (!validKey(key)) return null;
  const zone = readZone(q);
  const from = since();
  const label = playerLabel(key);
  const user = label.kind === "account" ? users.get(label.name) : undefined;
  const gameRows = db.prepare(`SELECT game_name AS name, plays, playtime_ms AS ms, last_counted_at AS last
    FROM counted_game_activity WHERE player_key = ? ORDER BY playtime_ms DESC, plays DESC`).all(key) as
    { name: string; plays: number; ms: number; last: number }[];
  const sessionStats = new Map((db.prepare(`SELECT game, count(*) AS n, sum(active_ms) AS active, max(last_at) AS last
    FROM counted_taste_sessions WHERE player = ? AND input_at IS NOT NULL GROUP BY game`).all(key) as
    { game: string; n: number; active: number; last: number }[]).map(r => [r.game, r]));
  const span = db.prepare(`SELECT min(started_at) AS first, max(last_at) AS last, count(*) AS views,
      count(input_at) AS played, coalesce(sum(active_ms),0) AS active FROM counted_taste_sessions WHERE player = ?`).get(key) as
    { first: Num; last: Num; views: number; played: number; active: number };
  // Buckets are whole hours; counted_at holds the exact time a play was counted, so prefer that.
  const firstRow = db.prepare("SELECT min(counted_at) AS exact, min(bucket) AS hour FROM counted_hours WHERE player = ?").get(key) as { exact: Num; hour: Num };
  const firstHour = firstRow.hour;
  const exactTimes = [span.first, firstRow.exact].filter((t): t is number => t !== null);
  const firstSeen = exactTimes.length ? Math.min(...exactTimes) : firstHour;
  const tools = db.prepare(`SELECT name, opens, last_at AS last,
      (SELECT sum(ms) FROM counted_tool_hours h WHERE h.player = t.player AND h.name = t.name) AS ms
    FROM rec_tools t WHERE player = ? AND player NOT IN (SELECT player_key FROM test_players)
    ORDER BY last DESC`).all(key) as { name: string; opens: number; last: number; ms: Num }[];
  if (!user && !tools.length && !gameRows.length && !span.views && firstHour === null && label.kind === "guest") return null;
  const ranges = localDays(90, zone);
  const daily = new Map(byDay<{ plays: number; ms: number; games: number }>(ranges,
    "sum(a.plays) AS plays, sum(a.ms) AS ms, count(DISTINCT a.game) AS games", "a.player = @key", { key }).map(r => [r.i, r]));
  const series = slotsFor(ranges, from).map((slot, i) => {
    const r = daily.get(i);
    return slot.available ? { ...slot, plays: r?.plays ?? 0, ms: r?.ms ?? 0, games: r?.games ?? 0 } : { ...slot, plays: null, ms: null, games: null };
  });
  const isAdmin = Boolean(user?.permissions.split(",").some(p => p.trim() === "admin"));
  return {
    key, ...label, zone, since: from, sessionsSince: sessionsSince(),
    account: user ? {
      username: user.username, email: user.email, created: user.creation_date, admin: isAdmin, test: isTestAccount(user), coins: user.coins,
      signedIn: Boolean(user.session_id), pending: Boolean(user.creation_id?.startsWith("signup:")),
    } : null,
    deleted: label.kind === "account" && !user,
    totals: {
      plays: gameRows.reduce((a, r) => a + r.plays, 0), ms: gameRows.reduce((a, r) => a + r.ms, 0), games: gameRows.length,
      views: span.views, sessions: span.played, activeMs: span.active,
      firstSeen,
      lastSeen: Math.max(span.last ?? 0, ...gameRows.map(r => r.last), ...tools.map(r => r.last)) || null,
    },
    tools, toolHoursSince,
    games: gameRows.map(r => ({ ...withUrl(r), sessions: sessionStats.get(r.name)?.n ?? 0, activeMs: sessionStats.get(r.name)?.active ?? 0 })),
    series,
    heatmap: heatmap(zone, "player = ?", key),
    taste: { ...taste(key, isAdmin), tools },
  };
}

function taste(key: string, isAdmin: boolean) {
  const profile = describeTaste(key, catalog.games);
  const impressions = db.prepare(`SELECT name, count(*) AS shown, min(at) AS first, max(at) AS last FROM rec_impressions
    WHERE player = ? AND player NOT IN (SELECT player_key FROM test_players) GROUP BY name ORDER BY last DESC LIMIT 40`).all(key) as { name: string; shown: number; first: number; last: number }[];
  const playedAfter = new Set((db.prepare(`SELECT DISTINCT i.name FROM rec_impressions i JOIN counted_taste_sessions t
    ON t.player = i.player AND t.game = i.name AND t.input_at >= i.at WHERE i.player = ?`).all(key) as { name: string }[]).map(r => r.name));
  const clicks = db.prepare(`SELECT name, lane, grp AS "group", from_search AS fromSearch, at FROM rec_clicks
    WHERE player = ? AND player NOT IN (SELECT player_key FROM test_players) ORDER BY at DESC LIMIT 40`).all(key) as { name: string; lane: string; group: string; fromSearch: number; at: number }[];
  const clickSince = (db.prepare("SELECT min(at) AS t FROM rec_clicks").get() as { t: Num }).t;
  let feed: { name: string; reason: string; lane: string; source?: string }[] = [];
  try {
    const built = buildFeed(key, catalog.games, allowedTools(isAdmin), String(Math.floor(Date.now() / hour)));
    feed = built.discoveries.map(({ name, reason, lane, source }) => ({ name, reason, lane, source }));
  } catch { /* An empty catalog or model should not break the admin page. */ }
  return {
    ...profile,
    impressions: impressions.map(i => ({ ...i, playedAfter: playedAfter.has(i.name) })),
    clicks, clickSince, feed,
  };
}

export function playerSessions(q: Query) {
  const key = q.key;
  if (!validKey(key)) return null;
  const page = Math.max(0, Math.min(100_000, Number.parseInt(String(q.page ?? 0), 10) || 0));
  const all = q.all === "1";
  const size = 30;
  const rows = db.prepare(`SELECT game AS name, started_at AS started, input_at AS input, active_ms AS ms, last_at AS lastAt,
      switched_to AS switchedTo, count(*) OVER () AS total
    FROM counted_taste_sessions WHERE player = ? ${all ? "" : "AND input_at IS NOT NULL"}
    ORDER BY started_at DESC LIMIT ? OFFSET ?`).all(key, size, page * size) as
    { name: string; started: number; input: Num; ms: number; lastAt: number; switchedTo: string | null; total: number }[];
  return { page, pageSize: size, total: rows[0]?.total ?? 0, rows: rows.map(({ total, ...r }) => withUrl(r)) };
}

// Per-account totals for the Users table, in one grouped query.
export function accountTotals() {
  const rows = db.prepare(`SELECT substr(player_key, 9) AS username, sum(plays) AS plays, sum(playtime_ms) AS ms,
      count(*) AS games, max(last_counted_at) AS last
    FROM counted_game_activity WHERE player_key LIKE 'account:%' GROUP BY player_key`).all() as
    { username: string; plays: number; ms: number; games: number; last: number }[];
  return new Map(rows.map(r => [r.username, r]));
}

const routes: Record<string, (q: Query) => unknown> = {
  "admin-insights-overview": overview,
  "admin-insights-players": players,
  "admin-insights-games": games,
  "admin-insights-game": game,
  "admin-insights-player": player,
  "admin-insights-sessions": playerSessions,
};

export function isInsightsRoute(service: string) {
  return Object.hasOwn(routes, service);
}

// Callers must check the admin permission first.
export function handleInsights(service: string, query: unknown, reply: FastifyReply) {
  const q = (query ?? {}) as Query;
  if (q.tz !== undefined && !validTimeZone(q.tz)) return reply.code(400).send({ error: "Invalid time zone" });
  const result = routes[service](q);
  reply.header("Cache-Control", "private, no-store");
  if (result === null) return reply.code(404).send({ error: "Not found" });
  return reply.send(result);
}
