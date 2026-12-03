import { createHash } from "node:crypto";
import { db, gamePopularity, metadata } from "./database.js";

const playCooldownMs = 60 * 60 * 1000;
const maxHeartbeatGapMs = 30_000;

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

const recordPlay = db.transaction((player: string, game: string, url: string, now: number) => {
  resetPeriods(new Date(now));
  const result = countPlay.run({ player, game, now, cooldownStart: now - playCooldownMs });
  if (!result.changes) return false;
  if (gamePopularity.get(game)) gamePopularity.increment(game);
  else gamePopularity.upsert({ game_name: game, url, all_time: 1, monthly: 1, weekly: 1 });
  return true;
});

export const recordGamePlay = (player: string, game: string, url: string, now = Date.now()) =>
  recordPlay.immediate(player, game, url, now);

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

const recordSignal = db.transaction((player: string, game: string, view: string, signal: ActivitySignal, now: number) => {
  const clock = getClock.get(player) as { game_name: string; view_id: string; last_seen_at: number } | undefined;
  const ownsClock = clock?.game_name === game && clock.view_id === view;
  const elapsed = clock ? now - clock.last_seen_at : 0;
  const expired = elapsed > maxHeartbeatGapMs;

  if (signal === "start" || (signal === "tick" && (!clock || expired))) {
    if (hasGame.get(player, game)) setClock.run(player, game, view, now);
    return;
  }
  if (!ownsClock || elapsed < 0) return;
  if (!expired && elapsed > 0) addPlaytime.run(elapsed, player, game);
  if (signal === "stop") clearClock.run(player);
  else setClock.run(player, game, view, now);
});

export const recordGameSignal = (player: string, game: string, view: string, signal: ActivitySignal, now = Date.now()) =>
  recordSignal.immediate(player, game, view, signal, now);
