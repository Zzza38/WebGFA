import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { db } from "./database.js";

// Self-play statistics for the admin panel. Every upload from WebGFA's background self-play passes through
// the proxy in selfplay.ts, which records the batch result here. Raw batches are kept for two days (enough
// for "right now" numbers and distinct runners); hourly totals per account are kept for good.
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const RAW_KEEP = 2 * day;

db.exec(`
  CREATE TABLE IF NOT EXISTS selfplay_batches (
    at INTEGER NOT NULL, runner TEXT NOT NULL, account TEXT NOT NULL,
    games INTEGER NOT NULL, rejected INTEGER NOT NULL, positions INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS selfplay_batches_at ON selfplay_batches(at);
  CREATE TABLE IF NOT EXISTS selfplay_hours (
    bucket INTEGER NOT NULL, account TEXT NOT NULL,
    games INTEGER NOT NULL DEFAULT 0, rejected INTEGER NOT NULL DEFAULT 0,
    positions INTEGER NOT NULL DEFAULT 0, batches INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(bucket, account)
  );
  CREATE TEMP VIEW IF NOT EXISTS counted_selfplay_batches AS
    SELECT * FROM main.selfplay_batches WHERE account NOT IN (SELECT username FROM test_players);
  CREATE TEMP VIEW IF NOT EXISTS counted_selfplay_hours AS
    SELECT * FROM main.selfplay_hours WHERE account NOT IN (SELECT username FROM test_players);
`);
db.prepare("INSERT OR IGNORE INTO metadata(key,value) VALUES('selfplay_stats_since',?)").run(String(Date.now()));
const since = Number((db.prepare("SELECT value FROM metadata WHERE key='selfplay_stats_since'").get() as { value: string }).value);

const insertBatch = db.prepare("INSERT INTO selfplay_batches VALUES(?,?,?,?,?,?)");
const addHour = db.prepare(`INSERT INTO selfplay_hours VALUES(?,?,?,?,?,1)
  ON CONFLICT(bucket,account) DO UPDATE SET games=games+excluded.games, rejected=rejected+excluded.rejected,
  positions=positions+excluded.positions, batches=batches+1`);
const pruneRaw = db.prepare("DELETE FROM selfplay_batches WHERE at < ?");
let lastPrune = 0;

const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0);

/** Identifies one browser runner by its Rookery session token, without storing the token. */
export function runnerId(authorization: string | undefined): string {
  return createHash("sha256").update(authorization ?? "").digest("hex").slice(0, 16);
}

/** Records one accepted upload response ({ accepted, rejected, positions }) from the Rookery server. */
export function recordBatch(runner: string, account: string, result: { accepted?: unknown; rejected?: unknown; positions?: unknown }, at = Date.now()) {
  const games = count(result.accepted), rejected = count(result.rejected), positions = count(result.positions);
  if (!games && !rejected && !positions) return;
  db.transaction(() => {
    insertBatch.run(at, runner, account, games, rejected, positions);
    addHour.run(Math.floor(at / hour) * hour, account, games, rejected, positions);
    if (at - lastPrune > hour) {
      pruneRaw.run(at - RAW_KEEP);
      lastPrune = at;
    }
  })();
}

interface Sums { games: number; rejected: number; positions: number; batches: number }
const rawWindow = db.prepare(`SELECT coalesce(sum(games),0) games, coalesce(sum(rejected),0) rejected,
  coalesce(sum(positions),0) positions, count(*) batches, count(DISTINCT runner) runners,
  count(DISTINCT nullif(account, 'guest')) accounts FROM counted_selfplay_batches WHERE at >= ?`);
const hourWindow = db.prepare(`SELECT coalesce(sum(games),0) games, coalesce(sum(rejected),0) rejected,
  coalesce(sum(positions),0) positions, coalesce(sum(batches),0) batches FROM counted_selfplay_hours WHERE bucket >= ?`);
const hourSeries = db.prepare(`SELECT bucket, sum(games) games, sum(positions) positions FROM counted_selfplay_hours
  WHERE bucket >= ? GROUP BY bucket ORDER BY bucket`);
