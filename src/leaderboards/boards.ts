// Public board data: rankings, category pickers, histograms, progression lines and profile cards. Everything
// here only ever shows signed-in, non-test accounts whose entry isn't flagged or removed. Results are cached
// in memory for a short while and rebuilt when the leaderboard data changes.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { db } from "../database.js";
import { gamesFor } from "../catalog.js";
import { getArtworkBundle } from "../artwork.js";
import { activityStats, adapterForGame, adapters, findStat, isActivityStat, statsFor } from "./index.js";
import { boardEnabled, catValues, combine, dataVersion, dimsOf, disabledBoards, playerRows } from "./store.js";
import type { Adapter, Dim, StatDef } from "./types.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../static");

// Signed-in accounts that aren't test accounts and finished signing up. Per connection, like test_players.
db.exec(`
  CREATE TEMP VIEW IF NOT EXISTS lb_public_players AS
    SELECT 'account:' || username AS player, username FROM main.users
    WHERE username NOT IN (SELECT username FROM test_players)
      AND (creation_id IS NULL OR creation_id NOT LIKE 'signup:%');
`);

/** Joins lb_public_players as p. Looking the name up uses the users index; matching only p.player scans every user per row. */
const publicPlayer = (key: string) => `lb_public_players p ON p.username = substr(${key}, ${"account:".length + 1}) AND p.player = ${key}`;

export type Period = "all" | "month" | "week";
export const PERIODS: Period[] = ["all", "month", "week"];
const ALL = "*";
const dayMs = 86_400_000;

/** Week boards start Sunday at midnight and month boards on the 1st, server time (same as game popularity). */
export function periodStart(period: Period, now = new Date()): number {
  if (period === "week") return new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay()).getTime();
  if (period === "month") return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  return 0;
}

// ---------- Boards ----------

export interface Board {
  key: string;
  slug: string;
  title: string;
  adapter?: Adapter;
  /** Catalog entries on this board, with their version labels. */
  games: { name: string; version: string }[];
}

let boardSource: Record<string, string> | null = null;
let bySlug = new Map<string, Board>();
let byKey = new Map<string, Board>();

function baseSlug(name: string) {
  return name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "game";
}

function indexBoards() {
  const catalog = gamesFor(false);
  if (catalog === boardSource) return;
  boardSource = catalog;
  bySlug = new Map();
  byKey = new Map();
  for (const adapter of adapters.values()) {
    const games = adapter.games.filter(entry => Object.hasOwn(catalog, entry.name)).map(entry => ({ name: entry.name, version: entry.version ?? entry.name }));
    if (!games.length) continue;
    const board = { key: adapter.id, slug: adapter.id, title: adapter.title, adapter, games };
    bySlug.set(board.slug, board);
    byKey.set(board.key, board);
  }
  // Games without an adapter get no board: boards rank scores, not plays or playtime.
}

/** A board by its URL slug, its key, or the name of a catalog game on it. */
export function findBoard(value: string): Board | undefined {
  indexBoards();
  return bySlug.get(value) ?? byKey.get(value) ?? byKey.get(adapterForGame(value)?.adapter.id ?? "");
}

export function boardVisible(board: Board) {
  return boardEnabled(board.key);
}

let artVersion = "";
let art: { cdnPrefix: string; game: Record<string, string> } = { cdnPrefix: "", game: {} };
export function artFor(game: string): string | null {
  const bundle = getArtworkBundle(staticDir);
  if (bundle.version !== artVersion) {
    artVersion = bundle.version;
    art = JSON.parse(bundle.json);
  }
  const url = art.game[game];
  if (!url) return null;
  return /^(https?:)?\/\//.test(url) || url.startsWith("/") ? url : art.cdnPrefix + url;
}

// ---------- Stat helpers ----------

function dimsFor(board: Board, stat: StatDef): Dim[] {
  if (isActivityStat(stat)) {
    return board.games.length > 1 ? [{ id: "version", label: board.adapter?.versions?.label ?? "Version", all: true, order: board.games.map(game => game.version) }] : [];
  }
  return dimsOf(board.adapter, stat);
}

/** How a stat combines several categories into one number. */
function acrossRule(stat: StatDef): "max" | "min" | "sum" {
  if (stat.across) return stat.across;
  if (stat.type === "count" || (stat.type === "time" && stat.sort === "desc")) return "sum";
  return stat.sort === "asc" ? "min" : "max";
}

