// Game leaderboards. See README.md in this folder for how to add a game.
import { db, users } from "../database.js";
import { mergeTasteActivity } from "../taste-activity.js";
import { playerKey } from "../game-activity.js";
import type { SaveData } from "../../static/assets/js/save-units.js";
import { lastSaveHash, mergeSaveStats, observe, rememberSaveHash } from "./store.js";
import type { Adapter, StatDef } from "./types.js";
import krillion, { finishStaleRuns, krillionDay, krillionSaveUploaded, refreshStreaks } from "./games/krillion.js";
import game2048 from "./games/2048.js";
import { btd2, btd3, btd4, btd5 } from "./games/btd.js";
import bloonsPlayerPack from "./games/bloons-player-pack.js";
import tunnelRush from "./games/tunnel-rush.js";
import suika from "./games/suika.js";
import slope, { slope2 } from "./games/slope.js";
import run1 from "./games/run-1.js";
import run2 from "./games/run-2.js";
import run3 from "./games/run-3.js";
import cubefield from "./games/cubefield.js";
import coreBall from "./games/core-ball.js";
import cookieClicker from "./games/cookie-clicker.js";
import { clickerHeroesRemake, clickerHeroesUpdated } from "./games/clicker-heroes.js";
import bitlife from "./games/bitlife.js";
import retroBowl from "./games/retro-bowl.js";
import gunspin from "./games/gunspin.js";
import ballBlast from "./games/ball-blast.js";
import { stickmanHook, stickmanHookStandalone } from "./games/stickman-hook.js";
import polyTrack from "./games/poly-track.js";
import spaceWaves from "./games/space-waves.js";
import brotato from "./games/brotato.js";
import globle from "./games/globle.js";
import driftBoss from "./games/drift-boss.js";
import unkrillion, { finishStaleRuns as finishStaleUnkrillion, refreshStreaks as refreshUnkrillionStreaks, unkrillionDay } from "./games/unkrillion.js";

// ---- Register adapters here (one import above, one entry below). ----
const registered: Adapter[] = [krillion, game2048, tunnelRush, btd2, btd3, btd4, btd5, bloonsPlayerPack, slope, slope2, run1, run2, run3, cubefield, coreBall, suika, cookieClicker, clickerHeroesRemake, clickerHeroesUpdated, bitlife, retroBowl, gunspin, ballBlast, stickmanHook, stickmanHookStandalone, polyTrack, spaceWaves, brotato, globle, unkrillion, driftBoss];

/** Boards with their own stats, by id. Only games with an adapter have a board: the owner wants scores, not playtime. */
export const adapters = new Map<string, Adapter>();
/** Catalog name -> its adapter and version label. */
const byGame = new Map<string, { adapter: Adapter; version: string }>();
for (const adapter of registered) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(adapter.id) || adapters.has(adapter.id)) throw new Error(`Leaderboard adapter id "${adapter.id}" is invalid or taken`);
  adapters.set(adapter.id, adapter);
  for (const entry of adapter.games) {
    if (byGame.has(entry.name)) throw new Error(`"${entry.name}" is in two leaderboard adapters`);
    byGame.set(entry.name, { adapter, version: entry.version ?? entry.name });
  }
}

export function adapterForGame(game: string) {
  return byGame.get(game);
}

/** The board a catalog game belongs to: its adapter's id, or the game's own name. */
export function boardOfGame(game: string): string {
  return byGame.get(game)?.adapter.id ?? game;
}

/** Plays and time played, from the site's own analytics. Not shown on boards (the owner wants scores only); kept so
 * guest merging and old code paths still understand them. */
export const activityStats: StatDef[] = [
  {
    id: "plays", label: "Plays", type: "count", sort: "desc", format: "int", across: "sum",
    description: "Times opened (at most once an hour).", period: { agg: "sum" },
  },
  {
    id: "playtime", label: "Time played", type: "time", sort: "desc", format: "duration", across: "sum",
    description: "Time spent with the game open and active.", period: { agg: "sum" },
  },
];

export function isActivityStat(stat: StatDef) {
  return activityStats.includes(stat);
}

/** Visible stats on a board, in tab order. */
export function statsFor(board: string): StatDef[] {
  return adapters.get(board)?.stats.filter(stat => !stat.hidden) ?? [];
}

export function findStat(board: string, id: string): StatDef | undefined {
  return adapters.get(board)?.stats.find(stat => stat.id === id);
}

/** Save sync calls this after it stores a newer save for a signed-in player. Cheap for games without an adapter. */
export function saveStored(username: string, game: string, data: SaveData, hash: string, savedAt: number) {
  const found = byGame.get(game);
  if (!found) return;
  const { adapter, version } = found;
  try {
    if (adapter === krillion) {
      krillionSaveUploaded(username, data.localStorage, savedAt);
      return;
    }
    if (adapter.source !== "save" || !adapter.fromSave) return;
    const player = `account:${username}`;
    if (lastSaveHash(game, player) === hash) return;
    const readings = adapter.fromSave(data, { game, version });
    if (readings) observe(adapter, player, readings, version, savedAt);
    rememberSaveHash(game, player, hash);
  } catch (error) {
    console.error(`Leaderboard: couldn't read ${username}'s ${game} save:`, error);
  }
}

