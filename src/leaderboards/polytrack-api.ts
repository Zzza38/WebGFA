// Poly Track's in-game leaderboard, answered from WebGFA's poly-track board.
//   GET /api/polytrack/leaderboard?trackId=&skip=&amount=[&userTokenHash=]   one track's ranking, in the game's shape
//   GET /api/polytrack/recordings?recordingIds=1,2                           ghost replays for leaderboard entries
// The game page (scripts/game-loaders/poly-track.html) sends the game's requests for vps.kodub.com here instead.
// Scores still come only from save sync (src/leaderboards/games/poly-track.ts): the page answers uploads and profile
// calls itself, so nothing here writes. Rankings use the board's own rules, so test accounts and flagged or removed
// entries never appear. Responses depend on who asks (their own entry and position), so they're private.
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { db, users } from "../database.js";
import { publicRanking } from "./boards.js";
import { catKey, catValues } from "./store.js";
import { TRACKS } from "./games/poly-track.js";

const BOARD = "poly-track";
const STAT = "time";
const GAME = "Poly Track";
const CACHE = "private, max-age=15";
const TRACK_ID = /^[0-9a-f]{64}$/;
const TRACK_IDS = Object.fromEntries(Object.entries(TRACKS).map(([id, name]) => [name, id]));
// What the game itself shows as "Pending": WebGFA checks saved times against the board's bounds, but it doesn't
// replay runs the way Kodub's verifiers do.
const PENDING = 0;

const rowIds = db.prepare("SELECT rowid AS id, player FROM lb_current WHERE board = ? AND stat = ? AND cat = ?");
const rowById = db.prepare("SELECT board, stat, cat, player, value FROM lb_current WHERE rowid = ?");
// Prepared on first use: game_saves is created by src/saves.ts, which may load after this module.
let saveOf: Record<"hash" | "data", { get(...params: unknown[]): unknown }> | undefined;

interface SavedRun { recording: string; frames: number }
interface SavedRuns { hash: string; size: number; byTrack: Map<string, SavedRun[]> }
/** Runs read from the last few saves, newest last. Reading one again means parsing up to 10 MB. */
const savedRuns = new Map<string, SavedRuns>();
const MAX_SAVES = 10;
const MAX_CHARS = 20_000_000;
const RECORD_KEY = /^polytrack_v4_prod_record_\d+_default_([0-9a-f]{64})$/;

/** Every bundled track's runs in a player's save as it is now, or null without a save. */
function runsOf(username: string): SavedRuns["byTrack"] | null {
  saveOf ??= {
    hash: db.prepare("SELECT hash FROM game_saves WHERE username = ? AND game = ?"),
    data: db.prepare("SELECT data FROM game_saves WHERE username = ? AND game = ?"),
  };
  const hash = (saveOf.hash.get(username, GAME) as { hash: string } | undefined)?.hash;
  if (hash === undefined) return null;
  let runs = savedRuns.get(username);
  if (runs?.hash !== hash) {
    runs = { hash, size: 0, byTrack: new Map() };
    let storage: Record<string, unknown> = {};
    try {
      storage = (JSON.parse((saveOf.data.get(username, GAME) as { data: string }).data) as { localStorage?: Record<string, unknown> }).localStorage ?? {};
    } catch { /* an unreadable save has no runs */ }
    for (const [name, value] of Object.entries(storage)) {
      const track = RECORD_KEY.exec(name)?.[1];
      if (!track || !TRACKS[track] || typeof value !== "string") continue;
      try {
        const record = JSON.parse(value) as { frames?: unknown; recording?: unknown };
        const frames = Number.parseInt(String(record.frames), 10);
        if (typeof record.recording !== "string" || !/^[\w-]{1,200000}$/.test(record.recording) || !Number.isSafeInteger(frames)) continue;
        const list = runs.byTrack.get(track);
        if (list) list.push({ recording: record.recording, frames });
        else runs.byTrack.set(track, [{ recording: record.recording, frames }]);
        runs.size += record.recording.length + 100;
      } catch { /* not a record */ }
    }
  }
  savedRuns.delete(username);
  savedRuns.set(username, runs);
  let size = [...savedRuns.values()].reduce((sum, entry) => sum + entry.size, 0);
  for (const [name, entry] of savedRuns) {
    if (name === username || (savedRuns.size <= MAX_SAVES && size <= MAX_CHARS)) break;
    savedRuns.delete(name);
    size -= entry.size;
  }
  return runs.byTrack;
}