// Not Math.max(...values): that overflows the stack once a list has a hundred thousand values.
const highest = (values: number[]) => values.reduce((a, b) => Math.max(a, b), -Infinity);
const lowest = (values: number[]) => values.reduce((a, b) => Math.min(a, b), Infinity);

function log10Sum(values: number[]) {
  const top = highest(values);
  return top + Math.log10(values.reduce((sum, value) => sum + 10 ** (value - top), 0));
}

function combineValues(stat: StatDef, values: number[]): number {
  if (values.length === 1) return values[0];
  const rule = acrossRule(stat);
  if (rule === "max") return highest(values);
  if (rule === "min") return lowest(values);
  return stat.format === "big" ? log10Sum(values) : values.reduce((sum, value) => sum + value, 0);
}

function matches(cat: string[], selection: string[]) {
  return selection.every((want, index) => want === ALL || cat[index] === want);
}

const hiddenFlags = `NOT EXISTS (SELECT 1 FROM lb_flags f WHERE f.board = @board AND f.player = x.player
  AND f.stat IN (@stat, '*') AND f.status IN ('flagged', 'removed'))`;

// ---------- Rankings ----------

interface Row { player: string; value: number; at: number }

function sortRows(rows: Row[], stat: StatDef) {
  return rows.sort((a, b) => (stat.sort === "asc" ? a.value - b.value : b.value - a.value) || a.at - b.at);
}

/** Current values of one stat, per public player, matching the selection, combined across categories. */
function currentValues(board: Board, stat: StatDef, selection: string[]): Map<string, { value: number; at: number }> {
  const rows = db.prepare(`
    SELECT x.player, x.cat, x.value, x.updated_at AS at FROM lb_current x JOIN ${publicPlayer("x.player")}
    WHERE x.board = @board AND x.stat = @stat AND ${hiddenFlags}
  `).all({ board: board.key, stat: stat.id }) as { player: string; cat: string; value: number; at: number }[];
  const grouped = new Map<string, { values: number[]; at: number }>();
  for (const row of rows) {
    if (!matches(catValues(row.cat), selection)) continue;
    const entry = grouped.get(row.player) ?? { values: [], at: 0 };
    entry.values.push(row.value);
    entry.at = Math.max(entry.at, row.at);
    grouped.set(row.player, entry);
  }
  return new Map([...grouped].map(([player, entry]) => [player, { value: combineValues(stat, entry.values), at: entry.at }]));
}

/** The gain in a stat since `start`, per player, for players with a snapshot since then. */
function gains(board: Board, stat: StatDef, statId: string, selection: string[], start: number): Map<string, number> {
  // A best only goes up (or down), so it starts from the best before `start`. The latest snapshot can be a worse one a guest brought along.
  const keep = findStat(board.key, statId)?.keep;
  const best = keep === "max" || keep === "min";
  const rows = db.prepare(`
    SELECT x.player, x.cat, x.value - coalesce((SELECT ${best ? `${keep}(s.value)` : "s.value"} FROM lb_snapshots s WHERE s.board = x.board AND s.stat = x.stat
      AND s.cat = x.cat AND s.player = x.player AND s.at < @start ${best ? "" : "ORDER BY s.at DESC, s.id DESC LIMIT 1"}), 0) AS value
    FROM lb_current x JOIN ${publicPlayer("x.player")}
    WHERE x.board = @board AND x.stat = @source AND ${hiddenFlags}
      AND EXISTS (SELECT 1 FROM lb_snapshots s WHERE s.board = x.board AND s.stat = x.stat AND s.cat = x.cat AND s.player = x.player AND s.at >= @start)
  `).all({ board: board.key, stat: stat.id, source: statId, start }) as { player: string; cat: string; value: number }[];
  const out = new Map<string, number>();
  for (const row of rows) if (matches(catValues(row.cat), selection)) out.set(row.player, (out.get(row.player) ?? 0) + row.value);
  return out;
}

