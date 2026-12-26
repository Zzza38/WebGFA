// Per-game account saves, save states, and which-key-belongs-to-which-game.
// Replaces the single users.save_data blob. The old /api/save-data and /api/get-save
// endpoints keep working through legacyAccountBackup() and importLegacyBackup().
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { db, metadata, users } from "./database.js";
import games from "./catalog.js";
import { saveStored } from "./leaderboards/index.js";
import {
  buildMatcher, cleanData, groupData, guessGame, hashData, holdsEmulatorDownloads, isEmptyData, stableStringify,
  type SaveData, type SaveDatabase, type SaveRecord, type SaveStore,
} from "../static/assets/js/save-units.js";

// One game's save may be up to 10 MB (same as the old whole-account limit). The account total
// covers current saves plus save states. States are copies, so the total has to be larger than
// one save or a single big game could never keep a snapshot.
export const GAME_SAVE_LIMIT = 10 * 1024 * 1024;
export const ACCOUNT_SAVE_LIMIT = 40 * 1024 * 1024;
const AUTO_STATES_PER_GAME = 5;
const ROUTINE_BACKUP_INTERVAL = 4 * 60 * 60 * 1000;
const ROUTINE_BACKUP_NAME = "Automatic account backup";
const NAMED_STATES_PER_GAME = 30;
const DELETE_STATES_LIMIT = 5000;
const BODY_LIMIT = GAME_SAVE_LIMIT + 2 * 1024 * 1024;

db.exec(`
  CREATE TABLE IF NOT EXISTS game_saves (
    username TEXT NOT NULL,
    game TEXT NOT NULL,
    data TEXT NOT NULL,
    hash TEXT NOT NULL,
    size INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    uploaded_at INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (username, game),
    FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS save_states (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    game TEXT NOT NULL,
    name TEXT NOT NULL,
    data TEXT NOT NULL,
    hash TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    auto INTEGER NOT NULL DEFAULT 0 CHECK (auto IN (0, 1)),
    source TEXT NOT NULL DEFAULT '{}',
    FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_save_states_user_game ON save_states(username, game);
  -- Everything the save lists and the space total read, so they never walk through the saves themselves.
  CREATE INDEX IF NOT EXISTS game_saves_summary ON game_saves(username, game, hash, size, updated_at, uploaded_at, source);
  CREATE INDEX IF NOT EXISTS save_states_summary ON save_states(username, created_at DESC, id DESC, game, name, hash, size, auto, source);

  CREATE TABLE IF NOT EXISTS save_owners (
    username TEXT NOT NULL,
    unit_id TEXT NOT NULL,
    game TEXT NOT NULL,
    how TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (username, unit_id),
    FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
  );
`);

interface GameSaveRow {
  username: string; game: string; data: string; hash: string; size: number;
  updated_at: number; uploaded_at: number; source: string;
}
interface StateRow {
  id: number; username: string; game: string; name: string; data: string; hash: string; size: number;
  created_at: number; auto: number; source: string;
}
interface OwnerRow { unit_id: string; game: string; how: string; updated_at: number }
export interface SaveSource { site: string; device: string }

