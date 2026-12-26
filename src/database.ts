import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// WEBGFA_DB points a test server at a scratch database so it never touches real accounts.
const dbPath = process.env.WEBGFA_DB ? path.resolve(process.env.WEBGFA_DB) : path.resolve(__dirname, '../data/webgfa.db');
const db = new Database(dbPath);

// Enable foreign keys and WAL mode for better concurrent access
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Initialize schema
db.exec(`
    CREATE TABLE IF NOT EXISTS users (
        username TEXT PRIMARY KEY,
        password TEXT NOT NULL,
        permissions TEXT DEFAULT '',
        session_id TEXT DEFAULT '',
        save_data TEXT DEFAULT '{}',
        email TEXT,
        creation_date TEXT,
        creation_id TEXT,
        reset_id TEXT,
        coins REAL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS coin_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        amount REAL NOT NULL,
        reason TEXT NOT NULL,
        balance REAL NOT NULL,
        FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        username TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        edited INTEGER DEFAULT 0 CHECK (edited IN (0, 1))
    );

    CREATE TABLE IF NOT EXISTS game_popularity (
        game_name TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        all_time INTEGER DEFAULT 0,
        monthly INTEGER DEFAULT 0,
        weekly INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS user_game_activity (
        player_key TEXT NOT NULL,
        game_name TEXT NOT NULL,
        last_counted_at INTEGER NOT NULL,
        plays INTEGER NOT NULL DEFAULT 0,
        playtime_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (player_key, game_name)
    );
    CREATE INDEX IF NOT EXISTS idx_user_game_activity_game ON user_game_activity(game_name);

    CREATE TABLE IF NOT EXISTS active_game_play (
        player_key TEXT PRIMARY KEY,
        game_name TEXT NOT NULL,
        view_id TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_coin_history_username ON coin_history(username);
    CREATE INDEX IF NOT EXISTS idx_users_session_id ON users(session_id);
    -- Not unique: older accounts can share an email or have an empty one.
    CREATE INDEX IF NOT EXISTS idx_users_email_nocase ON users(email COLLATE NOCASE);
    -- Messages reads these columns of every account. Without the index that walks the old saves in save_data.
    CREATE INDEX IF NOT EXISTS idx_users_directory ON users(username, creation_id, creation_date, permissions);

    -- One row per signed-in device, so logging in somewhere new keeps the others signed in.
    CREATE TABLE IF NOT EXISTS user_sessions (
        session_id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_user_sessions_username ON user_sessions(username);
`);

// Carry over the single session each account had before devices were tracked separately.
db.exec(`
    INSERT OR IGNORE INTO user_sessions (session_id, username, created_at)
    SELECT session_id, username, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM users
    WHERE session_id IS NOT NULL AND session_id != ''
`);

// Accounts with the `test` role are the owner's own testing accounts. Nothing they do is recorded
// for analytics, and these per-connection views leave out anything they did before the role was set.
// Every analytics read goes through a counted_* view instead of the raw table.
db.exec(`
    CREATE TEMP VIEW IF NOT EXISTS test_players AS
        SELECT username, 'account:' || username AS player_key FROM main.users
        WHERE ',' || replace(permissions, ' ', '') || ',' LIKE '%,test,%';
    CREATE TEMP VIEW IF NOT EXISTS counted_game_activity AS
        SELECT * FROM main.user_game_activity WHERE player_key NOT IN (SELECT player_key FROM test_players);
`);

function removeRetiredPermission(permissions: string): string {
    return permissions.split(',').filter(role => role.trim().toLowerCase() !== 'prem').join(',');
}

// Upgrade databases created before all games became public.
const hasRetiredGameColumn = db.prepare("SELECT 1 FROM pragma_table_info('game_popularity') WHERE name = 'premium'");
if (hasRetiredGameColumn.get()) {
    db.transaction(() => {
        if (!hasRetiredGameColumn.get()) return;
        db.exec('ALTER TABLE game_popularity DROP COLUMN premium');
        const usersWithRetiredRole = db.prepare("SELECT username, permissions FROM users WHERE lower(permissions) LIKE '%prem%'")
            .all() as Pick<DbUser, 'username' | 'permissions'>[];
        const updatePermissions = db.prepare('UPDATE users SET permissions = ? WHERE username = ?');
        for (const user of usersWithRetiredRole) {
            const permissions = removeRetiredPermission(user.permissions);
            if (permissions !== user.permissions) updatePermissions.run(permissions, user.username);
        }
    }).immediate();
}