function adapterRows(board: Board, stat: StatDef, selection: string[], period: Period): Row[] {
  if (period === "all") {
    const values = currentValues(board, stat, selection);
    // Nobody ranks for having none of something (a streak of 0, no Krillions yet).
    const zeroCounts = stat.type === "count" && stat.sort === "desc";
    let rows = [...values].map(([player, entry]) => ({ player, value: entry.value, at: entry.at })).filter(row => !zeroCounts || row.value > 0);
    if (stat.qualify) {
      const qualifier = findStat(board.key, stat.qualify.stat);
      const enough = qualifier ? currentValues(board, qualifier, selection.map(() => ALL)) : new Map();
      rows = rows.filter(row => (enough.get(row.player)?.value ?? 0) >= stat.qualify!.min);
    }
    return sortRows(rows, stat);
  }
  const agg = stat.period?.agg;
  if (!agg) return [];
  const start = periodStart(period);
  if (agg === "delta") {
    if (stat.ratio) {
      const tops = gains(board, stat, stat.ratio[0], selection, start);
      const bottoms = gains(board, stat, stat.ratio[1], selection, start);
      const enough = stat.qualify && gains(board, stat, stat.qualify.stat, selection.map(() => ALL), start);
      return sortRows([...tops].flatMap(([player, top]) => {
        const bottom = bottoms.get(player);
        if (enough && (enough.get(player) ?? 0) < stat.qualify!.min) return [];
        return bottom && bottom > 0 ? [{ player, value: top / bottom, at: 0 }] : [];
      }), stat);
    }
    return sortRows([...gains(board, stat, stat.id, selection, start)].filter(([, value]) => value > 0).map(([player, value]) => ({ player, value, at: 0 })), stat);
  }
  const sources = [stat.period?.of ?? stat.id].flat();
  const rows = db.prepare(`
    SELECT x.player, x.cat, x.value, x.at FROM lb_snapshots x JOIN ${publicPlayer("x.player")}
    WHERE x.board = @board AND x.stat IN (${sources.map((_, index) => `@source${index}`).join(", ")}) AND x.at >= @start AND ${hiddenFlags}
  `).all({ board: board.key, stat: stat.id, start, ...Object.fromEntries(sources.map((source, index) => [`source${index}`, source])) }) as { player: string; cat: string; value: number; at: number }[];
  const grouped = new Map<string, { values: number[]; at: number }>();
  for (const row of rows) {
    if (!matches(catValues(row.cat), selection)) continue;
    const entry = grouped.get(row.player) ?? { values: [], at: row.at };
    entry.values.push(row.value);
    grouped.set(row.player, entry);
  }
  const out: Row[] = [];
  for (const [player, { values, at }] of grouped) {
    if (values.length < (stat.period?.min ?? 1)) continue;
    const value = agg === "max" ? highest(values) : agg === "min" ? lowest(values)
      : agg === "count" ? values.length
      : agg === "sum" ? values.reduce((sum, v) => sum + v, 0)
      : values.reduce((sum, v) => sum + v, 0) / values.length;
    out.push({ player, value, at });
  }
  return sortRows(out, stat);
}

function activityGames(board: Board, selection: string[]) {
  const pick = selection[0];
  return board.games.filter(game => board.games.length === 1 || pick === undefined || pick === ALL || game.version === pick).map(game => game.name);
}

function activityRows(board: Board, stat: StatDef, selection: string[], period: Period): Row[] {
  const games = activityGames(board, selection);
  if (!games.length) return [];
  const list = games.map(() => "?").join(",");
  const removed = `NOT EXISTS (SELECT 1 FROM lb_flags f WHERE f.board = ? AND f.player = x.player AND f.stat IN (?, '*') AND f.status IN ('flagged', 'removed'))`;
  if (period === "all") {
    const column = stat.id === "plays" ? "plays" : "playtime_ms";
    return db.prepare(`
      SELECT x.player, sum(x.value) AS value, max(x.at) AS at FROM (
        SELECT player_key AS player, ${column} AS value, last_counted_at AS at FROM counted_game_activity WHERE game_name IN (${list})
      ) x JOIN ${publicPlayer("x.player")}
      WHERE ${removed} GROUP BY x.player HAVING value > 0 ORDER BY value DESC, at ASC
    `).all(...games, board.key, stat.id) as Row[];
  }
  return db.prepare(`
    SELECT x.player, sum(x.value) AS value, min(x.bucket) AS at FROM (
      SELECT player, bucket, ${stat.id === "plays" ? "plays" : "ms"} AS value FROM counted_hours WHERE game IN (${list}) AND bucket >= ?
    ) x JOIN ${publicPlayer("x.player")}
    WHERE ${removed} GROUP BY x.player HAVING value > 0 ORDER BY value DESC, at ASC
  `).all(...games, periodStart(period), board.key, stat.id) as Row[];
}

