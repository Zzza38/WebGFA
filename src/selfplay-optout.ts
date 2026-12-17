import { db, metadata, users } from "./database.js";

// Opted-out accounts skip the script on new pages. The proxy blocks requests immediately,
// and open tabs check the setting periodically to stop their workers.
db.exec(`CREATE TABLE IF NOT EXISTS selfplay_optouts (
  username TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  by TEXT NOT NULL
)`);

const isOut = db.prepare("SELECT 1 FROM selfplay_optouts WHERE username = ?");
const add = db.prepare("INSERT INTO selfplay_optouts (username, at, by) VALUES (?, ?, ?) ON CONFLICT(username) DO NOTHING");
const remove = db.prepare("DELETE FROM selfplay_optouts WHERE username = ?");
const list = db.prepare("SELECT username, at, by FROM selfplay_optouts ORDER BY username COLLATE NOCASE");

/** Set metadata "selfplay_disabled" to "1" to turn self-play off for everyone, guests included. */
export function selfplayDisabled(): boolean {
  return metadata.get("selfplay_disabled") === "1";
}

export function selfplayOptedOut(username: string | undefined | null): boolean {
  if (selfplayDisabled()) return true;
  return !!username && username !== "guest" && !!isOut.get(username);
}

/** The opted-out account behind a session cookie, if any. */
export function selfplayOptedOutSession(session: string | undefined): boolean {
  if (selfplayDisabled()) return true;
  if (!session || session.startsWith("GUEST-ACCOUNT-")) return false;
  return selfplayOptedOut(users.getBySessionId(session)?.username);
}

export function setSelfplayOptOut(username: string, optedOut: boolean, admin: string): boolean {
  const account = users.findByName(username);
  if (!account || account.username === "guest") return false;
  username = account.username;
  if (optedOut) add.run(username, Date.now(), admin);
  else remove.run(username);
  return true;
}

export function selfplayOptOuts(): { username: string; at: number; by: string }[] {
  return list.all() as { username: string; at: number; by: string }[];
}

// Per-account core limits an admin set. No row means "auto" (bg.js picks from the machine's core count).
db.exec(`CREATE TABLE IF NOT EXISTS selfplay_cores (
  username TEXT PRIMARY KEY,
  cores INTEGER NOT NULL CHECK (cores BETWEEN 1 AND 16),
  at INTEGER NOT NULL,
  by TEXT NOT NULL
)`);

const getCores = db.prepare("SELECT cores FROM selfplay_cores WHERE username = ?");
const putCores = db.prepare(`INSERT INTO selfplay_cores (username, cores, at, by) VALUES (?, ?, ?, ?)
  ON CONFLICT(username) DO UPDATE SET cores = excluded.cores, at = excluded.at, by = excluded.by`);
const dropCores = db.prepare("DELETE FROM selfplay_cores WHERE username = ?");
const listCores = db.prepare("SELECT username, cores, at, by FROM selfplay_cores ORDER BY username COLLATE NOCASE");

export const MAX_SELFPLAY_CORES = 16;

/** The admin's core limit for an account, or null for auto. */
export function selfplayCores(username: string | undefined | null): number | null {
  if (!username || username === "guest") return null;
  return (getCores.get(username) as { cores: number } | undefined)?.cores ?? null;
}

/** Sets an account's core limit; null goes back to auto. False when there's no such account. */
export function setSelfplayCores(username: string, cores: number | null, admin: string): boolean {
  const account = users.findByName(username);
  if (!account || account.username === "guest") return false;
  if (cores === null) dropCores.run(account.username);
  else putCores.run(account.username, cores, Date.now(), admin);
  return true;
}

export function selfplayCoreLimits(): { username: string; cores: number; at: number; by: string }[] {
  return listCores.all() as { username: string; cores: number; at: number; by: string }[];
}
