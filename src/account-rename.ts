// Renaming an account. The username is the key of the users table and is copied into many others, either as
// the plain name or as the player key "account:<name>". renameAccount moves all of them in one transaction,
// then updates what lives outside this database (the Messages database and the request log).
//
// An admin can also require an account to choose a new name. While that's set, the account can't use the site
// until it picks one (src/server.ts sends it to /account/rename/), and its previous names still log in, but only
// to reach that screen. Those old names are kept as salted hashes, never as text, and are dropped once the
// account has picked its new name.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { FastifyReply, FastifyRequest } from "fastify";
import { db, dropExpiredSignups, users, type DbUser } from "./database.js";
import { touch as refreshLeaderboards } from "./leaderboards/store.js";
import { NAME_NOT_ALLOWED, usernameAllowed } from "./username-filter.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS rename_required (
    username TEXT PRIMARY KEY,
    set_at INTEGER NOT NULL,
    set_by TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS login_aliases (
    alias_hash TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_login_aliases_username ON login_aliases(username);
  -- Board names share the public @name namespace with accounts, but never work as logins.
  -- Keep names reserved after account deletion so old posts cannot be impersonated.
  CREATE TABLE IF NOT EXISTS board_aliases (
    name TEXT NOT NULL PRIMARY KEY COLLATE NOCASE,
    username TEXT UNIQUE REFERENCES users(username) ON UPDATE CASCADE ON DELETE SET NULL
  );
`);
// An old name logs in once. After that the row only keeps the name reserved.
if (!(db.prepare("PRAGMA table_info(login_aliases)").all() as { name: string }[]).some(column => column.name === "used_at")) {
  db.exec("ALTER TABLE login_aliases ADD COLUMN used_at INTEGER");
}
// Deleting an account used to leave these behind, which locked the next account with that name.
for (const table of ["rename_required", "login_aliases"]) {
  db.prepare(`DELETE FROM ${table} WHERE username NOT IN (SELECT username FROM users)`).run();
}

/** Columns that hold a plain account name. Missing tables (a fresh test database) are skipped. */
export const NAME_COLUMNS: [table: string, column: string][] = [
  ["users", "username"], ["coin_history", "username"], ["messages", "username"], ["user_sessions", "username"],
  ["verified_emails", "username"], ["debug_reports", "username"], ["game_saves", "username"], ["save_states", "username"],
  ["save_owners", "username"], ["quasar_identities", "username"], ["selfplay_batches", "account"], ["selfplay_hours", "account"],
  ["selfplay_cores", "username"], ["selfplay_cores", "by"], ["selfplay_optins", "username"], ["selfplay_optins", "by"],
  ["selfplay_optouts", "username"], ["selfplay_optouts", "by"], ["lb_boards", "by"], ["lb_flags", "by"],
  ["announcements", "author"], ["game_reports", "reporter"], ["rename_required", "username"], ["rename_required", "set_by"],
  ["board_posts", "author"], ["board_posts", "reviewer"], ["board_aliases", "username"],
  ["login_aliases", "username"],
];
/** Columns that hold a player key, "account:<name>" for accounts. */
export const PLAYER_COLUMNS: [table: string, column: string][] = [
  ["user_game_activity", "player_key"], ["active_game_play", "player_key"], ["game_activity_views", "player_key"],
  ["analytics_hours", "player"], ["taste_sessions", "player"], ["tool_hours", "player"], ["rec_tools", "player"],
  ["rec_impressions", "player"], ["rec_choices", "player"], ["rec_clicks", "player"], ["rec_feedback", "player"],
  ["lb_current", "player"], ["lb_snapshots", "player"], ["lb_save_seen", "player"], ["lb_resets", "player"],
  ["lb_flags", "player"], ["krillion_runs", "player"], ["unkrillion_runs", "player"],
];
/** Metadata keys made from an account name. */
export const METADATA_PREFIXES = ["cloak:", "saves_migrated:"];
/**
 * Synced app sign-ins are encrypted in the browser with a key salted with the account name, so a copy under
 * the new name could never be decrypted. They are dropped; each device keeps its own sign-ins, which it marks with
 * the account's app_owner id (src/app-logins.ts), and uploads them again once the password is typed there.
 */
export const DROPPED_TABLES = ["app_logins"];

export const USERNAME_RULE = /^[a-zA-Z0-9_-]{3,30}$/;
export const USERNAME_RULE_TEXT = "Usernames are 3 to 30 letters, numbers, dashes or underscores.";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function hasColumn(table: string, column: string) {
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column));
}

function aliasHash(name: string) {
  return createHash("sha256").update("webgfa-login-alias\n" + name.trim().toLowerCase()).digest("hex");
}

export type RenameResult = { ok: true; username: string } | { ok: false; status: number; error: string };

/** Checks a new name for an account (or a new account when `current` is undefined). */
export function checkNewUsername(name: unknown, current?: string, skipFilter = false): RenameResult {
  if (typeof name !== "string" || !USERNAME_RULE.test(name)) return { ok: false, status: 400, error: USERNAME_RULE_TEXT };
  if (name.toLowerCase() === "guest") return { ok: false, status: 409, error: "That username is taken." };
  if (!skipFilter && !usernameAllowed(name)) return { ok: false, status: 400, error: NAME_NOT_ALLOWED };
  dropExpiredSignups({ name, keep: current });
  // Names ignore capitalization at login, so "Sam" is taken when "sam" exists (unless it's this account itself).
  const holders = db.prepare("SELECT username FROM users WHERE username = ? COLLATE NOCASE").all(name) as { username: string }[];
  if (holders.some(row => row.username !== current)) return { ok: false, status: 409, error: "That username is taken." };
  if (db.prepare("SELECT 1 FROM board_aliases WHERE name = ?").get(name)) {
    return { ok: false, status: 409, error: "That username is taken." };
  }
  // Old names of accounts that still have to pick a new one stay reserved, so nobody can take them over.
  const alias = db.prepare("SELECT username FROM login_aliases WHERE alias_hash = ?").get(aliasHash(name)) as { username: string } | undefined;
  if (alias && alias.username !== current) return { ok: false, status: 409, error: "That username is taken." };
  return { ok: true, username: name };
}

/** Rows anywhere that already belong to `name`, e.g. left behind by a deleted account with that name. */
function leftovers(name: string) {
  const found: string[] = [];
  for (const [table, column] of NAME_COLUMNS) {
    if (hasColumn(table, column) && db.prepare(`SELECT 1 FROM "${table}" WHERE "${column}" = ? LIMIT 1`).get(name)) found.push(`${table}.${column}`);
  }
  for (const [table, column] of PLAYER_COLUMNS) {
    if (hasColumn(table, column) && db.prepare(`SELECT 1 FROM "${table}" WHERE "${column}" = ? LIMIT 1`).get("account:" + name)) found.push(`${table}.${column}`);
  }
  return found;
}

type RenameListener = (oldName: string, newName: string) => void | Promise<void>;
const listeners: RenameListener[] = [];

/** Runs after every rename, once the database has committed. src/server.ts uses it for the request log. */
export function onAccountRenamed(listener: RenameListener) {
  listeners.push(listener);
}

export interface RenameOptions {
  /** Who did it, for the audit columns ("system" for scripts). */
  by: string;
  /** Keep the old name as a login that only leads to the rename screen (forced renames). */
  keepOldLogin?: boolean;
  /** Skip the word filter. Only for picking temporary names that are known to be fine. */
  skipFilter?: boolean;
}

/** Moves every record of `oldName` to `newName`. Refuses taken, invalid or blocked names and leftover data. */
export function renameAccount(oldName: string, newName: string, options: RenameOptions): RenameResult {
  const account = users.get(oldName);
  if (!account || oldName === "guest") return { ok: false, status: 404, error: "No account with that username." };
  if (newName === oldName) return { ok: false, status: 400, error: "That's already the username." };
  const check = checkNewUsername(newName, oldName, options.skipFilter);
  if (!check.ok) return check;
  // Also when only the capitals change: a deleted account may have used that spelling. This account's own rows don't match it.
  if (leftovers(newName).length) return { ok: false, status: 409, error: "That username still has data from an old account. Pick another." };
  const oldPlayer = "account:" + oldName;
  const newPlayer = "account:" + newName;
  const now = Date.now();
  db.transaction(() => {
    // Foreign keys (coin_history, sessions, ...) are checked at commit, after every table has moved.
    db.pragma("defer_foreign_keys = ON");
    for (const table of DROPPED_TABLES) {
      if (hasColumn(table, "username")) db.prepare(`DELETE FROM "${table}" WHERE username = ?`).run(oldName);
    }
    for (const [table, column] of NAME_COLUMNS) {
      if (hasColumn(table, column)) db.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE "${column}" = ?`).run(newName, oldName);
    }
    for (const [table, column] of PLAYER_COLUMNS) {
      if (hasColumn(table, column)) db.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE "${column}" = ?`).run(newPlayer, oldPlayer);
    }
    for (const prefix of METADATA_PREFIXES) {
      db.prepare("UPDATE OR REPLACE metadata SET key = ? WHERE key = ?").run(prefix + newName, prefix + oldName);
    }
    if (options.keepOldLogin) {
      db.prepare("INSERT OR REPLACE INTO login_aliases (alias_hash, username, created_at) VALUES (?, ?, ?)").run(aliasHash(oldName), newName, now);
    }
  }).immediate();
  // Leaderboard pages cache their tables until the data changes.
  refreshLeaderboards();
  renameInMessages(account, newName);
  for (const listener of listeners) {
    Promise.resolve().then(() => listener(oldName, newName)).catch(error => console.error("Rename follow-up failed:", error));
  }
  return { ok: true, username: newName };
}

// ---------- Messages ----------

function chatDatabasePath() {
  return process.env.WEBGFA_CHAT_DB ? path.resolve(process.env.WEBGFA_CHAT_DB) : path.join(root, "data/chat/messages.sqlite");
}

/** Messages keys its people by name and join date (chat/overlay/src/server/webgfa-identity.ts). Never throws. */
function renameInMessages(account: DbUser, newName: string) {
  const file = chatDatabasePath();
  if (!existsSync(file)) return;
  let chat: Database.Database | undefined;
  try {
    chat = new Database(file, { fileMustExist: true });
    chat.pragma("busy_timeout = 5000");
    const subject = (name: string) => "webgfa:" + JSON.stringify([name, account.creation_date]);
    chat.transaction(() => {
      const current = chat!.prepare("SELECT id FROM users WHERE google_sub = ?").get(subject(account.username)) as { id: string } | undefined;
      const fresh = chat!.prepare("SELECT id, school_id FROM users WHERE google_sub = ?").get(subject(newName)) as { id: string; school_id: string | null } | undefined;
      if (current && fresh) {
        // Messages saw the new name first and made an empty person for it. Keep the original, which has the history.
        chat!.prepare("UPDATE users SET school_id = coalesce(school_id, ?) WHERE id = ?").run(fresh.school_id, current.id);
        chat!.prepare("DELETE FROM users WHERE id = ?").run(fresh.id);
      }
      if (current) {
        chat!.prepare("UPDATE users SET google_sub = ?, display_name = ?, full_name = ? WHERE id = ?").run(subject(newName), newName, newName, current.id);
      } else if (fresh) {
        chat!.prepare("UPDATE users SET display_name = ?, full_name = ? WHERE id = ?").run(newName, newName, fresh.id);
      }
    }).immediate();
  } catch (error) {
    console.error("Rename: couldn't update Messages:", error);
  } finally {
    chat?.close();
  }
}

// ---------- The request log ----------

function csvFields(line: string): string[] | null {
  const fields: string[] = [];
  let i = 0;
  while (i <= line.length) {
    if (line[i] === '"') {
      let value = "";
      i++;
      for (;;) {
        if (i >= line.length) return null;
        if (line[i] === '"') {
          if (line[i + 1] === '"') { value += '"'; i += 2; continue; }
          i++;
          break;
        }
        value += line[i++];
      }
      fields.push(value);
      if (i < line.length && line[i] !== ",") return null;
      i++;
    } else {
      const end = line.indexOf(",", i);
      fields.push(end === -1 ? line.slice(i) : line.slice(i, end));
      i = end === -1 ? line.length + 1 : end + 1;
    }
  }
  return fields;
}

/**
 * Rewrites the Username column of the request log (logs/webgfa.csv: Path,Username,UID,Date) for one account.
 * Returns how many rows changed. The caller must hold the log's write lock.
 */
export function renameInRequestLog(text: string, oldName: string, newName: string): { text: string; changed: number } {
  let changed = 0;
  const lines = text.split("\n").map((line, index) => {
    if (index === 0 || !line.includes(oldName)) return line;
    const fields = csvFields(line.replace(/\r$/, ""));
    if (!fields || fields.length !== 4 || fields[1] !== oldName) return line;
    fields[1] = newName;
    changed++;
    return fields.map(field => `"${field.replace(/"/g, '""')}"`).join(",") + (line.endsWith("\r") ? "\r" : "");
  });
  return { text: lines.join("\n"), changed };
}

