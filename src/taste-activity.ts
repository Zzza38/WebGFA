import { db, isTestPlayer } from "./database.js";

import { countSpan, countStart, mergeAnalytics } from "./player-analytics.js";

export type TasteSignal = "open" | "start" | "input" | "tick" | "stop";
const maxHeartbeatGap = 30_000;

db.exec(`
  CREATE TABLE IF NOT EXISTS taste_sessions (
    player TEXT NOT NULL,
    game TEXT NOT NULL,
    view TEXT NOT NULL,
    visit TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    input_at INTEGER,
    active_ms INTEGER NOT NULL DEFAULT 0,
    last_at INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL DEFAULT 0,
    switched_to TEXT,
    next_view TEXT,
    PRIMARY KEY (player, view)
  );
  CREATE INDEX IF NOT EXISTS taste_visit_order ON taste_sessions(player, visit, started_at DESC);
  CREATE INDEX IF NOT EXISTS taste_game_inputs ON taste_sessions(game, input_at) WHERE input_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS taste_inputs_time ON taste_sessions(input_at DESC) WHERE input_at IS NOT NULL;
  CREATE TEMP VIEW IF NOT EXISTS counted_taste_sessions AS
    SELECT * FROM main.taste_sessions WHERE player NOT IN (SELECT player_key FROM test_players);
`);

interface Session {
  visit: string;
  view: string;
  game: string;
  input_at: number | null;
  last_at: number;
  active: number;
  seq: number;
}

const findSession = db.prepare("SELECT * FROM taste_sessions WHERE player = ? AND view = ?");
const lastSession = db.prepare(`
  SELECT * FROM taste_sessions WHERE player = ? AND visit = ?
  ORDER BY started_at DESC, rowid DESC LIMIT 1
`);
const createSession = db.prepare(`
  INSERT INTO taste_sessions (player, game, view, visit, started_at, last_at)
  VALUES (?, ?, ?, ?, ?, ?)
`);
const linkSession = db.prepare(`
  UPDATE taste_sessions SET next_view = ?, switched_to = ?, active_ms = active_ms + ?, active = 0
  WHERE player = ? AND view = ?
`);
const updateSession = db.prepare(`
  UPDATE taste_sessions SET input_at = COALESCE(input_at, ?), active_ms = active_ms + ?,
    last_at = ?, active = ?, seq = ? WHERE player = ? AND view = ?
`);
const markInput = db.prepare("UPDATE taste_sessions SET input_at = ? WHERE player = ? AND view = ? AND input_at IS NULL");

function elapsedPlaying(session: Session, now: number) {
  const delta = now - session.last_at;
  return session.active && session.input_at !== null && delta > 0 && delta <= maxHeartbeatGap ? delta : 0;
}

const signalTransaction = db.transaction((player: string, game: string, view: string, visit: string,
  signal: TasteSignal, now: number, sequence?: number) => {
  let session = findSession.get(player, view) as Session | undefined;
  if (!session) {
    if (signal === "stop") return;
    const previous = lastSession.get(player, visit) as Session | undefined;
    if (previous) {
      countSpan(player, previous.game, now, elapsedPlaying(previous, now));
      linkSession.run(view, previous.game === game ? null : game, elapsedPlaying(previous, now), player, previous.view);
    }
    createSession.run(player, game, view, visit, now, now);
    session = { game, view, visit, seq: 0, input_at: null, last_at: now, active: 0 };
  }
  if (session.game !== game || session.visit !== visit) return;
  const seq = sequence ?? session.seq + 1;
  if (seq <= session.seq || now < session.last_at) {
    // Input is a one-way flag, even if its request arrived after a heartbeat.
    if (signal === "input" && markInput.run(now, player, view).changes) countStart(player, game, now);
    return;
  }
  if (signal === "input" && session.input_at === null) countStart(player, game, now);
  countSpan(player, game, now, elapsedPlaying(session, now));
  updateSession.run(signal === "input" ? now : null, elapsedPlaying(session, now), now,
    signal === "stop" || signal === "open" ? 0 : 1, seq, player, view);
});

export function recordTasteSignal(player: string, game: string, view: string, visit: string,
  signal: TasteSignal, now = Date.now(), sequence?: number) {
  if (isTestPlayer(player)) return;
  signalTransaction.immediate(player, game, view, visit, signal, now, sequence);
}

const mergeSessions = db.transaction((guest: string, account: string) => {
  mergeAnalytics(guest, account);
  db.prepare("UPDATE OR IGNORE taste_sessions SET player = ? WHERE player = ?").run(account, guest);
  db.prepare("DELETE FROM taste_sessions WHERE player = ?").run(guest);
});

export function mergeTasteActivity(guest: string, account: string) {
  if (guest.startsWith("guest:") && account.startsWith("account:")) mergeSessions(guest, account);
}
