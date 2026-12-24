// Leaderboard API and pages.
//   GET  /api/leaderboards/public/index                                every board (public, cached)
//   GET  /api/leaderboards/public/board?board=&stat=&period=&cat=     one ranking with its graphs (public, cached)
//        cat is a JSON array, one value per category picker ("*" = all), e.g. ["Bloons TD 5","Monkey Lane","Hard"]
//   GET  /api/leaderboards/public/player?board=&name=                 a player's card (public, cached; 404 if not public)
//   GET  /api/leaderboards/public/resolve?game=                       board URL for a catalog name
//   GET  /api/leaderboards/me[?board=]                                the viewer's own stats, guests included (private)
//   POST /api/leaderboards/guest-report                               a guest's save-based stats from the game page
//   GET  /api/leaderboards/admin, POST /api/leaderboards/admin        moderation (admins only)
//   GET  /api/polytrack/leaderboard, /api/polytrack/recordings          Poly Track's in-game leaderboard (polytrack-api.ts)
// Pages: /leaderboards/ (list) and /leaderboards/<slug>/ (one board, served from static/leaderboards/board.html).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { db, hasRole, users, type DbUser } from "../database.js";
import { gamesFor } from "../catalog.js";
import { playerKey } from "../game-activity.js";
import { adapterForGame, adapters, findStat, guestKeyMatcher, guestReport, startLeaderboards } from "./index.js";
import { PERIODS, boardData, boardIndex, boardVisible, findBoard, guestSummary, ownStats, profileData, type Period } from "./boards.js";
import { catValues, clearPlayer, disabledBoards, listFlags, removeEntry, resetStat, restoreEntry, setBoardEnabled } from "./store.js";
import { registerPolyTrackApi } from "./polytrack-api.js";

const PUBLIC_CACHE = "public, max-age=30";

/** Paths that skip guest-session creation in server.ts (they don't depend on who asks). */
export const publicLeaderboardPaths = ["/api/leaderboards/public/index", "/api/leaderboards/public/board", "/api/leaderboards/public/player", "/api/leaderboards/public/resolve"];

function sendCached(request: FastifyRequest, reply: FastifyReply, entry: { json: string; etag: string }) {
  reply.header("Cache-Control", PUBLIC_CACHE).header("ETag", entry.etag);
  const inm = request.headers["if-none-match"];
  if (typeof inm === "string" && inm.split(",").map(tag => tag.trim()).some(tag => tag === entry.etag || tag === entry.etag.slice(2))) {
    return reply.code(304).send();
  }
  return reply.type("application/json; charset=utf-8").send(entry.json);
}

function query(request: FastifyRequest): Record<string, string> {
  const raw = (request.query ?? {}) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(raw).filter(([, value]) => typeof value === "string")) as Record<string, string>;
}

function viewer(request: FastifyRequest): { player: string; user?: DbUser } {
  const session = String(request.cookies.uid ?? "");
  const user = session && !session.startsWith("GUEST-ACCOUNT-") ? users.getBySessionId(session) : undefined;
  return { player: playerKey(user?.username, session), user };
}

/** Rate limit for guest reports: one per guest per game every 15 seconds. */
const lastReport = new Map<string, number>();

/** /leaderboards/<slug>/ pages all use one template; the page reads the slug from its URL. */
export function isBoardPage(normalizedPath: string) {
  return /^\/leaderboards\/[a-z0-9-]{1,120}\/index\.html$/.test(normalizedPath);
}

/**
 * Game pages with their own board get a small script: guests see a one-time "get on the leaderboard" prompt
 * after a game, and save-based games send the guest's score keys so their stats are kept for signup.
 */
export function leaderboardGameTag(game: string, signedIn: boolean, stampedSrc: string): string {
  const found = adapterForGame(game);
  if (!found || signedIn) return "";
  const board = findBoard(found.adapter.id);
  if (!board || !boardVisible(board)) return "";
  const report = guestKeyMatcher(game) ? "1" : "";
  return `<script src="${stampedSrc}" defer data-lb-game="${encodeURIComponent(game)}" data-lb-board="${board.slug}" data-lb-title="${encodeURIComponent(board.title)}" data-lb-report="${report}" data-lb-keys="${encodeURIComponent(JSON.stringify(found.adapter.saveKeys ?? []))}" data-lb-mode="${found.adapter.source}"></script>`;
}

/** Board ids that moved, so old links still land somewhere. "btd" was one board for every BTD before each got its own. */
const movedBoards: Record<string, string> = { btd: "btd5" };