function rankedRows(board: Board, stat: StatDef, selection: string[], period: Period): Row[] {
  return isActivityStat(stat) ? activityRows(board, stat, selection, period) : adapterRows(board, stat, selection, period);
}

// ---------- Category pickers ----------

interface DimChoice { id: string; label: string; all: boolean; options: { value: string; players: number }[]; selected: string }

/** The category pickers for a stat, cascading: each one lists what exists under the choices before it. */
function pickers(board: Board, stat: StatDef, wanted: string[]): { dims: DimChoice[]; selection: string[] } {
  const dims = dimsFor(board, stat);
  if (!dims.length) return { dims: [], selection: [] };
  // `who` lists the players in a category, so a player with several maps counts once under their game.
  let cats: { cat: string[]; players: number; who?: string[] }[];
  if (isActivityStat(stat)) {
    const counts = new Map((db.prepare(`SELECT a.game_name AS game, count(*) AS n FROM counted_game_activity a JOIN ${publicPlayer("a.player_key")}
      WHERE a.game_name IN (${board.games.map(() => "?").join(",")}) AND a.${stat.id === "plays" ? "plays" : "playtime_ms"} > 0 GROUP BY a.game_name`)
      .all(...board.games.map(game => game.name)) as { game: string; n: number }[]).map(row => [row.game, row.n]));
    cats = board.games.map(game => ({ cat: [game.version], players: counts.get(game.name) ?? 0 }));
  } else {
    const byCat = new Map<string, string[]>();
    for (const row of db.prepare(`SELECT x.cat, x.player FROM lb_current x JOIN ${publicPlayer("x.player")}
      WHERE x.board = @board AND x.stat = @stat AND ${hiddenFlags}`).all({ board: board.key, stat: stat.id }) as { cat: string; player: string }[]) {
      const list = byCat.get(row.cat);
      if (list) list.push(row.player);
      else byCat.set(row.cat, [row.player]);
    }
    cats = [...byCat].map(([cat, who]) => ({ cat: catValues(cat), players: who.length, who }));
  }
  const selection: string[] = [];
  const choices: DimChoice[] = [];
  dims.forEach((dim, index) => {
    const counts = new Map<string, number>();
    const players = new Map<string, Set<string>>();
    for (const entry of cats) {
      if (!matches(entry.cat, selection)) continue;
      const value = entry.cat[index];
      if (!value) continue;
      if (!entry.who) {
        counts.set(value, (counts.get(value) ?? 0) + entry.players);
        continue;
      }
      const set = players.get(value) ?? new Set<string>();
      for (const player of entry.who) set.add(player);
      players.set(value, set);
      counts.set(value, set.size);
    }
    for (const known of dim.id === "version" ? dim.order ?? [] : []) if (!counts.has(known)) counts.set(known, 0);
    const order = dim.order ?? [];
    const options = [...counts].map(([value, players]) => ({ value, players })).sort((a, b) => {
      const ai = order.indexOf(a.value);
      const bi = order.indexOf(b.value);
      if (ai !== -1 || bi !== -1) return (ai === -1 ? 1e9 : ai) - (bi === -1 ? 1e9 : bi);
      return a.value.localeCompare(b.value, undefined, { numeric: true });
    });
    const want = wanted[index];
    const fallback = dim.all ? ALL : [...options].sort((a, b) => b.players - a.players)[0]?.value ?? ALL;
    const selected = want === ALL && dim.all ? ALL : options.some(option => option.value === want) ? want : fallback;
    selection.push(selected);
    choices.push({ id: dim.id, label: dim.label, all: Boolean(dim.all), options, selected });
  });
  return { dims: choices, selection };
}

// ---------- History for the graphs ----------

type Point = [number, number];

