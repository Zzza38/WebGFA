import type { FastifyReply, FastifyRequest } from "fastify";
import catalog, { gamesFor } from "./catalog.js";
import { playerKey } from "./game-activity.js";
import { db, isTestAccount, users } from "./database.js";
import { buildFeed, mergePreferences, recordChoice, recordFeedback, recordImpressions, recordTool } from "./recommendations.js";
import { mergeTasteActivity } from "./taste-activity.js";

// Tools only admins can see. The routes behind them check the admin permission on their own too.
export const adminOnlyTools = new Set(["Admin Panel", "Web SSH"]);

export function allowedTools(admin: boolean): Record<string, string> {
  const tools: Record<string, string> = { ...catalog.tools };
  if ((process.env.QUASAR_BRIDGE_SECRET?.length ?? 0) >= 32) tools.Quasar = "/tools/quasar";
  if (!admin) for (const name of adminOnlyTools) delete tools[name];
  return tools;
}

export const inheritGuestTaste = db.transaction((session: string, username: string) => {
  if (!session.startsWith("GUEST-ACCOUNT-")) return;
  const guest = playerKey(undefined, session);
  const account = playerKey(username, "");
  mergeTasteActivity(guest, account);
  mergePreferences(guest, account);
});

export function handleRecommendations(req: FastifyRequest, reply: FastifyReply) {
  const session = req.cookies.uid!;
  const user = session.startsWith("GUEST-ACCOUNT-") ? undefined : users.getBySessionId(session);
  const player = playerKey(user?.username, session);
  const tools = allowedTools(Boolean(user?.permissions?.includes("admin")));
  const games = gamesFor(Boolean(user?.permissions?.includes("admin")));
  reply.header("Cache-Control", "private, no-store");
  if (req.method === "GET") {
    const params = new URL(req.url, "http://localhost").searchParams;
    const seed = (params.get("seed") || String(Math.floor(Date.now() / 3600000))).slice(0, 120);
    const feed = buildFeed(player, games, tools, seed, params.getAll("avoid").slice(0, 32));
    const parts = params.get("parts");
    if (parts === "search") return reply.send({ search: feed.search });
    if (parts === "resume") {
      return reply.send({ favorites: feed.favorites, discoveries: feed.discoveries, grid: [], search: feed.search, played: feed.played });
    }
    const offset = Math.max(0, Number.parseInt(params.get("offset") || "0", 10) || 0);
    const rawLimit = params.get("limit");
    const limit = rawLimit !== null ? Math.max(0, Number.parseInt(rawLimit, 10) || 0) : null;
    if (parts === "grid") {
      const slice = limit !== null ? feed.grid.slice(offset, offset + limit) : feed.grid.slice(offset);
      return reply.send({ grid: slice, gridTotal: feed.grid.length });
    }
    if (limit !== null) {
      return reply.send({ ...feed, grid: feed.grid.slice(offset, offset + limit), gridTotal: feed.grid.length });
    }
    return reply.send(feed);
  }
  // Test accounts get the normal feed, but their clicks and impressions are never stored.
  if (isTestAccount(user)) return reply.code(204).send();
  const data = (req.body ?? {}) as Record<string, unknown>;
  const isGame = (name: unknown): name is string => typeof name === "string" && Object.hasOwn(games, name);
  const isTool = (name: unknown): name is string => typeof name === "string" && Object.hasOwn(tools, name);
  if (data.type === "impressions" && Array.isArray(data.items) && data.items.length <= 128 &&
      typeof data.visit === "string" && /^[\w-]{1,120}$/.test(data.visit)) {
    recordImpressions(player, data.items.filter(isGame), data.visit);
  } else if ((data.type === "similar" || data.type === "source") && isGame(data.game) &&
      (data.type !== "source" || isGame(data.source))) {
    recordFeedback(player, data.type, data.game, isGame(data.source) ? data.source : "");
  } else if (data.type === "choice" && (isGame(data.name) || isTool(data.name)) &&
      (data.group === "favorite" || data.group === "discovery" || data.group === "grid") &&
      typeof data.lane === "string" && ["favorite","linked","popular","wildcard","return"].includes(data.lane)) {
    recordChoice(player, data.name, data.group, data.lane, data.fromSearch === true);
  } else if (data.type === "tool" && isTool(data.name) && (data.name === "Cloaker" || !tools[data.name].startsWith("/"))) {
    recordTool(player, data.name);
  } else {
    return reply.code(400).send({ error: "Invalid recommendation event." });
  }
  return reply.code(204).send();
}