// Only record proof from a completed email challenge. An admin edit is not proof of mailbox access.
db.exec(`
    CREATE TABLE IF NOT EXISTS verified_emails (
        username TEXT PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE ON UPDATE CASCADE,
        email TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS clear_email_proof AFTER UPDATE OF email ON users
    WHEN OLD.email IS NOT NEW.email BEGIN DELETE FROM verified_emails WHERE username=NEW.username; END;
`);
export function markEmailVerified(username: string, email: string) {
    db.prepare('INSERT OR REPLACE INTO verified_emails SELECT username,lower(trim(email)) FROM users WHERE username=? AND email=? COLLATE NOCASE')
        .run(username, email);
}
export function emailVerified(username: string, email: string) {
    return !!db.prepare('SELECT 1 FROM verified_emails WHERE username=? AND email=?').get(username, email.trim().toLowerCase());
}

// Everything on a user except save_data, the old whole-account backup. It can be 10 MB, and every request from a
// signed-in browser looks its account up, so only users.getSaveData() reads it.
const userColumns = ['username', 'password', 'permissions', 'session_id', 'email', 'creation_date', 'creation_id', 'reset_id', 'coins']
    .map(column => 'users.' + column).join(', ');

// Prepared statements for common operations
const statements = {
    // Users
    getUserByUsername: db.prepare(`SELECT ${userColumns} FROM users WHERE username = ?`),
    getUsersByUsernameNoCase: db.prepare(`SELECT ${userColumns} FROM users WHERE username = ? COLLATE NOCASE LIMIT 2`),
    getUserBySessionId: db.prepare(`
        SELECT ${userColumns} FROM user_sessions JOIN users ON users.username = user_sessions.username
        WHERE user_sessions.session_id = ?
    `),
    getUserByEmail: db.prepare(`SELECT ${userColumns} FROM users WHERE email = ? COLLATE NOCASE LIMIT 1`),
    getAllUsers: db.prepare(`SELECT ${userColumns} FROM users`),
    getNextRow: db.prepare(`SELECT users.rowid AS row, ${userColumns} FROM users WHERE users.rowid > ? AND users.rowid <= ? ORDER BY users.rowid LIMIT 1`),
    getLastRow: db.prepare('SELECT max(rowid) FROM users').pluck(),
    getUsernames: db.prepare('SELECT username FROM users').pluck(),
    getPermissions: db.prepare('SELECT permissions FROM users WHERE username = ?'),
    getSignupsByName: db.prepare('SELECT username, creation_id FROM users WHERE username = ? COLLATE NOCASE'),
    getSignupsByEmail: db.prepare('SELECT username, creation_id FROM users WHERE email = ? COLLATE NOCASE'),
    getSaveData: db.prepare('SELECT save_data FROM users WHERE username = ?'),
    insertUser: db.prepare(`
        INSERT INTO users (username, password, permissions, session_id, save_data, email, creation_date, creation_id, reset_id, coins)
        VALUES (@username, @password, @permissions, @session_id, @save_data, @email, @creation_date, @creation_id, @reset_id, @coins)
    `),
    updateUser: db.prepare(`
        UPDATE users SET
            password = @password,
            permissions = @permissions,
            session_id = @session_id,
            email = @email,
            creation_date = @creation_date,
            creation_id = @creation_id,
            reset_id = @reset_id,
            coins = @coins
        WHERE username = @username
    `),
    deleteUser: db.prepare('DELETE FROM users WHERE username = ?'),
    updateSessionId: db.prepare('UPDATE users SET session_id = ? WHERE username = ?'),
    updatePassword: db.prepare('UPDATE users SET password = ? WHERE username = ?'),
    updatePermissions: db.prepare('UPDATE users SET permissions = ? WHERE username = ?'),
    updateSaveData: db.prepare('UPDATE users SET save_data = ? WHERE username = ?'),
    updateCoins: db.prepare('UPDATE users SET coins = ? WHERE username = ?'),
    updateCreationId: db.prepare('UPDATE users SET creation_id = ? WHERE username = ?'),
    updateResetId: db.prepare('UPDATE users SET reset_id = ? WHERE username = ?'),
    updateEmail: db.prepare('UPDATE users SET email = ? WHERE username = ?'),
    sessionExists: db.prepare('SELECT 1 FROM user_sessions WHERE session_id = ?'),
    addSession: db.prepare('INSERT OR IGNORE INTO user_sessions (session_id, username, created_at) VALUES (?, ?, ?)'),
    deleteSession: db.prepare('DELETE FROM user_sessions WHERE session_id = ? AND username = ?'),
    deleteUserSessions: db.prepare('DELETE FROM user_sessions WHERE username = ?'),
    latestSession: db.prepare('SELECT session_id FROM user_sessions WHERE username = ? ORDER BY created_at DESC LIMIT 1'),

    // Coin History
    getCoinHistory: db.prepare('SELECT * FROM coin_history WHERE username = ? ORDER BY id DESC'),
    insertCoinHistory: db.prepare(`
        INSERT INTO coin_history (username, timestamp, amount, reason, balance)
        VALUES (@username, @timestamp, @amount, @reason, @balance)
    `),

    // Messages
    getMessage: db.prepare('SELECT * FROM messages WHERE id = ?'),
    getAllMessages: db.prepare('SELECT * FROM messages ORDER BY id ASC'),
    insertMessage: db.prepare(`
        INSERT INTO messages (content, username, timestamp, edited)
        VALUES (@content, @username, @timestamp, @edited)
    `),
    updateMessage: db.prepare('UPDATE messages SET content = ?, edited = 1 WHERE id = ?'),
    deleteMessage: db.prepare('DELETE FROM messages WHERE id = ?'),

    // Game Popularity
    getGamePopularity: db.prepare('SELECT * FROM game_popularity WHERE game_name = ?'),
    getAllGamePopularity: db.prepare(`
        SELECT game_popularity.*, COALESCE((
            SELECT SUM(playtime_ms) FROM counted_game_activity
            WHERE counted_game_activity.game_name = game_popularity.game_name
        ), 0) AS playtime_ms
        FROM game_popularity ORDER BY all_time DESC
    `),
    upsertGamePopularity: db.prepare(`
        INSERT INTO game_popularity (game_name, url, all_time, monthly, weekly)
        VALUES (@game_name, @url, @all_time, @monthly, @weekly)
        ON CONFLICT(game_name) DO UPDATE SET
            all_time = @all_time,
            monthly = @monthly,
            weekly = @weekly
    `),
    incrementGamePopularity: db.prepare(`
        UPDATE game_popularity SET
            all_time = all_time + 1,
            monthly = monthly + 1,
            weekly = weekly + 1
        WHERE game_name = ?
    `),
    resetMonthlyPopularity: db.prepare('UPDATE game_popularity SET monthly = 0'),
    resetWeeklyPopularity: db.prepare('UPDATE game_popularity SET weekly = 0'),

    // Metadata
    getMetadata: db.prepare('SELECT value FROM metadata WHERE key = ?'),
    setMetadata: db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)'),
};