/** Each player's history of one stat under the selection, combined across categories as it went. */
function histories(board: Board, stat: StatDef, selection: string[], players: string[], since: number): Map<string, Point[]> {
  const out = new Map<string, Point[]>(players.map(player => [player, []]));
  if (!players.length) return out;
  const list = players.map(() => "?").join(",");
  if (isActivityStat(stat)) {
    const games = activityGames(board, selection);
    if (!games.length) return out;
    const gameList = games.map(() => "?").join(",");
    const column = stat.id === "plays" ? "plays" : "ms";
    const rows = db.prepare(`SELECT player, bucket, sum(${column}) AS value FROM counted_hours WHERE game IN (${gameList}) AND player IN (${list})
      GROUP BY player, bucket ORDER BY bucket`).all(...games, ...players) as { player: string; bucket: number; value: number }[];
    // Totals before the hourly analytics began become each line's starting point.
    const totals = new Map((db.prepare(`SELECT player_key AS player, sum(${stat.id === "plays" ? "plays" : "playtime_ms"}) AS value
      FROM counted_game_activity WHERE game_name IN (${gameList}) AND player_key IN (${list}) GROUP BY player_key`).all(...games, ...players) as Row[])
      .map(row => [row.player, row.value]));
    const sums = new Map<string, number>();
    for (const row of rows) sums.set(row.player, (sums.get(row.player) ?? 0) + row.value);
    const running = new Map(players.map(player => [player, Math.max(0, (totals.get(player) ?? 0) - (sums.get(player) ?? 0))]));
    for (const row of rows) {
      const value = running.get(row.player)! + row.value;
      running.set(row.player, value);
      const day = Math.floor(row.bucket / dayMs) * dayMs + dayMs / 2;
      const points = out.get(row.player)!;
      if (points.length && points[points.length - 1][0] === day) points[points.length - 1][1] = value;
      else points.push([day, value]);
    }
    if (since) for (const [player, points] of out) out.set(player, points.filter(point => point[0] >= since));
    return out;
  }
  const rows = db.prepare(`SELECT player, cat, at, value FROM lb_snapshots WHERE board = ? AND stat = ? AND player IN (${list}) ORDER BY at, id`)
    .all(board.key, stat.id, ...players) as { player: string; cat: string; at: number; value: number }[];
  const latest = new Map<string, Map<string, number>>();
  for (const row of rows) {
    if (!matches(catValues(row.cat), selection)) continue;
    const mine = latest.get(row.player) ?? new Map<string, number>();
    // A best never gets worse, though a guest's history merged at login can hold a lower one.
    mine.set(row.cat, combine(stat.keep, mine.get(row.cat), row.value));
    latest.set(row.player, mine);
    if (row.at < since) continue;
    out.get(row.player)!.push([row.at, combineValues(stat, [...mine.values()])]);
  }
  return out;
}

/** Keeps at most `count` points, always including the first and last. */
function thin(points: Point[], count: number): Point[] {
  if (points.length <= count) return points;
  const step = (points.length - 1) / (count - 1);
  return Array.from({ length: count }, (_, index) => points[Math.round(index * step)]);
}

function histogram(values: number[], stat: StatDef) {
  if (!values.length) return [];
  let low = lowest(values);
  let high = highest(values);
  if (stat.format === "percent") { low = 0; high = 1; }
  else if (stat.sort === "desc" && stat.format !== "big" && low > 0 && low < high / 2) low = 0;
  if (high === low) high = low + 1;
  const target = Math.min(12, Math.max(4, Math.ceil(Math.sqrt(values.length)) + 2));
  const raw = (high - low) / target;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const nice = stat.format === "percent" ? 0.1 : ([1, 2, 2.5, 5, 10].map(m => m * magnitude).find(w => w >= raw) ?? raw);
  // Whole numbers get whole bars, or several would read the same ("2 – 2").
  const width = stat.format === "int" ? Math.max(1, Math.ceil(nice)) : nice;
  const first = Math.floor(low / width) * width;
  const bins: { from: number; to: number; count: number }[] = [];
  // Nothing is above 100%, so a perfect score belongs in the last bin instead of one of its own.
  const end = stat.format === "percent" ? high - 1e-9 : high + 1e-9;
  for (let from = first; from <= end && bins.length < 14; from += width) bins.push({ from, to: from + width, count: 0 });
  for (const value of values) {
    const bin = bins[Math.min(bins.length - 1, Math.max(0, Math.floor((value - first) / width + 1e-9)))];
    if (bin) bin.count++;
  }
  return bins;
}

function statInfo(board: Board, stat: StatDef) {
  return {
    id: stat.id, label: stat.label, type: stat.type, sort: stat.sort, format: stat.format,
    description: stat.description ?? "", periods: Boolean(stat.period), categories: dimsFor(board, stat).length > 0,
    // A personal best only moves when a new record lands, so its chart is drawn as steps.
    step: stat.keep === "max" || stat.keep === "min",
    qualify: stat.qualify ? { stat: stat.qualify.stat, min: stat.qualify.min } : null,
  };
}