const sql = {
  listSaves: db.prepare("SELECT username, game, hash, size, updated_at, uploaded_at, source FROM game_saves WHERE username = ? ORDER BY game"),
  getSave: db.prepare("SELECT * FROM game_saves WHERE username = ? AND game = ?"),
  allSaves: db.prepare("SELECT * FROM game_saves WHERE username = ?"),
  putSave: db.prepare(`
    INSERT INTO game_saves (username, game, data, hash, size, updated_at, uploaded_at, source)
    VALUES (@username, @game, @data, @hash, @size, @updated_at, @uploaded_at, @source)
    ON CONFLICT(username, game) DO UPDATE SET data = @data, hash = @hash, size = @size,
      updated_at = @updated_at, uploaded_at = @uploaded_at, source = @source
  `),
  deleteSave: db.prepare("DELETE FROM game_saves WHERE username = ? AND game = ?"),
  listStates: db.prepare("SELECT id, game, name, hash, size, created_at, auto, source FROM save_states WHERE username = ? ORDER BY created_at DESC, id DESC"),
  getState: db.prepare("SELECT * FROM save_states WHERE username = ? AND id = ?"),
  putState: db.prepare(`
    INSERT INTO save_states (username, game, name, data, hash, size, created_at, auto, source)
    VALUES (@username, @game, @name, @data, @hash, @size, @created_at, @auto, @source)
  `),
  renameState: db.prepare("UPDATE save_states SET name = ?, auto = 0 WHERE username = ? AND id = ?"),
  deleteState: db.prepare("DELETE FROM save_states WHERE username = ? AND id = ?"),
  autoStates: db.prepare("SELECT id FROM save_states WHERE username = ? AND game = ? AND auto = 1 ORDER BY created_at DESC, id DESC"),
  namedStates: db.prepare("SELECT count(*) FROM save_states WHERE username = ? AND game = ? AND auto = 0").pluck(),
  recentBackup: db.prepare(`SELECT 1 FROM save_states
    WHERE username = ? AND game = ? AND auto = 1 AND name = ? AND created_at > ? LIMIT 1`),
  oldestAuto: db.prepare("SELECT id FROM save_states WHERE username = ? AND auto = 1 ORDER BY created_at ASC, id ASC LIMIT 1"),
  usage: db.prepare(`
    SELECT COALESCE((SELECT SUM(size) FROM game_saves WHERE username = @u), 0)
         + COALESCE((SELECT SUM(size) FROM save_states WHERE username = @u), 0) AS used
  `),
  owners: db.prepare("SELECT unit_id, game, how, updated_at FROM save_owners WHERE username = ?"),
  putOwner: db.prepare(`
    INSERT INTO save_owners (username, unit_id, game, how, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(username, unit_id) DO UPDATE SET game = excluded.game, how = excluded.how, updated_at = excluded.updated_at
  `),
  deleteOwner: db.prepare("DELETE FROM save_owners WHERE username = ? AND unit_id = ?"),
  addAccountId: db.prepare("INSERT OR IGNORE INTO metadata (key, value) VALUES (?, ?)"),
  unmigrated: db.prepare("SELECT username FROM users WHERE save_data IS NOT NULL AND length(save_data) > 2"),
};

function usage(username: string): number {
  return (sql.usage.get({ u: username }) as { used: number }).used;
}

function parseSource(text: string): SaveSource {
  try {
    const value = JSON.parse(text);
    return { site: String(value.site ?? ""), device: String(value.device ?? "") };
  } catch {
    return { site: "", device: "" };
  }
}

function readSource(value: unknown): SaveSource {
  const source = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const text = (entry: unknown) => typeof entry === "string" ? entry.replace(/[\u0000-\u001f]/g, "").slice(0, 80) : "";
  return { site: text(source.site), device: text(source.device) };
}

function gameName(value: unknown): string | null {
  return typeof value === "string" && value.length <= 200 && !/[\u0000-\u001f]/.test(value) ? value : null;
}

function stateName(value: unknown, fallback: string): string {
  const name = typeof value === "string" ? value.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80) : "";
  return name || fallback;
}

function summary(row: Omit<GameSaveRow, "data">) {
  return {
    game: row.game, hash: row.hash, size: row.size, updatedAt: row.updated_at,
    uploadedAt: row.uploaded_at, source: parseSource(row.source),
  };
}

function stateSummary(row: Omit<StateRow, "data" | "username">) {
  return {
    id: row.id, game: row.game, name: row.name, hash: row.hash, size: row.size,
    createdAt: row.created_at, auto: Boolean(row.auto), source: parseSource(row.source),
  };
}

class StorageFull extends Error {}
class TooManyStates extends Error {}

// Drops the oldest automatic snapshots until `extra` more bytes fit. Throws when only
// the player's own saves and named states are left and it still doesn't fit.
function makeRoom(username: string, extra: number) {
  while (usage(username) + extra > ACCOUNT_SAVE_LIMIT) {
    const oldest = sql.oldestAuto.get(username) as { id: number } | undefined;
    if (!oldest) throw new StorageFull();
    sql.deleteState.run(username, oldest.id);
  }
}

// An optional backup that cannot fit must not evict the player's existing history.
const reserveBackupSpace = db.transaction(makeRoom);

