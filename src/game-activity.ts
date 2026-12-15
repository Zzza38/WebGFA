import { createHash, randomUUID } from "node:crypto";
import { db, gamePopularity, isTestPlayer, metadata } from "./database.js";
import { countToolSpan } from "./player-analytics.js";
import { recordTool } from "./recommendations.js";

const playCooldownMs = 60 * 60 * 1000;
const maxHeartbeatGapMs = 30_000;
const viewRetentionMs = 7 * 24 * 60 * 60 * 1000;

export function playerKey(username: string | undefined, sessionId: string) {
  if (username && username !== "guest") return `account:${username}`;
  return `guest:${createHash("sha256").update(sessionId).digest("hex")}`;
}

const countPlay = db.prepare(`
  INSERT INTO user_game_activity (player_key, game_name, last_counted_at, plays)
  VALUES (@player, @game, @now, 1)
  ON CONFLICT(player_key, game_name) DO UPDATE SET
    last_counted_at = @now,
    plays = plays + 1
  WHERE last_counted_at <= @cooldownStart
`);

const resetPeriods = db.transaction((now: Date) => {
  const month = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay());
  const week = weekStart.toISOString();
  const previousMonth = metadata.get("popularity_month_reset");
  const previousWeek = metadata.get("popularity_week_reset");
  if (previousMonth !== month) {
    if (previousMonth) gamePopularity.resetMonthly();
    metadata.set("popularity_month_reset", month);
  }
  if (previousWeek !== week) {
    if (previousWeek) gamePopularity.resetWeekly();
    metadata.set("popularity_week_reset", week);
  }
});

export function refreshPopularityPeriods() {
  resetPeriods.immediate(new Date());
}

function recordPlay(player: string, game: string, url: string, now: number) {
  resetPeriods(new Date(now));
  const result = countPlay.run({ player, game, now, cooldownStart: now - playCooldownMs });
  if (!result.changes) return;
  if (gamePopularity.get(game)) gamePopularity.increment(game);
  else gamePopularity.upsert({ game_name: game, url, all_time: 1, monthly: 1, weekly: 1 });
}

// The launcher can put the site in a cross-site frame where the browser omits
// the guest cookie. Bind subsequent signals to the identity that loaded the game.
db.exec(`
  CREATE TABLE IF NOT EXISTS game_activity_views (
    view_id TEXT PRIMARY KEY,
    player_key TEXT NOT NULL,
    game_name TEXT NOT NULL,
    last_seen_at INTEGER NOT NULL,
    sequence INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_game_activity_views_last_seen ON game_activity_views(last_seen_at);
`);

const insertView = db.prepare("INSERT INTO game_activity_views (view_id, player_key, game_name, last_seen_at) VALUES (?, ?, ?, ?)");
const getView = db.prepare("SELECT player_key, game_name, sequence FROM game_activity_views WHERE view_id = ?");
const updateView = db.prepare("UPDATE game_activity_views SET sequence = ?, last_seen_at = ? WHERE view_id = ?");
const pruneViews = db.prepare("DELETE FROM game_activity_views WHERE last_seen_at < ?");

export const recordGameView = db.transaction((player: string, game: string, url: string, now = Date.now()) => {
  const view = randomUUID();
  // Test accounts still get a view, so later signals from that page stay bound to the account and get dropped.
  if (!isTestPlayer(player)) recordPlay(player, game, url, now);
  pruneViews.run(now - viewRetentionMs);
  insertView.run(view, player, game, now);
  return view;
}).immediate;

// A tool can own the foreground clock but can never add game plays or leaderboard time.
const toolPrefix = "tool:";
export const recordToolView = db.transaction((player: string, name: string, now = Date.now()) => {
  if (isTestPlayer(player)) return;
  recordTool(player, name, now);
  const view = randomUUID();
  pruneViews.run(now - viewRetentionMs);
  insertView.run(view, player, toolPrefix + name, now);
  return view;
}).immediate;

const getClock = db.prepare("SELECT game_name, view_id, last_seen_at FROM active_game_play WHERE player_key = ?");
const hasGame = db.prepare("SELECT 1 FROM user_game_activity WHERE player_key = ? AND game_name = ?");
const setClock = db.prepare(`
  INSERT INTO active_game_play (player_key, game_name, view_id, last_seen_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(player_key) DO UPDATE SET game_name = excluded.game_name,
    view_id = excluded.view_id, last_seen_at = excluded.last_seen_at
`);
const clearClock = db.prepare("DELETE FROM active_game_play WHERE player_key = ?");
const addPlaytime = db.prepare(`
  UPDATE user_game_activity SET playtime_ms = playtime_ms + ?
  WHERE player_key = ? AND game_name = ?
`);

export type ActivitySignal = "start" | "tick" | "stop";

function recordSignal(player: string, game: string, view: string, signal: ActivitySignal, now: number, tool?: string) {
  const clock = getClock.get(player) as { game_name: string; view_id: string; last_seen_at: number } | undefined;
  const ownsClock = clock?.game_name === game && clock.view_id === view;
  const elapsed = clock ? now - clock.last_seen_at : 0;
  const expired = elapsed > maxHeartbeatGapMs;

  if (elapsed < 0) return;
  if ((signal === "start" || signal === "tick" && (!clock || expired)) && !ownsClock) {
    if (tool || hasGame.get(player, game)) setClock.run(player, game, view, now);
    return;
  }
  if (!ownsClock) return;
  // A live heartbeat can arrive late when the browser throttles timers.
  // Credit at most one capped interval and leave stale starts/stops uncredited.
  if (elapsed > 0 && (!expired || signal === "tick")) {
    const duration = Math.min(elapsed, maxHeartbeatGapMs);
    if (tool) countToolSpan(player, tool, now, duration);
    else addPlaytime.run(duration, player, game);
  }
  if (signal === "stop") clearClock.run(player);
  else setClock.run(player, game, view, now);
}

export const recordGameActivity = db.transaction((
  player: string, game: string, view: string, signal: ActivitySignal | "open" | "input", now: number, sequence?: number,
) => {
  const registered = getView.get(view) as { player_key: string; game_name: string; sequence: number } | undefined;
  if (registered) {
    if (registered.game_name !== game) return;
    if (registered.player_key.startsWith("account:") && player.startsWith("account:") && player !== registered.player_key) return;
    player = registered.player_key;
  }
  if (isTestPlayer(player)) return;
  if (signal === "open" || signal === "input") return player;

  if (registered) {
    const nextSequence = sequence ?? registered.sequence + 1;
    if (nextSequence <= registered.sequence) return;
    updateView.run(nextSequence, now, view);
  }
  recordSignal(player, game, view, signal, now);
  return player;
}).immediate;

export const recordToolActivity = db.transaction((
  player: string, view: string, signal: ActivitySignal, sequence: number, now = Date.now(),
) => {
  const registered = getView.get(view) as { player_key: string; game_name: string; sequence: number } | undefined;
  if (!registered?.game_name.startsWith(toolPrefix) || sequence <= registered.sequence) return;
  // Never transfer a running page's time to a new login.
  if (player !== registered.player_key || isTestPlayer(player)) return;
  updateView.run(sequence, now, view);
  recordSignal(player, registered.game_name, view, signal, now, registered.game_name.slice(toolPrefix.length));
}).immediate;