const nameOf = (player: string) => player.slice("account:".length);

function boardHeader(board: Board) {
  const lead = board.games[0].name;
  return {
    board: board.key, slug: board.slug, title: board.title, art: artFor(lead),
    games: board.games.map(game => ({ name: game.name, version: game.version, url: gamesFor(false)[game.name] ?? null })),
    summary: board.adapter?.summary ?? "Ranked by plays and time played on WebGFA.", custom: Boolean(board.adapter),
  };
}

// ---------- Cached payloads ----------

export interface Cached { at: number; version: number; json: string; etag: string; data: unknown }
const cache = new Map<string, Cached>();
const TTL = 30_000;

function cached(key: string, build: () => unknown): Cached {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL && hit.version === dataVersion()) return hit;
  const data = build();
  const json = JSON.stringify(data);
  const etag = `W/"lb-${createHash("sha256").update(json).digest("base64url").slice(0, 16)}"`;
  const entry = { at: now, version: dataVersion(), json, etag, data };
  if (cache.size > 3000) cache.clear();
  cache.set(key, entry);
  return entry;
}

function parseSelection(text: string | undefined): string[] {
  if (!text) return [];
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) ? value.slice(0, 6).map(entry => String(entry).slice(0, 80)) : [];
  } catch {
    return [];
  }
}

function rankAll(rows: Row[]) {
  let rank = 0;
  let previous: number | undefined;
  return rows.map((row, index) => {
    if (previous === undefined || Math.abs(previous - row.value) > 1e-9 * Math.max(1, Math.abs(row.value))) rank = index + 1;
    previous = row.value;
    return rank;
  });
}

export function boardData(board: Board, statId: string, period: Period, catText?: string): Cached | null {
  const stat = findStat(board.key, statId);
  if (!stat || stat.hidden || !boardVisible(board)) return null;
  const usePeriod: Period = stat.period ? period : "all";
  const { dims, selection } = pickers(board, stat, parseSelection(catText));
  return cached(`board|${board.key}|${stat.id}|${usePeriod}|${JSON.stringify(selection)}`, () => {
    const rows = rankedRows(board, stat, selection, usePeriod);
    const ranks = rankAll(rows);
    const top = rows.slice(0, 100);
    const since = usePeriod === "all" ? 0 : periodStart(usePeriod);
    const sparks = histories(board, stat, selection, top.map(row => row.player), Date.now() - 60 * dayMs);
    const leaders = rows.slice(0, 5).map(row => row.player);
    const lines = histories(board, stat, selection, leaders, since);
    return {
      ...boardHeader(board),
      stat: statInfo(board, stat), period: usePeriod, periodStart: since || null,
      stats: statsFor(board.key).map(entry => statInfo(board, entry)), primary: board.adapter?.primary ?? "playtime",
      dims, selection,
      rows: top.map((row, index) => ({ rank: ranks[index], name: nameOf(row.player), value: row.value, spark: thin(sparks.get(row.player) ?? [], 24) })),
      total: rows.length,
      histogram: histogram(rows.map(row => row.value), stat),
      progression: leaders.map(player => ({ name: nameOf(player), points: thin(lines.get(player) ?? [], 120) })),
    };
  });
}

/** Rank of a player on a stat's all-time board (the default categories, unless some are given), or null if they aren't on it. */
function rankOn(board: Board, stat: StatDef, player: string, selection = pickers(board, stat, []).selection): { rank: number; of: number } | null {
  const entry = cached(`ranks|${board.key}|${stat.id}|${JSON.stringify(selection)}`, () => {
    const rows = rankedRows(board, stat, selection, "all");
    const ranks = rankAll(rows);
    return { ranks: Object.fromEntries(rows.map((row, index) => [row.player, ranks[index]])), of: rows.length };
  });
  const data = entry.data as { ranks: Record<string, number>; of: number };
  return data.ranks[player] ? { rank: data.ranks[player], of: data.of } : null;
}