// Named states are the player's own, so only automatic ones are ever dropped.
function trimStates(username: string, game: string) {
  const rows = sql.autoStates.all(username, game) as { id: number }[];
  for (const row of rows.slice(AUTO_STATES_PER_GAME)) sql.deleteState.run(username, row.id);
}

function addState(username: string, game: string, name: string, data: string, hash: string, auto: boolean, source: SaveSource, now = Date.now()) {
  const size = Buffer.byteLength(data);
  if (auto) {
    try {
      reserveBackupSpace(username, size);
    } catch (error) {
      // An automatic snapshot that doesn't fit is skipped, not fatal.
      if (error instanceof StorageFull) return undefined;
      throw error;
    }
  } else {
    if ((sql.namedStates.get(username, game) as number) >= NAMED_STATES_PER_GAME) throw new TooManyStates();
    makeRoom(username, size);
  }
  const result = sql.putState.run({
    username, game, name, data, hash, size, created_at: now, auto: auto ? 1 : 0, source: JSON.stringify(source),
  });
  trimStates(username, game);
  return Number(result.lastInsertRowid);
}

function snapshotAccountCopy(username: string, row: GameSaveRow, reason: string) {
  return addState(username, row.game, reason, row.data, row.hash, true, parseSource(row.source));
}

// ---------- Migration from the old whole-account blob ----------

function splitLegacyBlob(text: string): Map<string, SaveData> {
  const matcher = buildMatcher(games.games);
  const data = cleanData(text);
  if (isEmptyData(data)) return new Map();
  return groupData(data, unit => guessGame(unit, matcher));
}

// Moves users.save_data into per-game rows the first time. users.save_data stays as it was
// so an old client (or a rollback) still finds it.
export function migrateUser(username: string) {
  const flag = `saves_migrated:${username}`;
  if (metadata.get(flag)) return;
  if (!users.exists(username)) return;
  db.transaction(() => {
    if (metadata.get(flag)) return;
    const backup = users.getSaveData(username) || "{}";
    let savedAt = Date.now();
    try {
      const parsed = JSON.parse(backup);
      const time = Date.parse(parsed?.savedAt);
      if (Number.isFinite(time)) savedAt = time;
    } catch { /* unreadable blob: nothing to move */ }
    const source = JSON.stringify({ site: "Old account backup", device: "" });
    for (const [game, data] of splitLegacyBlob(backup)) {
      if (sql.getSave.get(username, game)) continue;
      const text = JSON.stringify(data);
      const size = Buffer.byteLength(text);
      if (size > GAME_SAVE_LIMIT) continue;
      sql.putSave.run({ username, game, data: text, hash: hashData(data), size, updated_at: savedAt, uploaded_at: savedAt, source });
    }
    metadata.set(flag, new Date().toISOString());
  }).immediate();
}

export function migrateAllUsers() {
  for (const { username } of sql.unmigrated.all() as { username: string }[]) {
    try {
      migrateUser(username);
    } catch (error) {
      console.error(`Couldn't move saves for ${username}:`, error);
    }
  }
}

// Emulator downloads used to be stored as part of a save. Browsers leave them out now (emulatorDownloads in
// save-units.js), so a stored copy that still has one would never match a browser's copy of the same save. Runs once.
// A copy with nothing else in it stays as it is. The name changed when EM_PRELOAD_CACHE joined the list, so it runs again.
export function dropEmulatorDownloads() {
  const flag = "saves_without_game_downloads";
  if (metadata.get(flag)) return;
  const holders = db.prepare(`SELECT username, game FROM game_saves
    WHERE data LIKE '%"name":"ejs-%' OR data LIKE '%"name":"EmulatorJS-%'
      OR data LIKE '%"name":"EM_PRELOAD_CACHE"%'`).all() as { username: string; game: string }[];
  const store = db.prepare("UPDATE game_saves SET data = ?, hash = ?, size = ? WHERE username = ? AND game = ?");
  db.transaction(() => {
    for (const { username, game } of holders) {
      const row = sql.getSave.get(username, game) as GameSaveRow;
      const data = cleanData(row.data);
      const hash = hashData(data);
      if (!hash || hash === row.hash) continue;
      const text = JSON.stringify(data);
      store.run(text, hash, Buffer.byteLength(text), username, game);
    }
    metadata.set(flag, new Date().toISOString());
  }).immediate();
}