// User type for TypeScript
export interface DbUser {
    username: string;
    password: string;
    permissions: string;
    session_id: string;
    email: string | null;
    creation_date: string | null;
    creation_id: string | null;
    reset_id: string | null;
    coins: number;
}

export interface DbCoinHistory {
    id: number;
    username: string;
    timestamp: string;
    amount: number;
    reason: string;
    balance: number;
}

export interface DbMessage {
    id: number;
    content: string;
    username: string;
    timestamp: string;
    edited: number; // 0 or 1
}

export interface DbGamePopularity {
    game_name: string;
    url: string;
    all_time: number;
    monthly: number;
    weekly: number;
}

/** True when the comma-separated permissions include this role. */
export function hasRole(user: Pick<DbUser, 'permissions'> | undefined | null, role: string): boolean {
    return Boolean(user?.permissions?.split(',').some(entry => entry.trim().toLowerCase() === role));
}

/** Test accounts use the site like anyone else, but never show up in analytics. */
export function isTestAccount(user: Pick<DbUser, 'permissions'> | undefined | null): boolean {
    return hasRole(user, 'test');
}

/** Same check for an analytics player key ("account:<name>" or "guest:<hash>"). Runs on every play heartbeat. */
export function isTestPlayer(player: string): boolean {
    return player.startsWith('account:') && isTestAccount(statements.getPermissions.get(player.slice(8)) as Pick<DbUser, 'permissions'> | undefined);
}