const runnersPerHour = db.prepare(`SELECT (at / ${hour}) * ${hour} bucket, count(DISTINCT runner) runners
  FROM counted_selfplay_batches WHERE at >= ? GROUP BY bucket`);
const daySeries = db.prepare(`SELECT (bucket / ${day}) * ${day} bucket, sum(games) games, sum(positions) positions
  FROM counted_selfplay_hours WHERE bucket >= ? GROUP BY 1 ORDER BY 1`);
const peakHour = db.prepare("SELECT bucket, sum(positions) positions FROM counted_selfplay_hours GROUP BY bucket ORDER BY positions DESC LIMIT 1");
const activeDays = db.prepare(`SELECT count(DISTINCT bucket / ${day}) days FROM counted_selfplay_hours`);
const topAccounts = db.prepare(`SELECT account, sum(games) games, sum(positions) positions, sum(rejected) rejected
  FROM counted_selfplay_hours WHERE bucket >= ? GROUP BY account ORDER BY positions DESC LIMIT 10`);

/** Lifetime totals across every site using the Rookery server, from its public /api/stats. */
function rookeryTotals(): Promise<unknown> {
  const port = Number(process.env.WEBGFA_ROOKERY_PORT) || 3015;
  const host = process.env.WEBGFA_ROOKERY_HOST || "127.0.0.1";
  return new Promise(resolve => {
    const req = httpRequest({ host, port, path: "/api/stats", timeout: 3000, headers: { "x-forwarded-for": "127.0.0.1" } }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { if (body.length < 65_536) body += chunk; });
      res.on("end", () => {
        try { resolve(res.statusCode === 200 ? (JSON.parse(body) as { all?: unknown }).all ?? null : null); } catch { resolve(null); }
      });
      res.on("error", () => resolve(null));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

export async function selfplayReport(now = Date.now()) {
  const thisHour = Math.floor(now / hour) * hour;
  // Runners upload about once a minute, so five minutes gives a steady "right now" rate.
  const recent = rawWindow.get(now - 5 * minute) as Sums & { runners: number; accounts: number };
  const active = rawWindow.get(now - 3 * minute) as Sums & { runners: number };
  const lastHour = rawWindow.get(now - hour) as Sums & { runners: number; accounts: number };
  const lastDay = rawWindow.get(now - day) as Sums & { runners: number; accounts: number };
  const all = hourWindow.get(0) as Sums;
  const runners = new Map((runnersPerHour.all(thisHour - 47 * hour) as { bucket: number; runners: number }[]).map(r => [r.bucket, r.runners]));
  const hourly = new Map((hourSeries.all(thisHour - 47 * hour) as { bucket: number; games: number; positions: number }[]).map(r => [r.bucket, r]));
  const peak = peakHour.get() as { bucket: number; positions: number } | undefined;
  const days = Math.max(1, (activeDays.get() as { days: number }).days);
  const secondsTracked = Math.max(1, (now - since) / 1000);
  const perSecond = recent.positions / 300;

  return {
    now,
    since,
    current: {
      positionsPerSec: perSecond,
      gamesPerMin: recent.games / 5,
      activeRunners: active.runners,
      perRunnerPositionsPerSec: active.runners ? perSecond / active.runners : 0,
    },
    lastHour: { ...lastHour },
    lastDay: { ...lastDay },
    allTime: {
      ...all,
      positionsPerGame: all.games ? all.positions / all.games : 0,
      rejectRate: all.games + all.rejected ? all.rejected / (all.games + all.rejected) : 0,
      averagePositionsPerSec: all.positions / secondsTracked,
      averagePositionsPerDay: all.positions / days,
      peakHour: peak ? { start: peak.bucket, positions: peak.positions } : null,
    },
    hourly: Array.from({ length: 48 }, (_, i) => {
      const start = thisHour - (47 - i) * hour;
      const row = hourly.get(start);
      return { start, games: row?.games ?? 0, positions: row?.positions ?? 0, runners: runners.get(start) ?? 0 };
    }),
    daily: daySeries.all(Math.floor(now / day) * day - 29 * day),
    topAccounts: { day: topAccounts.all(thisHour - 23 * hour), allTime: topAccounts.all(0) },
    rookery: await rookeryTotals(),
  };
}