// Same result as calling mergeData() for each save in turn, without copying everything merged so far each time.
function mergeSaves(saves: Iterable<SaveData>): SaveData {
  const storage = new Map<string, string>();
  const cookies = new Map<string, string>();
  const databases = new Map<string, { database: SaveDatabase; stores: Map<string, MergedStore> }>();
  type MergedStore = { store: SaveStore; records: (SaveRecord | null)[]; at: Map<string, number[]> };
  for (const save of saves) {
    for (const [key, value] of Object.entries(save.localStorage)) storage.set(key, value);
    for (const [key, value] of Object.entries(save.cookies)) cookies.set(key, value);
    for (const database of save.databases) {
      let target = databases.get(database.name);
      if (!target) databases.set(database.name, target = { database: { ...database }, stores: new Map() });
      target.database.version = Math.max(target.database.version, database.version);
      for (const store of database.stores) {
        let merged = target.stores.get(store.name);
        if (!merged) target.stores.set(store.name, merged = { store, records: [], at: new Map() });
        // A later save's records replace the ones with the same key and go to the end.
        const keys = store.records.map(record => stableStringify(record.key));
        for (const key of keys) {
          for (const index of merged.at.get(key) ?? []) merged.records[index] = null;
          merged.at.delete(key);
        }
        for (const [index, record] of store.records.entries()) {
          const places = merged.at.get(keys[index]);
          if (places) places.push(merged.records.length);
          else merged.at.set(keys[index], [merged.records.length]);
          merged.records.push(record);
        }
      }
    }
  }
  return {
    localStorage: Object.fromEntries(storage),
    cookies: Object.fromEntries(cookies),
    databases: [...databases.values()].map(({ database, stores }) => ({
      ...database,
      stores: [...stores.values()].map(({ store, records }) => ({ ...store, records: records.filter(record => record !== null) })),
    })),
  };
}

// Old GET /api/get-save: every per-game save merged back into one blob.
export function legacyAccountBackup(username: string): Record<string, unknown> {
  migrateUser(username);
  const rows = sql.allSaves.all(username) as GameSaveRow[];
  if (!rows.length) return {};
  const newest = rows.reduce((latest, row) => Math.max(latest, row.updated_at), 0);
  return { ...mergeSaves(rows.map(row => cleanData(row.data))), savedAt: new Date(newest).toISOString() };
}

// Old POST /api/save-data from a tab that still runs the old autosave. It only fills in
// games the account doesn't have yet, so it can't overwrite a newer per-game save.
export function importLegacyBackup(username: string, text: string) {
  migrateUser(username);
  const now = Date.now();
  const source = JSON.stringify({ site: "Old autosave", device: "" });
  db.transaction(() => {
    for (const [game, data] of splitLegacyBlob(text)) {
      if (sql.getSave.get(username, game)) continue;
      const json = JSON.stringify(data);
      const size = Buffer.byteLength(json);
      if (size > GAME_SAVE_LIMIT || usage(username) + size > ACCOUNT_SAVE_LIMIT) continue;
      sql.putSave.run({ username, game, data: json, hash: hashData(data), size, updated_at: now, uploaded_at: now, source });
    }
  })();
}

// ---------- Routes ----------

function sessionUser(request: FastifyRequest): string | null {
  const session = String(request.cookies.uid ?? "");
  if (!session || session.startsWith("GUEST-ACCOUNT-")) return null;
  return users.getBySessionId(session)?.username ?? null;
}

function requireUser(request: FastifyRequest, reply: FastifyReply): string | null {
  const username = sessionUser(request);
  if (!username) {
    reply.code(403).header("Cache-Control", "private, no-store")
      .send({ error: "Log in to keep saves in your account.", guest: true });
    return null;
  }
  // A page left open from before someone else signed in must not touch their saves. Older pages don't send a name.
  const expected = body(request).user;
  if (typeof expected === "string" && expected !== username) {
    reply.code(409).header("Cache-Control", "private, no-store")
      .send({ error: "A different account is signed in now. Reload the page and try again.", otherAccount: true });
    return null;
  }
  migrateUser(username);
  return username;
}