function activityTotals(board: Board, player: string) {
  const list = board.games.map(() => "?").join(",");
  const rows = db.prepare(`SELECT game_name AS game, plays, playtime_ms AS playtime, last_counted_at AS at FROM user_game_activity
    WHERE player_key = ? AND game_name IN (${list})`).all(player, ...board.games.map(game => game.name)) as { game: string; plays: number; playtime: number; at: number }[];
  if (!rows.length) return null;
  const version = new Map(board.games.map(game => [game.name, game.version]));
  return {
    plays: rows.reduce((sum, row) => sum + row.plays, 0),
    playtime: rows.reduce((sum, row) => sum + row.playtime, 0),
    lastPlayed: Math.max(...rows.map(row => row.at)),
    perVersion: rows.map(row => ({ version: version.get(row.game) ?? row.game, plays: row.plays, playtime: row.playtime })),
  };
}

/** One player's numbers on a board: each visible stat's headline value plus its per-category breakdown. */
function statSummaries(board: Board, player: string, ranked: boolean) {
  const rows = playerRows(board.key, player);
  const activity = activityTotals(board, player);
  return statsFor(board.key).flatMap(stat => {
    let value: number | undefined;
    let breakdown: { cat: string[]; value: number }[] = [];
    let selection: string[] | undefined;
    let scope = "";
    if (isActivityStat(stat)) {
      value = stat.id === "plays" ? activity?.plays : activity?.playtime;
      if (!value) return [];
      if (board.games.length > 1) {
        breakdown = (activity?.perVersion ?? []).map(entry => ({ cat: [entry.version], value: stat.id === "plays" ? entry.plays : entry.playtime }))
          .filter(entry => entry.value > 0);
      }
    } else {
      const mine = rows.filter(row => row.stat === stat.id);
      if (!mine.length) return [];
      breakdown = mine.map(row => ({ cat: catValues(row.cat), value: row.value })).filter(entry => entry.cat.length);
      value = combineValues(stat, mine.map(row => row.value));
      breakdown.sort((a, b) => stat.sort === "asc" ? a.value - b.value : b.value - a.value);
      // Some categories can't be combined (a track, a difficulty). The headline value then comes from the player's
      // best one, so rank them in that same one.
      const dims = dimsFor(board, stat);
      const top = breakdown[0]?.cat;
      if (top && dims.some(dim => !dim.all)) {
        const picked = dims.map((dim, index) => dim.all ? ALL : top[index]);
        value = combineValues(stat, breakdown.filter(entry => matches(entry.cat, picked)).map(entry => entry.value));
        scope = dims.flatMap((dim, index) => dim.all ? [] : [/^\d+$/.test(top[index]) ? `${dim.label} ${top[index]}` : top[index]]).join(" · ");
        selection = picked;
      }
    }
    const place = ranked ? rankOn(board, stat, player, selection) : null;
    return [{
      ...statInfo(board, stat), value, rank: place?.rank ?? null, of: place?.of ?? null, scope, breakdown: breakdown.slice(0, 60),
    }];
  });
}

/** Everything on one player's card. Null (a 404) unless the player is publicly on this board. */
export function profileData(board: Board, name: string): Cached | null {
  if (!boardVisible(board) || typeof name !== "string" || !name || name.length > 60) return null;
  const player = `account:${name}`;
  const isPublic = db.prepare("SELECT 1 FROM lb_public_players WHERE player = ?").get(player);
  const removed = db.prepare("SELECT 1 FROM lb_flags WHERE board = ? AND player = ? AND stat = '*' AND status = 'removed'").get(board.key, player);
  if (!isPublic || removed) return null;
  const entry = cached(`profile|${board.key}|${name}`, () => {
    const flagged = new Set((db.prepare("SELECT stat FROM lb_flags WHERE board = ? AND player = ? AND status = 'flagged'").all(board.key, player) as { stat: string }[]).map(row => row.stat));
    const stats = statSummaries(board, player, true).filter(stat => !flagged.has(stat.id));
    if (!stats.length) return null;
    const chartIds = [...(board.adapter?.charts ?? [])].filter((id, index, all) => all.indexOf(id) === index);
    const charts = chartIds.flatMap(id => {
      const stat = findStat(board.key, id);
      if (!stat || flagged.has(id)) return [];
      const selection: string[] = dimsFor(board, stat).map(dim => dim.all ? ALL : "");
      if (selection.includes("")) {
        // A stat that has to pick a category: chart the player's own busiest one.
        const best = statSummaries(board, player, false).find(entry => entry.id === id)?.breakdown[0]?.cat;
        if (!best) return [];
        selection.splice(0, selection.length, ...best);
      }
      const points = histories(board, stat, selection, [player], 0).get(player) ?? [];
      return points.length > 1 || (points.length && !isActivityStat(stat)) ? [{ ...statInfo(board, stat), selection, points: thin(points, 200) }] : [];
    });
    const activity = activityTotals(board, player);
    return { name, ...boardHeader(board), stats, charts, lastPlayed: activity?.lastPlayed ?? null, extras: board.adapter?.profileExtras?.(player) ?? [] };
  });
  return entry.data === null ? null : entry;
}