// Popup signups wait on a 6-digit email code. The pending state lives in creation_id as
// "signup:<code>:<expires ms>:<wrong tries>:<session hash>" so only the browser that asked can finish.
// An account made from an emailed link has a plain UUID there instead, and that never expires.
export interface PendingSignup { code: string; expires: number; tries: number; session: string }

export function pendingSignup(account: Pick<DbUser, 'creation_id'> | undefined): PendingSignup | null {
    const parts = account?.creation_id?.split(':');
    if (!parts || parts.length !== 5 || parts[0] !== 'signup') return null;
    return { code: parts[1], expires: Number(parts[2]), tries: Number(parts[3]), session: parts[4] };
}

/** Deletes popup signups that ran out of time, so they don't hold a name (in any capitals) or an email. */
export function dropExpiredSignups({ name, email, keep }: { name?: string; email?: string; keep?: string }, now = Date.now()) {
    const rows = [
        ...(name ? statements.getSignupsByName.all(name) : []),
        ...(email ? statements.getSignupsByEmail.all(email) : []),
    ] as Pick<DbUser, 'username' | 'creation_id'>[];
    for (const row of rows) {
        const pending = pendingSignup(row);
        if (pending && pending.expires < now && row.username !== keep) users.delete(row.username);
    }
}

// Helper functions
export const users = {
    get: (username: string): DbUser | undefined => statements.getUserByUsername.get(username) as DbUser | undefined,
    getBySessionId: (sessionId: string): DbUser | undefined => statements.getUserBySessionId.get(sessionId) as DbUser | undefined,
    getAll: () => statements.getAllUsers.all() as DbUser[],
    /** The account in the first row after `row`, up to `last`, for reading them all with other work in between. */
    nextRow: (row: number, last: number) => statements.getNextRow.get(row, last) as (DbUser & { row: number }) | undefined,
    lastRow: () => statements.getLastRow.get() as number ?? 0,
    /** Just the names, which SQLite reads without touching the rows or the old backups in them. */
    getUsernames: () => statements.getUsernames.all() as string[],
    /** The old whole-account backup (see src/saves.ts). Not on DbUser, because it can be 10 MB. */
    getSaveData: (username: string) =>
        (statements.getSaveData.get(username) as { save_data: string | null } | undefined)?.save_data ?? undefined,
    /** Exact match first, then a case-insensitive one, but only if a single account matches ("sammy" finds "Sammy"). */
    findByName: (username: string): DbUser | undefined => {
        const exact = statements.getUserByUsername.get(username) as DbUser | undefined;
        if (exact) return exact;
        const matches = statements.getUsersByUsernameNoCase.all(username) as DbUser[];
        return matches.length === 1 ? matches[0] : undefined;
    },
    exists: (username: string): boolean => !!statements.getUserByUsername.get(username),
    /** True if some account other than `username` itself has the same name in another capitalization. */
    nameClash: (username: string): boolean =>
        (statements.getUsersByUsernameNoCase.all(username) as DbUser[]).some(u => u.username !== username),
    getByEmail: (email: string): DbUser | undefined => statements.getUserByEmail.get(email) as DbUser | undefined,
    sessionExists: (sessionId: string): boolean => !!statements.sessionExists.get(sessionId),
    create: (user: Partial<DbUser> & { username: string; password: string; save_data?: string }) => {
        const fullUser = {
            username: user.username,
            password: user.password,
            permissions: removeRetiredPermission(user.permissions ?? ''),
            session_id: user.session_id ?? '',
            save_data: user.save_data ?? '{}',
            email: user.email ?? null,
            creation_date: user.creation_date ?? null,
            creation_id: user.creation_id ?? null,
            reset_id: user.reset_id ?? null,
            coins: user.coins ?? 0,
        };
        return db.transaction(() => {
            const result = statements.insertUser.run(fullUser);
            if (fullUser.session_id) statements.addSession.run(fullUser.session_id, fullUser.username, Date.now());
            return result;
        })();
    },
    update: (user: DbUser) => db.transaction(() => {
        const result = statements.updateUser.run({
            ...user,
            permissions: removeRetiredPermission(user.permissions ?? ''),
        });
        if (user.session_id) statements.addSession.run(user.session_id, user.username, Date.now());
        return result;
    })(),
    delete: (username: string) => db.transaction(() => {
        statements.deleteUserSessions.run(username);
        return statements.deleteUser.run(username);
    })(),
    /** Signs in one more device. An empty id signs the account out everywhere. */
    setSessionId: (username: string, sessionId: string) => db.transaction(() => {
        if (sessionId) statements.addSession.run(sessionId, username, Date.now());
        else statements.deleteUserSessions.run(username);
        return statements.updateSessionId.run(sessionId, username);
    })(),
    /** Signs out just the device holding this session. */
    endSession: (username: string, sessionId: string) => db.transaction(() => {
        statements.deleteSession.run(sessionId, username);
        const latest = statements.latestSession.get(username) as { session_id: string } | undefined;
        statements.updateSessionId.run(latest?.session_id ?? '', username);
    })(),
    setPassword: (username: string, password: string) => statements.updatePassword.run(password, username),
    setPermissions: (username: string, permissions: string) =>
        statements.updatePermissions.run(removeRetiredPermission(permissions), username),
    setSaveData: (username: string, saveData: string) => statements.updateSaveData.run(saveData, username),
    setCoins: (username: string, coins: number) => statements.updateCoins.run(coins, username),
    setCreationId: (username: string, creationId: string | null) => statements.updateCreationId.run(creationId, username),
    setResetId: (username: string, resetId: string | null) => statements.updateResetId.run(resetId, username),
    setEmail: (username: string, email: string | null) => statements.updateEmail.run(email, username),
};