function signedIn(request: FastifyRequest): string | null {
  const session = String(request.cookies.uid ?? "");
  if (!session || session.startsWith("GUEST-ACCOUNT-")) return null;
  const user = users.getBySessionId(session);
  return user ? "account:" + user.username : null;
}

/** A steady car color per player, so the list isn't all grey. Primary color only; the rest are the game's defaults. */
function carColors(player: string) {
  return createHash("sha256").update("polytrack " + player).digest("hex").slice(0, 6) + "ffffff131313666666";
}

function int(value: string | undefined, fallback: number, max: number) {
  const number = Number.parseInt(value ?? "", 10);
  return Number.isSafeInteger(number) && number >= 0 ? Math.min(number, max) : fallback;
}

export function polyTrackLeaderboard(params: Record<string, string>, viewer: string | null) {
  const track = TRACK_ID.test(params.trackId ?? "") ? TRACKS[params.trackId] : undefined;
  // Tracks built in the editor (and anything unknown) have no WebGFA board: an empty list, not an error.
  if (!track) return { total: 0, entries: [], userEntry: null };
  const skip = int(params.skip, 0, 1_000_000);
  const amount = Math.max(1, int(params.amount, 20, 100));
  const tokenHash = typeof params.userTokenHash === "string" && /^[\w+/=.-]{1,200}$/.test(params.userTokenHash) ? params.userTokenHash : null;
  const rows = publicRanking(BOARD, STAT, [track]);
  const ids = new Map((rowIds.all(BOARD, STAT, catKey([track])) as { id: number; player: string }[]).map(row => [row.player, row.id]));
  const entries = rows.slice(skip, skip + amount).map(row => {
    const id = ids.get(row.player) ?? 0;
    return {
      id,
      // The game marks an entry as "You" when userId equals the token hash it sent. Everyone else gets an opaque id.
      userId: row.player === viewer && tokenHash ? tokenHash : "webgfa-" + id,
      name: row.name,
      frames: row.value,
      carColors: carColors(row.player),
      verifiedState: PENDING,
    };
  });
  const own = viewer ? rows.findIndex(row => row.player === viewer) : -1;
  const userEntry = own < 0 ? null : { position: own + 1, frames: rows[own].value, id: ids.get(viewer!) ?? 0 };
  return { total: rows.length, entries, userEntry };
}

/** The saved run behind one leaderboard entry, or null when it's gone, hidden or not in the player's save. */
export function polyTrackRecording(id: number) {
  const row = rowById.get(id) as { board: string; stat: string; cat: string; player: string; value: number } | undefined;
  if (!row || row.board !== BOARD || row.stat !== STAT || !row.player.startsWith("account:")) return null;
  const [track] = catValues(row.cat);
  const trackId = TRACK_IDS[track];
  if (!trackId) return null;
  // Only entries the board shows publicly: no removed, flagged or test-account runs.
  if (!publicRanking(BOARD, STAT, [track]).some(entry => entry.player === row.player && entry.value === row.value)) return null;
  // The run the board ranks; if the save has moved on, its closest record.
  let best: SavedRun | null = null;
  for (const run of runsOf(row.player.slice("account:".length))?.get(trackId) ?? []) {
    if (!best || Math.abs(run.frames - row.value) < Math.abs(best.frames - row.value)) best = run;
  }
  return best && { recording: best.recording, frames: best.frames, verifiedState: PENDING, carColors: carColors(row.player) };
}

export function registerPolyTrackApi(fastify: FastifyInstance) {
  fastify.get("/api/polytrack/leaderboard", async (request, reply) => {
    const params = Object.fromEntries(Object.entries((request.query ?? {}) as Record<string, unknown>)
      .filter(([, value]) => typeof value === "string")) as Record<string, string>;
    return reply.header("Cache-Control", CACHE).send(polyTrackLeaderboard(params, signedIn(request)));
  });
  fastify.get("/api/polytrack/recordings", async (request, reply) => {
    const raw = String((request.query as Record<string, unknown>)?.recordingIds ?? "");
    const ids = raw.split(",").slice(0, 10).map(id => /^\d{1,15}$/.test(id) ? Number(id) : 0);
    const runs = new Map([...new Set(ids)].map(id => [id, id > 0 ? polyTrackRecording(id) : null]));
    // One answer per requested id, in order: the game matches them by position.
    return reply.header("Cache-Control", "private, max-age=60").send(ids.map(id => runs.get(id)));
  });
}
