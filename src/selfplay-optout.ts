import { db, users } from "./database.js";

// Accounts an admin has taken out of background chess self-play (static/selfplay/bg.js). Their pages don't get the
// self-play script, and the self-play proxy (src/selfplay.ts) refuses their requests, which also stops a worker that
// was already running in an open tab. Guests can't be listed: they have no username.
db.exec(`CREATE TABLE IF NOT EXISTS selfplay_optouts (
  username TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  by TEXT NOT NULL
)`);

const isOut = db.prepare("SELECT 1 FROM selfplay_optouts WHERE username = ?");
const add = db.prepare("INSERT INTO selfplay_optouts (username, at, by) VALUES (?, ?, ?) ON CONFLICT(username) DO NOTHING");
const remove = db.prepare("DELETE FROM selfplay_optouts WHERE username = ?");
const list = db.prepare("SELECT username, at, by FROM selfplay_optouts ORDER BY username COLLATE NOCASE");

export function selfplayOptedOut(username: string | undefined | null): boolean {
  return !!username && username !== "guest" && !!isOut.get(username);
}

/** The opted-out account behind a session cookie, if any. */
export function selfplayOptedOutSession(session: string | undefined): boolean {
  if (!session || session.startsWith("GUEST-ACCOUNT-")) return false;
  return selfplayOptedOut(users.getBySessionId(session)?.username);
}

export function setSelfplayOptOut(username: string, optedOut: boolean, admin: string): boolean {
  if (!users.exists(username)) return false;
  if (optedOut) add.run(username, Date.now(), admin);
  else remove.run(username);
  return true;
}

export function selfplayOptOuts(): { username: string; at: number; by: string }[] {
  return list.all() as { username: string; at: number; by: string }[];
}