export function registerLeaderboards(fastify: FastifyInstance) {
  registerPolyTrackApi(fastify);
  startLeaderboards();

  // Registered before the static page hook in server.ts, so it answers first.
  fastify.addHook("onRequest", async (request, reply) => {
    const moved = /^\/leaderboards\/([a-z0-9-]+)(?:\/(?:index\.html)?)?(?:\?|$)/.exec(request.url);
    const target = moved && movedBoards[moved[1]];
    if (target) return reply.header("Cache-Control", "public, max-age=3600").redirect(`/leaderboards/${target}/`, 302);
  });

  fastify.get("/api/leaderboards/public/index", async (request, reply) => sendCached(request, reply, boardIndex()));

  fastify.get("/api/leaderboards/public/board", async (request, reply) => {
    const { board: name = "", stat = "", period = "all", cat } = query(request);
    const board = findBoard(name);
    const statId = stat || board?.adapter?.primary || "playtime";
    const entry = board && boardData(board, statId, (PERIODS as string[]).includes(period) ? period as Period : "all", cat);
    if (!entry) return reply.code(404).header("Cache-Control", "public, max-age=30").send({ error: "No board for that game." });
    return sendCached(request, reply, entry);
  });

  fastify.get("/api/leaderboards/public/player", async (request, reply) => {
    const { board: name = "", name: player = "" } = query(request);
    const board = findBoard(name);
    const entry = board && profileData(board, player);
    if (!entry) return reply.code(404).header("Cache-Control", "public, max-age=30").send({ error: "That player isn't on this board." });
    return sendCached(request, reply, entry);
  });

  fastify.get("/api/leaderboards/public/resolve", async (request, reply) => {
    const { game = "" } = query(request);
    const board = Object.hasOwn(gamesFor(false), game) ? findBoard(game) : undefined;
    reply.header("Cache-Control", "public, max-age=300");
    if (!board || !boardVisible(board)) return reply.code(404).send({ error: "Unknown game." });
    return reply.send({ slug: board.slug, title: board.title, custom: Boolean(board.adapter), url: `/leaderboards/${board.slug}/` });
  });

  fastify.get("/api/leaderboards/me", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const { board: name = "" } = query(request);
    const { player, user } = viewer(request);
    const guest = !user;
    if (!name) return reply.send({ guest, name: user?.username ?? null, summary: guest ? guestSummary(player) : null });
    const board = findBoard(name);
    if (!board) return reply.code(404).send({ error: "Unknown board." });
    return reply.send({ guest, name: user?.username ?? null, ...ownStats(board, player) });
  });

  fastify.post("/api/leaderboards/guest-report", { bodyLimit: 512 * 1024 }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const { player, user } = viewer(request);
    if (user) return reply.code(204).send(); // accounts report through save sync
    const body = (request.body ?? {}) as Record<string, unknown>;
    const game = typeof body.game === "string" ? body.game : "";
    const storage = body.storage && typeof body.storage === "object" && !Array.isArray(body.storage) ? body.storage as Record<string, string> : null;
    if (!guestKeyMatcher(game) || !storage || !player.startsWith("guest:")) return reply.code(400).send({ error: "Nothing to record." });
    const key = `${player}|${game}`;
    const now = Date.now();
    if (now - (lastReport.get(key) ?? 0) < 15_000) return reply.code(429).send({ error: "Too soon." });
    if (lastReport.size > 20_000) lastReport.clear();
    lastReport.set(key, now);
    const changed = guestReport(player, game, storage);
    const board = findBoard(game);
    return reply.send({ changed, ...(board ? ownStats(board, player) : {}) });
  });

  // ---------- Admin ----------

  function admin(request: FastifyRequest, reply: FastifyReply): DbUser | null {
    const { user } = viewer(request);
    if (!user || !hasRole(user, "admin")) {
      reply.code(403).header("Cache-Control", "private, no-store").send({ error: "Admins only." });
      return null;
    }
    return user;
  }

  fastify.get("/api/leaderboards/admin", async (request, reply) => {
    const user = admin(request, reply);
    if (!user) return;
    reply.header("Cache-Control", "private, no-store");
    const { board: name = "" } = query(request);
    const disabled = disabledBoards();
    const count = (board: string, like: string) =>
      (db.prepare("SELECT count(DISTINCT player) AS n FROM lb_current WHERE board = ? AND player LIKE ?").get(board, like) as { n: number }).n;
    const custom = [...adapters.values()].map(adapter => ({
      board: adapter.id, slug: findBoard(adapter.id)?.slug ?? adapter.id, title: adapter.title, enabled: !disabled.has(adapter.id), source: adapter.source,
      games: adapter.games.map(entry => entry.name), players: count(adapter.id, "account:%"), guests: count(adapter.id, "guest:%"),
      excludeBest: Boolean(adapter.excludeBest),
      stats: adapter.stats.filter(stat => !stat.hidden && !stat.ratio).map(stat => ({ id: stat.id, label: stat.label, format: stat.format })),
    }));
    const flags = listFlags().map(flag => ({ ...flag, name: flag.player.slice(8), title: findBoard(flag.board)?.title ?? flag.board, slug: findBoard(flag.board)?.slug ?? null }));
    let entries = null;
    const board = name ? findBoard(name) : undefined;
    if (board) {
      const rows = db.prepare(`SELECT player, stat, cat, value, updated_at FROM lb_current WHERE board = ? AND player LIKE 'account:%' ORDER BY player`).all(board.key) as
        { player: string; stat: string; cat: string; value: number; updated_at: number }[];
      const states = db.prepare("SELECT player, stat, status, reason FROM lb_flags WHERE board = ? AND player LIKE 'account:%'").all(board.key) as
        { player: string; stat: string; status: string; reason: string }[];
      type Entry = { name: string; values: Record<string, { cat: string[]; value: number }[]>; updatedAt: number; flags: Record<string, { status: string; reason: string }> };
      const byPlayer = new Map<string, Entry>();
      const get = (player: string) => byPlayer.get(player) ?? byPlayer.set(player, { name: player.slice(8), values: {}, updatedAt: 0, flags: {} }).get(player)!;
      for (const row of rows) {
        const entry = get(row.player);
        (entry.values[row.stat] ??= []).push({ cat: catValues(row.cat), value: row.value });
        entry.updatedAt = Math.max(entry.updatedAt, row.updated_at);
      }
      for (const state of states) get(state.player).flags[state.stat] = { status: state.status, reason: state.reason };
      entries = { board: board.key, title: board.title, custom: Boolean(board.adapter), players: [...byPlayer.values()] };
    }
    return reply.send({ custom, flags, entries, disabled: [...disabled] });
  });

  fastify.post("/api/leaderboards/admin", async (request, reply) => {
    const user = admin(request, reply);
    if (!user) return;
    reply.header("Cache-Control", "private, no-store");
    const body = (request.body ?? {}) as Record<string, unknown>;
    const board = findBoard(typeof body.board === "string" ? body.board : "");
    const name = typeof body.name === "string" ? body.name.slice(0, 60) : "";
    const stat = typeof body.stat === "string" ? body.stat : "";
    if (!board) return reply.code(400).send({ error: "Unknown board." });
    // The typed name if it has something on this board, also when the account is gone. Otherwise the account it belongs to.
    const onBoard = (player: string) => Boolean(
      db.prepare("SELECT 1 FROM lb_current WHERE board = ? AND player = ? UNION SELECT 1 FROM lb_flags WHERE board = ? AND player = ?").get(board.key, player, board.key, player));
    const account = onBoard(`account:${name}`) ? undefined : users.findByName(name)?.username;
    const player = `account:${account ?? name}`;
    if (name && ["remove", "restore"].includes(String(body.action)) && !account && !onBoard(player)) {
      return reply.code(404).send({ error: "No player with that name on this board." });
    }
    switch (body.action) {
      case "toggle":
        setBoardEnabled(board.key, body.enabled === true, user.username);
        return reply.send({ ok: true });
      case "remove":
        if (!name) return reply.code(400).send({ error: "Pick a player." });
        removeEntry(board.key, player, user.username);
        return reply.send({ ok: true });
      case "restore":
        if (!name) return reply.code(400).send({ error: "Pick a player." });
        restoreEntry(board.key, player, user.username, board.adapter?.stats ?? [], stat || undefined);
        return reply.send({ ok: true });
      case "reset": {
        if (!name) return reply.code(400).send({ error: "Pick a player." });
        const adapter = board.adapter;
        if (!adapter) return reply.code(400).send({ error: "Plays and playtime come from analytics and can't be reset. Remove the entry instead." });
        if (adapter.reset) {
          adapter.reset(player);
          clearPlayer(board.key, player);
        } else {
          const def = findStat(board.key, stat);
          if (!def || def.ratio || def.hidden) return reply.code(400).send({ error: "Pick a stat." });
          resetStat(board.key, player, stat);
        }
        return reply.send({ ok: true });
      }
      case "exclude-best": {
        if (!name) return reply.code(400).send({ error: "Pick a player." });
        if (!board.adapter?.excludeBest) return reply.code(400).send({ error: "This board can't drop single games." });
        const score = board.adapter.excludeBest(player);
        if (score === null) return reply.code(400).send({ error: "That player has no game left to drop." });
        return reply.send({ ok: true, score });
      }
      default:
        return reply.code(400).send({ error: "Unknown action." });
    }
  });
}