export const coinHistory = {
    get: (username: string): DbCoinHistory[] => statements.getCoinHistory.all(username) as DbCoinHistory[],
    add: (entry: Omit<DbCoinHistory, 'id'>) => statements.insertCoinHistory.run(entry),
};

export const messages = {
    get: (id: number): DbMessage | undefined => statements.getMessage.get(id) as DbMessage | undefined,
    getAll: (): DbMessage[] => statements.getAllMessages.all() as DbMessage[],
    create: (msg: Omit<DbMessage, 'id'>) => statements.insertMessage.run(msg),
    update: (id: number, content: string) => statements.updateMessage.run(content, id),
    delete: (id: number) => statements.deleteMessage.run(id),
    getNextId: (): number => {
        const result = db.prepare('SELECT MAX(id) as maxId FROM messages').get() as { maxId: number | null };
        return (result.maxId ?? 0) + 1;
    },
};

export const gamePopularity = {
    get: (gameName: string): DbGamePopularity | undefined => statements.getGamePopularity.get(gameName) as DbGamePopularity | undefined,
    getAll: () => statements.getAllGamePopularity.all() as (DbGamePopularity & { playtime_ms: number })[],
    upsert: (game: DbGamePopularity) => statements.upsertGamePopularity.run(game),
    increment: (gameName: string) => statements.incrementGamePopularity.run(gameName),
    resetMonthly: () => statements.resetMonthlyPopularity.run(),
    resetWeekly: () => statements.resetWeeklyPopularity.run(),
};

export const metadata = {
    get: (key: string): string | undefined => {
        const row = statements.getMetadata.get(key) as { value: string } | undefined;
        return row?.value;
    },
    set: (key: string, value: string) => statements.setMetadata.run(key, value),
};

// Transaction helper
export const transaction = <T>(fn: () => T): T => {
    return db.transaction(fn)();
};

// Export raw db for edge cases
export { db };
