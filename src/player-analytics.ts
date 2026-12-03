import { db } from "./database.js";
import catalog from "./catalog.js";

const hour = 3_600_000;
const day = 24 * hour;
const units = { hour: { size: hour, count: 24 }, day: { size: day, count: 14 }, week: { size: 7 * day, count: 12 } };
type Unit = keyof typeof units;

db.exec(`
  CREATE TABLE IF NOT EXISTS analytics_hours (
    bucket INTEGER NOT NULL, player TEXT NOT NULL, game TEXT NOT NULL,
    plays INTEGER NOT NULL DEFAULT 0, ms INTEGER NOT NULL DEFAULT 0, counted_at INTEGER,
    PRIMARY KEY(bucket, player, game)
  );
  CREATE INDEX IF NOT EXISTS analytics_cooldown ON analytics_hours(player,game,counted_at) WHERE counted_at IS NOT NULL;
`);
db.prepare("INSERT OR IGNORE INTO metadata(key,value) VALUES('analytics_since',?)").run(String(Date.now()));
const since = Number((db.prepare("SELECT value FROM metadata WHERE key='analytics_since'").get() as {value:string}).value);
const add = db.prepare(`INSERT INTO analytics_hours VALUES(?,?,?,?,?,?)
  ON CONFLICT(bucket,player,game) DO UPDATE SET plays=plays+excluded.plays, ms=ms+excluded.ms,
  counted_at=coalesce(excluded.counted_at,counted_at)`);
const lastPlay = db.prepare("SELECT max(counted_at) AS t FROM analytics_hours WHERE player=? AND game=? AND counted_at IS NOT NULL");
function hourOf(t: number) { return Math.floor(t / hour) * hour; }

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

export function intervalReport(unit: Unit, now = Date.now(), before?: number) {
  const {size,count} = units[unit];
  const offset = unit === "week" ? 4 * day : 0; // Monday midnight UTC
  const floor = (t:number) => Math.floor((t-offset)/size)*size+offset;
  const end = Math.min(floor(now)+size,before === undefined ? Infinity : floor(before));
  const start = Math.max(floor(since),end-count*size);
  const buckets = [];
  const players = db.prepare("SELECT count(DISTINCT player) AS n FROM analytics_hours WHERE bucket>=? AND bucket<?");
  const games = db.prepare(`SELECT game AS name,count(DISTINCT player) AS players,sum(plays) AS plays,sum(ms) AS playtimeMs
    FROM analytics_hours WHERE bucket>=? AND bucket<? GROUP BY game ORDER BY players DESC,playtimeMs DESC,game`);
  const links = catalog.games;
  for(let t=start;t<end;t+=size) {
    const rows = games.all(t,t+size) as {name:string;players:number;plays:number;playtimeMs:number}[];
    buckets.push({start:t,players:(players.get(t,t+size) as {n:number}).n,
      games:rows.map(row=>({...row,url:links[row.name] ?? null}))});
  }
  return {unit,since,buckets,hasEarlier:start>floor(since)};
}