// ---------- Required renames ----------

export function renameRequired(username: string | undefined | null): boolean {
  return Boolean(username && db.prepare("SELECT 1 FROM rename_required WHERE username = ?").get(username));
}

/** Sets or clears "must choose a new username". Clearing it also drops the old names' logins. */
export function setRenameRequired(username: string, required: boolean, by: string) {
  if (!users.get(username)) return false;
  if (required) {
    db.prepare("INSERT OR REPLACE INTO rename_required (username, set_at, set_by) VALUES (?, ?, ?)").run(username, Date.now(), by);
  } else {
    db.transaction(() => {
      db.prepare("DELETE FROM rename_required WHERE username = ?").run(username);
      db.prepare("DELETE FROM login_aliases WHERE username = ?").run(username);
    }).immediate();
  }
  return true;
}

export function renameRequiredAccounts(): Set<string> {
  return new Set((db.prepare("SELECT username FROM rename_required").all() as { username: string }[]).map(row => row.username));
}

/**
 * An account an old name still logs into: only while that account has to pick a new name, and only until the
 * old name has logged in once (see oldNameLoggedIn). After that the account's current name is the only login.
 */
export function accountForOldName(typed: string): DbUser | undefined {
  if (typeof typed !== "string" || !typed.trim() || typed.length > 50) return undefined;
  const row = db.prepare("SELECT username FROM login_aliases WHERE alias_hash = ? AND used_at IS NULL")
    .get(aliasHash(typed)) as { username: string } | undefined;
  return row && renameRequired(row.username) ? users.get(row.username) : undefined;
}

