// Sign-ins to the proxied app tools (Spotify, TikTok, Netflix, ...) that follow a WebGFA account across devices.
// The browser encrypts each app's cookies and storage with a key made from the WebGFA password
// (static/assets/js/app-logins.js), so this server only ever holds ciphertext it can't read without that password.
// Blobs are opaque here: they are never parsed past their envelope, logged, or shown in the admin panel.
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { db, metadata, users } from "./database.js";

// The app tools that sync, named after their folder under static/tools/.
export const APP_LOGIN_APPS = new Set(["spotify-web", "tiktok", "netflix", "disney-plus", "prime-video", "geforce-now", "xbox", "instagram"]);
// One app's encrypted sign-in. Cookies are small; the cap is for apps that keep a lot in localStorage.
export const APP_LOGIN_LIMIT = 1024 * 1024;

db.exec(`
  CREATE TABLE IF NOT EXISTS app_logins (
    username TEXT NOT NULL,
    app TEXT NOT NULL,
    blob TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (username, app),
    FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
  );
  CREATE TRIGGER IF NOT EXISTS app_owner_dropped AFTER DELETE ON users
  BEGIN
    DELETE FROM metadata WHERE key = 'app_owner:' || OLD.username;
  END;
  CREATE TRIGGER IF NOT EXISTS app_owner_renamed AFTER UPDATE OF username ON users WHEN OLD.username <> NEW.username
  BEGIN
    UPDATE OR REPLACE metadata SET key = 'app_owner:' || NEW.username WHERE key = 'app_owner:' || OLD.username;
  END;
`);

const sql = {
  get: db.prepare("SELECT blob, updated_at FROM app_logins WHERE username = ? AND app = ?"),
  list: db.prepare("SELECT app, updated_at FROM app_logins WHERE username = ?"),
  put: db.prepare(`INSERT INTO app_logins (username, app, blob, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (username, app) DO UPDATE SET blob = excluded.blob, updated_at = excluded.updated_at`),
  // Writes only if nobody saved a newer copy since the one the device started from (?base=).
  putIfBase: db.prepare(`INSERT INTO app_logins (username, app, blob, updated_at) VALUES (@username, @app, @blob, @now)
    ON CONFLICT (username, app) DO UPDATE SET blob = excluded.blob, updated_at = excluded.updated_at
    WHERE app_logins.updated_at <= @base`),
  delete: db.prepare("DELETE FROM app_logins WHERE username = ? AND app = ?"),
  addOwner: db.prepare("INSERT OR IGNORE INTO metadata (key, value) VALUES (?, ?)"),
};

// A random id that stays with the account when it's renamed and goes when it's deleted. The triggers above do both, so it
// also holds while an older release runs. Each device notes it next to the app sign-ins it holds, to tell whose they are.
function ownerId(username: string) {
  const key = "app_owner:" + username;
  const known = metadata.get(key);
  if (known) return known;
  sql.addOwner.run(key, randomUUID());
  return metadata.get(key);
}

function signedIn(request: FastifyRequest): string | null {
  const session = String(request.cookies.uid ?? "");
  if (!session || session.startsWith("GUEST-ACCOUNT-")) return null;
  const username = users.getBySessionId(session)?.username;
  return username && username !== "guest" ? username : null;
}

function requireUser(request: FastifyRequest, reply: FastifyReply): string | null {
  const username = signedIn(request);
  reply.header("Cache-Control", "private, no-store");
  if (!username) {
    reply.code(403).send({ error: "Log in to WebGFA to sync app sign-ins." });
    return null;
  }
  // ?user= is the account the page's key belongs to. A page left open while another account logged in must not read
  // or replace that account's copies. Pages from before this was added don't send it.
  const { user } = request.query as { user?: unknown };
  if (user !== undefined && !sameAccount(user, username)) {
    reply.code(403).send({ error: "Another WebGFA account is logged in now.", wrongUser: true });
    return null;
  }
  return username;
}

// Names ignore capitals, but a few old accounts differ only by them.
function sameAccount(name: unknown, username: string) {
  if (name === username) return true;
  return typeof name === "string" && name.toLowerCase() === username.toLowerCase() && !users.exists(name);
}