/** Which localStorage keys a guest's game page may send for this game ("/regex/" entries are patterns). */
export function guestKeyMatcher(game: string): ((key: string) => boolean) | null {
  const found = byGame.get(game);
  if (!found?.adapter.fromSave || !found.adapter.saveKeys?.length) return null;
  const tests = found.adapter.saveKeys.map(entry => {
    const pattern = /^\/(.+)\/([a-z]*)$/.exec(entry);
    return pattern ? (key: string) => new RegExp(pattern[1], pattern[2]).test(key) : (key: string) => key === entry;
  });
  return key => tests.some(test => test(key));
}

/** A guest's own reading of a save-based game, sent from the game page. Never public; merged on signup. */
export function guestReport(player: string, game: string, storage: Record<string, string>) {
  const found = byGame.get(game);
  const allowed = guestKeyMatcher(game);
  if (!found?.adapter.fromSave || !allowed || !player.startsWith("guest:")) return false;
  const localStorage: Record<string, string> = {};
  let size = 0;
  for (const [key, value] of Object.entries(storage)) {
    if (typeof value !== "string" || !allowed(key)) continue;
    size += key.length + value.length;
    if (size > 400_000) break;
    localStorage[key] = value;
  }
  let readings;
  try {
    readings = found.adapter.fromSave({ localStorage, cookies: {}, databases: [] }, { game, version: found.version });
  } catch {
    return false; // not a save the game could have written
  }
  return readings ? observe(found.adapter, player, readings, found.version) : false;
}

/**
 * Moves everything a guest earned to an account: adapter stats, Krillion games, plays and playtime.
 * Runs when a guest signs up or logs in from the same browser. Idempotent, because the guest's rows are
 * moved, not copied, so a second login finds nothing left to add.
 */
export function mergeGuestProgress(session: string, username: string) {
  if (!session.startsWith("GUEST-ACCOUNT-") || !users.get(username)) return;
  const guest = playerKey(undefined, session);
  const account = playerKey(username, "");
  try {
    for (const adapter of adapters.values()) {
      if (adapter.mergeGuest) adapter.mergeGuest(guest, account);
      else mergeSaveStats(adapter, guest, account);
    }
    db.transaction(() => {
      // Plays and playtime per game (all time), then the play sessions and hourly analytics behind the week/month boards.
      db.prepare(`
        INSERT INTO user_game_activity (player_key, game_name, last_counted_at, plays, playtime_ms)
        SELECT ?, game_name, last_counted_at, plays, playtime_ms FROM user_game_activity WHERE player_key = ?
        ON CONFLICT(player_key, game_name) DO UPDATE SET plays = plays + excluded.plays,
          playtime_ms = playtime_ms + excluded.playtime_ms, last_counted_at = max(last_counted_at, excluded.last_counted_at)
      `).run(account, guest);
      db.prepare("DELETE FROM user_game_activity WHERE player_key = ?").run(guest);
      mergeTasteActivity(guest, account);
      // A game still open in another tab keeps counting, for the account. Tool pages stay with the guest, because
      // their time never moves to a new login (see recordToolActivity).
      db.prepare("UPDATE game_activity_views SET player_key = ? WHERE player_key = ? AND game_name NOT LIKE 'tool:%'").run(account, guest);
      db.prepare("UPDATE OR IGNORE active_game_play SET player_key = ? WHERE player_key = ? AND game_name NOT LIKE 'tool:%'").run(account, guest);
      db.prepare("DELETE FROM active_game_play WHERE player_key = ? AND game_name NOT LIKE 'tool:%'").run(guest);
    }).immediate();
  } catch (error) {
    console.error(`Leaderboard: couldn't move guest progress to ${username}:`, error);
  }
}

/** Reads saves that changed since the last start, finishes abandoned Krillion games, and ends lapsed streaks. */
export function startLeaderboards() {
  for (const adapter of adapters.values()) {
    try {
      adapter.init?.();
    } catch (error) {
      console.error(`Leaderboard: ${adapter.id} failed to start:`, error);
    }
  }
  setImmediate(() => {
    for (const [game, { adapter }] of byGame) {
      if (adapter.source !== "save") continue;
      const rows = db.prepare(`SELECT username, data, hash, updated_at FROM game_saves WHERE game = ? AND NOT EXISTS
        (SELECT 1 FROM lb_save_seen s WHERE s.game = game_saves.game AND s.player = 'account:' || game_saves.username AND s.hash = game_saves.hash)`).all(game) as
        { username: string; data: string; hash: string; updated_at: number }[];
      for (const row of rows) {
        try {
          saveStored(row.username, game, JSON.parse(row.data), row.hash, row.updated_at);
        } catch { /* unreadable save: skip */ }
      }
    }
  });
  let lastDay = "";
  let lastUnkrillionDay = "";
  const tick = () => {
    try {
      finishStaleRuns();
      finishStaleUnkrillion();
      const day = krillionDay();
      if (day !== lastDay) {
        lastDay = day;
        refreshStreaks();
      }
      if (unkrillionDay() !== lastUnkrillionDay) {
        lastUnkrillionDay = unkrillionDay();
        refreshUnkrillionStreaks();
      }
    } catch (error) {
      console.error("Leaderboard: periodic job failed:", error);
    }
  };
  setTimeout(tick, 30_000).unref();
  setInterval(tick, 5 * 60_000).unref();
}