/**
 * One stat's all-time public ranking for a category selection, the same rows the board page shows: test accounts,
 * flagged and removed entries are left out. Empty when the board is switched off or doesn't exist.
 */
export function publicRanking(boardKey: string, statId: string, selection: string[]): { player: string; name: string; value: number }[] {
  const board = findBoard(boardKey);
  const stat = board && findStat(board.key, statId);
  if (!board || !stat || !boardVisible(board)) return [];
  return rankedRows(board, stat, selection, "all").map(row => ({ player: row.player, name: nameOf(row.player), value: row.value }));
}

/** The /leaderboards/ list: every game board, the ones with the most ranked players first. */
export function boardIndex(): Cached {
  return cached("index", () => {
    indexBoards();
    const disabled = disabledBoards();
    const entry = (board: Board) => {
      const primary = findStat(board.key, board.adapter?.primary ?? "playtime")!;
      const { selection } = pickers(board, primary, []);
      const rows = rankedRows(board, primary, selection, "all");
      const ranks = rankAll(rows);
      const ranked = board.adapter
        ? (db.prepare(`SELECT count(DISTINCT x.player) AS n FROM lb_current x JOIN ${publicPlayer("x.player")} WHERE x.board = ?
          AND NOT EXISTS (SELECT 1 FROM lb_flags f WHERE f.board = x.board AND f.player = x.player AND f.stat = '*' AND f.status = 'removed')`)
          .get(board.key) as { n: number }).n
        : 0;
      // Only players with a score on this board count; having just played the game doesn't.
      return {
        ...boardHeader(board), players: Math.max(ranked, rows.length), stat: statInfo(board, primary),
        top: rows.slice(0, 3).map((row, index) => ({ rank: ranks[index], name: nameOf(row.player), value: row.value })),
      };
    };
    const featured = [...byKey.values()].filter(board => board.adapter && !disabled.has(board.key)).map(entry)
      .sort((a, b) => b.players - a.players || a.title.localeCompare(b.title));
    // Every board has an adapter now (scores only), so there's no separate list of plain game boards.
    return { featured, games: [] };
  });
}

/** One viewer's own numbers on a board (guests included). Private: never cached in shared caches. */
export function ownStats(board: Board, player: string) {
  const account = player.startsWith("account:");
  const stats = statSummaries(board, player, account);
  const hidden = account && !db.prepare("SELECT 1 FROM lb_public_players WHERE player = ?").get(player);
  const removed = Boolean(db.prepare("SELECT 1 FROM lb_flags WHERE board = ? AND player = ? AND stat = '*' AND status = 'removed'").get(board.key, player));
  const flagged = (db.prepare("SELECT stat FROM lb_flags WHERE board = ? AND player = ? AND status = 'flagged'").all(board.key, player) as { stat: string }[]).map(row => row.stat);
  return { board: board.key, slug: board.slug, title: board.title, stats, custom: Boolean(board.adapter), testAccount: hidden, removed, flagged };
}

/** A guest's totals across every game, for the "nothing is lost" card on the board list. */
export function guestSummary(player: string) {
  const activity = db.prepare("SELECT count(*) AS games, coalesce(sum(plays), 0) AS plays, coalesce(sum(playtime_ms), 0) AS playtime FROM user_game_activity WHERE player_key = ? AND plays > 0")
    .get(player) as { games: number; plays: number; playtime: number };
  indexBoards();
  const boards = (db.prepare("SELECT DISTINCT board FROM lb_current WHERE player = ?").all(player) as { board: string }[])
    .flatMap(row => byKey.get(row.board) ? [{ slug: byKey.get(row.board)!.slug, title: byKey.get(row.board)!.title }] : []);
  return { ...activity, boards };
}

export { activityStats };
