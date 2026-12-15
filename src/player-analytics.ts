import { db } from "./database.js";
import catalog from "./catalog.js";

const hour = 3_600_000;
const day = 24 * hour;
const units = { hour: { size: hour, count: 24 }, day: { size: day, count: 14 }, week: { size: 7 * day, count: 12 } };
type Unit = keyof typeof units;

db.exec(`
  CREATE TABLE IF NOT EXISTS tool_hours (
    bucket INTEGER NOT NULL, player TEXT NOT NULL, name TEXT NOT NULL,
    opens INTEGER NOT NULL DEFAULT 0, ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(bucket, player, name)
  );
  CREATE INDEX IF NOT EXISTS tool_hours_player ON tool_hours(player, name);
  CREATE TEMP VIEW IF NOT EXISTS counted_tool_hours AS
    SELECT * FROM main.tool_hours WHERE player NOT IN (SELECT player_key FROM test_players);
  CREATE TABLE IF NOT EXISTS analytics_hours (
    bucket INTEGER NOT NULL, player TEXT NOT NULL, game TEXT NOT NULL,
    plays INTEGER NOT NULL DEFAULT 0, ms INTEGER NOT NULL DEFAULT 0, counted_at INTEGER,
    PRIMARY KEY(bucket, player, game)
  );
  CREATE INDEX IF NOT EXISTS analytics_cooldown ON analytics_hours(player,game,counted_at) WHERE counted_at IS NOT NULL;
  CREATE TEMP VIEW IF NOT EXISTS counted_hours AS
    SELECT * FROM main.analytics_hours WHERE player NOT IN (SELECT player_key FROM test_players);
`);
db.prepare("INSERT OR IGNORE INTO metadata(key,value) VALUES('analytics_since',?)").run(String(Date.now()));
db.prepare("INSERT OR IGNORE INTO metadata(key,value) VALUES('tool_hours_since',?)").run(String(Date.now()));
export const toolHoursSince = Number(db.prepare("SELECT value FROM metadata WHERE key='tool_hours_since'").pluck().get());
const since = Number((db.prepare("SELECT value FROM metadata WHERE key='analytics_since'").get() as {value:string}).value);
const add = db.prepare(`INSERT INTO analytics_hours VALUES(?,?,?,?,?,?)
  ON CONFLICT(bucket,player,game) DO UPDATE SET plays=plays+excluded.plays, ms=ms+excluded.ms,
  counted_at=coalesce(excluded.counted_at,counted_at)`);
const lastPlay = db.prepare("SELECT max(counted_at) AS t FROM analytics_hours WHERE player=? AND game=? AND counted_at IS NOT NULL");
function hourOf(t: number) { return Math.floor(t / hour) * hour; }

const addTool = db.prepare(`INSERT INTO tool_hours VALUES(?,?,?,?,?)
  ON CONFLICT(bucket,player,name) DO UPDATE SET opens=opens+excluded.opens, ms=ms+excluded.ms`);

export function countToolOpen(player: string, name: string, now: number) {
  addTool.run(hourOf(now), player, name, 1, 0);
}

export function countToolSpan(player: string, name: string, end: number, duration: number) {
  for (let start = end - duration; start < end;) {
    const bucket = hourOf(start);
    const next = Math.min(end, bucket + hour);
    addTool.run(bucket, player, name, 0, next - start);
    start = next;
  }
}

export function mergeToolHours(guest: string, account: string) {
  db.prepare(`INSERT INTO tool_hours SELECT bucket,?,name,opens,ms FROM tool_hours WHERE player=?
    ON CONFLICT(bucket,player,name) DO UPDATE SET opens=opens+excluded.opens, ms=ms+excluded.ms`).run(account, guest);
  db.prepare("DELETE FROM tool_hours WHERE player=?").run(guest);
}

// Called inside the taste transaction only after verified input, or for a verified active span.
export function countStart(player: string, game: string, at: number) {
  const last = (lastPlay.get(player,game) as {t:number|null}).t;
  const count = last === null || at - last >= hour;
  add.run(hourOf(at),player,game,Number(count),0,count ? at : null);
}