/** Call after a successful login through an old name: that name never logs in again. A wrong password doesn't count. */
export function oldNameLoggedIn(typed: string) {
  db.prepare("UPDATE login_aliases SET used_at = ? WHERE alias_hash = ? AND used_at IS NULL").run(Date.now(), aliasHash(typed));
}

/** The account's own choice on the rename screen: rename, then lift the requirement and drop the old logins. */
export function chooseNewUsername(current: string, newName: unknown): RenameResult {
  if (!renameRequired(current)) return { ok: false, status: 409, error: "Your username doesn't need changing." };
  // An admin asked for a different name, so the old ones don't count, and neither does the current one in other capitals.
  if (typeof newName === "string" && (newName.toLowerCase() === current.toLowerCase() ||
      db.prepare("SELECT 1 FROM login_aliases WHERE alias_hash = ?").get(aliasHash(newName)))) {
    return { ok: false, status: 409, error: "Pick a name you haven't used before." };
  }
  const result = renameAccount(current, String(newName ?? ""), { by: current });
  if (!result.ok) return result;
  setRenameRequired(result.username, false, current);
  return result;
}

// ---------- The gate ----------

export const RENAME_PAGE = "/account/rename/";
const renameOpenPaths = new Set([RENAME_PAGE, RENAME_PAGE + "index.html", "/account/rename", "/api/choose-username",
  "/api/get-user", "/api/logout", "/login", "/api/version"]);

/**
 * An onRequest hook for accounts that must choose a new username: pages (`isPage`) and Messages send them to
 * the rename screen, API calls are refused, and files (scripts, styles, images) still load so that screen works.
 */
export function renameGate(isPage: (pathname: string) => boolean) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const session = String(request.cookies?.uid ?? "");
    if (!session || session.startsWith("GUEST-ACCOUNT-")) return;
    const pathname = request.url.split("?")[0];
    if (renameOpenPaths.has(pathname)) return;
    const account = users.getBySessionId(session);
    if (!account || !renameRequired(account.username)) return;
    reply.header("Cache-Control", "private, no-store");
    if (pathname.startsWith("/api/") || pathname.startsWith("/_next/") || (request.method !== "GET" && request.method !== "HEAD")) {
      return reply.code(403).send({ error: "Choose a new username first.", rename: RENAME_PAGE });
    }
    if (isPage(pathname) || pathname.startsWith("/tools/messages")) return reply.redirect(RENAME_PAGE, 302);
  };
}