function body(request: FastifyRequest): Record<string, unknown> {
  const value = request.body;
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readOwners(username: string) {
  const owners: Record<string, { game: string; how: string; at: number }> = {};
  for (const row of sql.owners.all(username) as OwnerRow[]) owners[row.unit_id] = { game: row.game, how: row.how, at: row.updated_at };
  return owners;
}

// The random id src/app-logins.ts keeps for each account. Its triggers move it when the account is renamed and drop it when
// the account is deleted, so a browser can tell a new name from another player.
export function accountId(username: string) {
  const key = "app_owner:" + username;
  if (!metadata.get(key)) sql.addAccountId.run(key, randomUUID());
  return metadata.get(key);
}

function overview(username: string) {
  return {
    user: username,
    id: accountId(username),
    now: Date.now(),
    games: (sql.listSaves.all(username) as GameSaveRow[]).map(summary),
    states: (sql.listStates.all(username) as StateRow[]).map(stateSummary),
    owners: readOwners(username),
    usage: { used: usage(username), limit: ACCOUNT_SAVE_LIMIT, gameLimit: GAME_SAVE_LIMIT },
  };
}

const howRank: Record<string, number> = { manual: 3, seen: 2, guess: 1 };

export function registerSaves(fastify: FastifyInstance) {
  dropEmulatorDownloads();
  setImmediate(() => migrateAllUsers());

  fastify.get("/api/saves", async (request, reply) => {
    const username = sessionUser(request);
    reply.header("Cache-Control", "private, no-store");
    if (!username) return reply.send({ user: "guest", games: [], states: [], owners: {}, usage: null });
    migrateUser(username);
    return reply.send(overview(username));
  });

  fastify.post("/api/saves/download", async (request, reply) => {
    const username = requireUser(request, reply);
    if (!username) return;
    const list = body(request).games;
    if (!Array.isArray(list) || list.length > 2000) return reply.code(400).send({ error: "List the games to download." });
    const result: Record<string, unknown> = {};
    for (const entry of new Set(list)) {
      const game = gameName(entry);
      if (game === null) continue;
      const row = sql.getSave.get(username, game) as GameSaveRow | undefined;
      if (!row) continue;
      // An old copy can hold only an emulator download. Loading that would clear the progress on the device.
      const data = cleanData(row.data);
      if (!isEmptyData(data)) result[game] = { ...summary(row), data };
    }
    return reply.header("Cache-Control", "private, no-store").send({ games: result });
  });

  // Each upload names the account copy it was based on (baseHash) and the exact timestamp
  // the save actually changed (updatedAt, or 0 if unknown). If the account changed since
  // baseHash, compare actual change timestamps unless the player chose to overwrite (force):
  //  - older change -> "stale" (account keeps its newer copy)
  //  - unknown or tied change time -> "conflict" (player decides)
  //  - newer change -> replaces account copy after snapshotting it as an automatic save state
  fastify.post("/api/saves/upload", { bodyLimit: BODY_LIMIT }, async (request, reply) => {
    const username = requireUser(request, reply);
    if (!username) return;
    const input = body(request);
    const source = readSource(input.source);
    if (!Array.isArray(input.games) || !input.games.length || input.games.length > 500) {
      return reply.code(400).send({ error: "Nothing to upload." });
    }
    const now = Date.now();
    const results: Record<string, unknown> = {};
    let full = false;
    // Each game once per request: comparing with the account copy reads that whole save.
    const handled = new Set<string>();
    for (const raw of input.games as Record<string, unknown>[]) {
      const game = gameName(raw?.game);
      if (game === null || handled.has(game)) continue;
      handled.add(game);
      const data = cleanData(raw.data);
      if (isEmptyData(data)) {
        results[game] = { status: "empty" };
        continue;
      }
      const text = JSON.stringify(data);
      const size = Buffer.byteLength(text);
      if (size > GAME_SAVE_LIMIT) {
        results[game] = { status: "too-large", size };
        continue;
      }
      const hash = hashData(data);
      const rawUpdatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
        ? Math.min(Math.floor(raw.updatedAt), now) : 0;
      const baseHash = typeof raw.baseHash === "string" ? raw.baseHash : "";
      const force = raw.force === true;
      try {
        const outcome = db.transaction(() => {
          const existing = sql.getSave.get(username, game) as GameSaveRow | undefined;
          if (existing?.hash === hash) return { status: "same", ...summary(existing) };
          let backupReason: string | undefined;
          if (existing && existing.hash !== baseHash) {
            if (!force) {
              if (!rawUpdatedAt || rawUpdatedAt === existing.updated_at) {
                return { status: "conflict", account: summary(existing) };
              }
              if (rawUpdatedAt < existing.updated_at) {
                return { status: "stale", account: summary(existing) };
              }
              // An old tab next to a new one finds the downloads untracked and dates them now, however old the
              // progress beside them is. Its time can't be trusted, so the player decides.
              if (holdsEmulatorDownloads(raw.data)) return { status: "conflict", account: summary(existing) };
              backupReason = `Account copy before newer save from ${source.site || "another device"}`;
            } else {
              backupReason = `Account copy before upload from ${source.site || "another device"}`;
            }
          } else if (existing && !sql.recentBackup.get(username, game, ROUTINE_BACKUP_NAME, now - ROUTINE_BACKUP_INTERVAL)) {
            backupReason = ROUTINE_BACKUP_NAME;
          }
          let storedUpdatedAt = rawUpdatedAt || now;
          if (force && existing && storedUpdatedAt <= existing.updated_at) {
            storedUpdatedAt = Math.max(now, existing.updated_at);
          }
          makeRoom(username, size - (existing?.size ?? 0));
          const row = {
            username, game, data: text, hash, size, updated_at: storedUpdatedAt, uploaded_at: now, source: JSON.stringify(source),
          };
          sql.putSave.run(row);
          // Reserve the new save first. The previous copy and its replacement commit together.
          if (existing && backupReason && snapshotAccountCopy(username, existing, backupReason) === undefined &&
            // The player agreed to replace this copy because it would be kept.
            force && existing.hash !== baseHash) throw new StorageFull();
          return { status: "saved", ...summary(row) };
        }).immediate();
        results[game] = outcome;
        // Leaderboards read the games they know from the newly stored save (cheap no-op for other games).
        if (outcome.status === "saved") saveStored(username, game, data, hash, (outcome as { updatedAt: number }).updatedAt);
      } catch (error) {
        if (!(error instanceof StorageFull)) throw error;
        full = true;
        results[game] = { status: "full" };
      }
    }
    return reply.send({ results, full, usage: { used: usage(username), limit: ACCOUNT_SAVE_LIMIT } });
  });

  fastify.post("/api/saves/delete", async (request, reply) => {
    const username = requireUser(request, reply);
    if (!username) return;
    const list = body(request).games;
    if (!Array.isArray(list)) return reply.code(400).send({ error: "List the games to delete." });
    const deleted: string[] = [];
    const kept: string[] = [];
    db.transaction(() => {
      for (const entry of new Set(list)) {
        const game = gameName(entry);
        if (game === null) continue;
        const row = sql.getSave.get(username, game) as GameSaveRow | undefined;
        if (!row) continue;
        // Delete first, so the copy takes the space the save had instead of needing it twice.
        sql.deleteSave.run(username, game);
        if (snapshotAccountCopy(username, row, "Account copy before it was deleted") === undefined) {
          // Only an account already over its limit gets here. A save never goes away without a copy.
          sql.putSave.run(row);
          kept.push(game);
          continue;
        }
        deleted.push(game);
      }
    }).immediate();
    return reply.send({ deleted, kept });
  });

  fastify.post("/api/saves/owners", async (request, reply) => {
    const username = requireUser(request, reply);
    if (!username) return;
    const { owners: input, now: sentAt } = body(request);
    if (!input || typeof input !== "object" || Array.isArray(input)) return reply.code(400).send({ error: "Invalid owners." });
    const entries = Object.entries(input as Record<string, unknown>).slice(0, 5000);
    const now = Date.now();
    // How far the device's clock runs ahead. Its choices were made that much earlier than they say.
    // Older scripts don't send their time.
    const knowsClock = typeof sentAt === "number" && Number.isFinite(sentAt);
    const ahead = knowsClock ? Math.max(0, sentAt - now) : 0;
    db.transaction(() => {
      const current = readOwners(username);
      for (const [unit, raw] of entries) {
        if (typeof unit !== "string" || unit.length > 600) continue;
        const value = raw as Record<string, unknown> | null;
        if (value === null) {
          // Only a manual "unsorted" choice clears an owner.
          sql.deleteOwner.run(username, unit);
          continue;
        }
        const game = gameName(value?.game);
        const how = typeof value?.how === "string" && howRank[value.how] ? value.how : null;
        const madeAt = typeof value?.at === "number" && Number.isFinite(value.at) ? Math.floor(value.at - ahead) : now;
        // A device with a fast clock must not hold on to its choice until that time comes.
        const at = Math.max(0, Math.min(madeAt, now));
        // Still in the future by the device's own clock: an old choice copied from another device, not a new one.
        const copied = knowsClock && madeAt > now;
        if (game === null || !how) continue;
        const old = current[unit];
        if (old && (howRank[old.how] > howRank[how] || (old.how === how && old.at <= now && (old.at >= at || copied)))) continue;
        sql.putOwner.run(username, unit, game, how, at);
      }
    }).immediate();
    return reply.send({ owners: readOwners(username), now: Date.now() });
  });

  fastify.get("/api/saves/state", async (request, reply) => {
    const username = requireUser(request, reply);
    if (!username) return;
    const id = Number((request.query as Record<string, unknown>).id);
    const row = Number.isSafeInteger(id) ? sql.getState.get(username, id) as StateRow | undefined : undefined;
    if (!row) return reply.code(404).send({ error: "That save state is gone." });
    const data = cleanData(row.data);
    if (isEmptyData(data)) return reply.code(404).send({ error: "That save state has no game progress in it." });
    return reply.header("Cache-Control", "private, no-store").send({ ...stateSummary(row), data });
  });

  fastify.post("/api/saves/states", { bodyLimit: BODY_LIMIT }, async (request, reply) => {
    const username = requireUser(request, reply);
    if (!username) return;
    const input = body(request);
    const action = input.action;
    if (action === "rename") {
      const id = Number(input.id);
      const result = sql.renameState.run(stateName(input.name, "Save state"), username, id);
      if (!result.changes) return reply.code(404).send({ error: "That save state is gone." });
      return reply.send({ states: (sql.listStates.all(username) as StateRow[]).map(stateSummary) });
    }
    if (action === "delete") {
      const ids = Array.isArray(input.ids) ? input.ids : [input.id];
      if (ids.length > DELETE_STATES_LIMIT) return reply.code(400).send({ error: "That's too many save states at once." });
      db.transaction(() => {
        for (const id of ids) sql.deleteState.run(username, Number(id));
      })();
      return reply.send({ states: (sql.listStates.all(username) as StateRow[]).map(stateSummary), usage: { used: usage(username), limit: ACCOUNT_SAVE_LIMIT } });
    }
    if (action !== "create") return reply.code(400).send({ error: "Unknown action." });

    const game = gameName(input.game);
    if (game === null) return reply.code(400).send({ error: "Pick a game." });
    let data: SaveData;
    let source = readSource(input.source);
    if (input.from === "account") {
      const row = sql.getSave.get(username, game) as GameSaveRow | undefined;
      if (!row) return reply.code(404).send({ error: "Your account has no save for this game." });
      data = cleanData(row.data);
      source = parseSource(row.source);
    } else {
      data = cleanData(input.data);
    }
    if (isEmptyData(data)) return reply.code(400).send({ error: "There's no save to snapshot." });
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text) > GAME_SAVE_LIMIT) return reply.code(413).send({ error: "This save is over 10 MB, too big to keep as a save state." });
    const auto = input.auto === true;
    try {
      const id = db.transaction(() => addState(username, game, stateName(input.name, "Save state"), text, hashData(data), auto, source)).immediate();
      return reply.send({
        id: id ?? null,
        states: (sql.listStates.all(username) as StateRow[]).map(stateSummary),
        usage: { used: usage(username), limit: ACCOUNT_SAVE_LIMIT },
      });
    } catch (error) {
      if (error instanceof TooManyStates) {
        return reply.code(409).send({ error: `You already have ${NAMED_STATES_PER_GAME} save states for this game. Delete one first.` });
      }
      if (!(error instanceof StorageFull)) throw error;
      return reply.code(413).send({ error: "Your account save space is full. Delete some save states or old games first.", full: true });
    }
  });
}