function appName(request: FastifyRequest, reply: FastifyReply): string | null {
  const app = (request.params as { app?: string }).app ?? "";
  if (APP_LOGIN_APPS.has(app)) return app;
  reply.code(404).send({ error: "Unknown app." });
  return null;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
// The envelope the browser sends: {v: 1, iv, ct}, base64 throughout. Anything else is refused, so the column can't
// be used to keep arbitrary readable data.
function envelope(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { v, iv, ct, ...rest } = body as Record<string, unknown>;
  if (v !== 1 || Object.keys(rest).length) return null;
  if (typeof iv !== "string" || iv.length !== 16 || !BASE64.test(iv)) return null;
  if (typeof ct !== "string" || ct.length < 24 || !BASE64.test(ct)) return null;
  return JSON.stringify({ v, iv, ct });
}

// /api/app-logins/verify lets the tool page check a typed password before it turns sync on, so a typo can't make
// a key that scrambles the copy other devices use. It's a password check, so it's limited per account.
const VERIFY_MAX = 10;
const VERIFY_WINDOW_MS = 15 * 60 * 1000;
const verifyAttempts = new Map<string, number[]>();
function allowVerify(username: string) {
  const now = Date.now();
  const recent = (verifyAttempts.get(username) ?? []).filter(at => now - at < VERIFY_WINDOW_MS);
  if (recent.length >= VERIFY_MAX) {
    verifyAttempts.set(username, recent);
    return false;
  }
  recent.push(now);
  verifyAttempts.set(username, recent);
  return true;
}

export function registerAppLogins(fastify: FastifyInstance) {
  // Which apps have a synced sign-in, when each was last written, and the account's owner id. No blobs.
  fastify.get("/api/app-logins", async (request, reply) => {
    const username = requireUser(request, reply);
    if (!username) return reply;
    const apps = sql.list.all(username) as { app: string; updated_at: number }[];
    return reply.send({ apps: Object.fromEntries(apps.map(row => [row.app, row.updated_at])), owner: ownerId(username) });
  });

  fastify.post("/api/app-logins/verify", async (request, reply) => {
    const username = requireUser(request, reply);
    if (!username) return reply;
    if (!allowVerify(username)) return reply.code(429).send({ error: "Too many tries. Wait 15 minutes and try again." });
    const password = (request.body as { password?: unknown } | undefined)?.password;
    if (typeof password !== "string" || !password || password.length > 100) {
      return reply.code(400).send({ error: "Type your WebGFA password." });
    }
    if (users.get(username)?.password !== password) return reply.code(401).send({ error: "That isn't your WebGFA password." });
    return reply.send({ ok: true, username });
  });

  fastify.get("/api/app-logins/:app", async (request, reply) => {
    const username = requireUser(request, reply);
    if (!username) return reply;
    const app = appName(request, reply);
    if (!app) return reply;
    const row = sql.get.get(username, app) as { blob: string; updated_at: number } | undefined;
    if (!row) return reply.code(404).send({ error: "Nothing synced for this app yet." });
    return reply.send({ blob: JSON.parse(row.blob), updatedAt: row.updated_at });
  });

  fastify.put("/api/app-logins/:app", { bodyLimit: APP_LOGIN_LIMIT + 4096 }, async (request, reply) => {
    const username = requireUser(request, reply);
    if (!username) return reply;
    const app = appName(request, reply);
    if (!app) return reply;
    const blob = envelope(request.body);
    if (!blob) return reply.code(400).send({ error: "Send an encrypted sign-in." });
    if (Buffer.byteLength(blob) > APP_LOGIN_LIMIT) return reply.code(413).send({ error: "This sign-in is too big to sync (max 1 MB)." });
    const updatedAt = Date.now();
    // A device left open (the school Chromebook) keeps uploading while another device signs in again. ?base= is
    // the copy it last saw; if a newer one arrived since, refuse, and the device merges before trying again.
    const base = Number((request.query as { base?: string }).base);
    if (Number.isFinite(base)) {
      const result = sql.putIfBase.run({ username, app, blob, now: updatedAt, base });
      if (!result.changes) {
        const current = sql.get.get(username, app) as { updated_at: number } | undefined;
        return reply.code(409).send({ error: "A newer copy was saved on another device.", updatedAt: current?.updated_at ?? null });
      }
    } else {
      sql.put.run(username, app, blob, updatedAt);
    }
    return reply.send({ ok: true, updatedAt });
  });

  fastify.delete("/api/app-logins/:app", async (request, reply) => {
    const username = requireUser(request, reply);
    if (!username) return reply;
    const app = appName(request, reply);
    if (!app) return reply;
    sql.delete.run(username, app);
    return reply.send({ ok: true });
  });
}