export function countSpan(player: string, game: string, end: number, duration: number) {
  for (let start = end - duration; start < end;) {
    const bucket = hourOf(start);
    const next = Math.min(end,bucket + hour);
    add.run(bucket,player,game,0,next-start,null);
    start = next;
  }
}

export function mergeAnalytics(guest: string, account: string) {
  db.prepare(`INSERT INTO analytics_hours SELECT bucket,?,game,plays,ms,counted_at FROM analytics_hours WHERE player=?
    ON CONFLICT(bucket,player,game) DO UPDATE SET plays=plays+excluded.plays, ms=ms+excluded.ms,
    counted_at=nullif(max(coalesce(counted_at,-1),coalesce(excluded.counted_at,-1)),-1)`).run(account,guest);
  db.prepare("DELETE FROM analytics_hours WHERE player=?").run(guest);
}

export function validTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone.length > 64) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
}

// Local wall-clock time minus UTC at instant t, in ms (e.g. -5 h for New York in winter).
const zoneFormats = new Map<string, Intl.DateTimeFormat>();
export function zoneOffset(t: number, zone: string) {
  let format = zoneFormats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    if (zoneFormats.size > 200) zoneFormats.clear();
    zoneFormats.set(zone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(t).map(part => [part.type, Number(part.value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(t / 1000) * 1000;
}

// UTC instant of local midnight on the local calendar day containing t.
export function localMidnight(t: number, zone: string) {
  const local = new Date(t + zoneOffset(t, zone));
  const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  // Two passes settle the offset when midnight sits next to a daylight-saving change.
  let guess = wall - zoneOffset(wall, zone);
  guess = wall - zoneOffset(guess, zone);
  return guess;
}

// Start of the interval holding t: whole hours, local days, or local weeks starting Monday.
function bucketStart(unit: Unit, t: number, zone: string) {
  if (unit === "hour") return hourOf(t);
  const midnight = localMidnight(t, zone);
  if (unit === "day") return midnight;
  const weekday = (new Date(midnight + zoneOffset(midnight, zone)).getUTCDay() + 6) % 7; // Monday = 0
  return localMidnight(midnight - weekday * day + 12 * hour, zone);
}

export function intervalReport(unit: Unit, now = Date.now(), before?: number, zone = "UTC") {
  const {size,count} = units[unit];
  const first = bucketStart(unit, since, zone);
  // End at the close of the interval holding `now`. Local days and weeks can be an hour
  // short around daylight-saving changes, so land 2 h into the next one and snap back.
  const current = bucketStart(unit, now, zone);
  const next = unit === "hour" ? current + hour : bucketStart(unit, current + size + 2 * hour, zone);
  let end = before === undefined ? next : bucketStart(unit, before, zone);
  const ranges: [number, number][] = [];
  while (ranges.length < count && end > first) {
    const start = bucketStart(unit, end - 1, zone);
    ranges.unshift([start, end]);
    end = start;
  }
  const players = db.prepare("SELECT count(DISTINCT player) AS n FROM counted_hours WHERE bucket>=? AND bucket<?");
  const games = db.prepare(`SELECT game AS name,count(DISTINCT player) AS players,sum(plays) AS plays,sum(ms) AS playtimeMs
    FROM counted_hours WHERE bucket>=? AND bucket<? GROUP BY game ORDER BY players DESC,playtimeMs DESC,game`);
  const tools = db.prepare(`SELECT name,count(DISTINCT player) AS users,sum(opens) AS opens,sum(ms) AS ms
    FROM counted_tool_hours WHERE bucket>=? AND bucket<? GROUP BY name ORDER BY users DESC,ms DESC,name`);
  const links = catalog.games;
  const buckets = ranges.map(([start, stop]) => {
    const rows = games.all(start,stop) as {name:string;players:number;plays:number;playtimeMs:number}[];
    return {start,end:stop,players:(players.get(start,stop) as {n:number}).n,
      tools: tools.all(start, stop),
      games:rows.map(row=>({...row,url:links[row.name] ?? null}))};
  });
  return {unit,since,toolHoursSince,zone,buckets,hasEarlier:(ranges[0]?.[0] ?? first) > first};
}
