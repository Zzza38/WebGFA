import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { db, users } from "./database.js";
import { allowedOrigin, clientIp } from "./p2p.js";
import { ticketFor } from "./debug-report-links.js";

const BODY_LIMIT = 2 * 1024 * 1024;
const RETAIN_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_REPORTS = 100;
const RATE_WINDOW = 10 * 60 * 1000;
const ID = /^[a-f0-9]{10}$/;

db.exec(`
  CREATE TABLE IF NOT EXISTS debug_reports (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    username TEXT NOT NULL,
    report TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS debug_reports_recent ON debug_reports(created_at DESC);
`);

const expired = db.prepare("DELETE FROM debug_reports WHERE created_at <= ?");
const excess = db.prepare(`
  DELETE FROM debug_reports WHERE id IN (
    SELECT id FROM debug_reports ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
  )
`);
const list = db.prepare("SELECT id, created_at, username, game_report_id FROM debug_reports ORDER BY created_at DESC, rowid DESC");
const get = db.prepare("SELECT report FROM debug_reports WHERE id = ?");
const remove = db.prepare("DELETE FROM debug_reports WHERE id = ?");
const insert = db.prepare("INSERT OR IGNORE INTO debug_reports (id, created_at, username, report, game_report_id) VALUES (?, ?, ?, ?, ?)");
const appendText = db.prepare("UPDATE debug_reports SET report = report || ? WHERE id = ? AND length(CAST(report AS BLOB)) + length(CAST(? AS BLOB)) <= ?");
// A gateway can lose the receipt after the insert commits. Repeating the same
// redacted report (including its capture timestamp) should return the original ID.
const previous = db.prepare("SELECT id FROM debug_reports WHERE created_at > ? AND report = ? LIMIT 1").pluck();
const store = db.transaction((now: number, username: string, report: string, gameReport: number | null = null) => {
  const existing = previous.get(now - RATE_WINDOW, report);
  if (typeof existing === "string") return existing;
  let id: string;
  do {
    id = randomBytes(5).toString("hex");
  } while (!insert.run(id, now, username, report, gameReport).changes);
  expired.run(now - RETAIN_MS);
  excess.run(MAX_REPORTS);
  return id;
});


// Browser reports are built from allowed fields. Scrub again because an API caller can send arbitrary text.
export function redact(text: string, session: string, password?: string) {
  for (const secret of [session, password]) {
    if (secret) text = text.replaceAll(secret, "[redacted]");
  }
  // Anyone can send 2 MB here, so no pattern may scan ahead from every line. ^ also matches after U+2028 and U+2029.
  return text
    .replace(/^[^\S\r\n\u2028\u2029]*(?:set-cookie|cookie|authorization|proxy-authorization)\s*[:=].*$/gim, "[redacted header]")
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, "[redacted key]")
    .replace(/([?&][^?&=\s]+)=([^&#\s]*)/g, "$1=[redacted]")
    .replace(/(\b["']?(?:password|passwd|token|access[_-]?token|refresh[_-]?token|csrf(?:[_-]?token)?|session(?:[_-]?id)?|sid|uid|auth|code|reset[_-]?id|creation[_-]?id|(?:api[_-]?)?key|secret)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)/gi, "$1[redacted]")
    .replace(/\bBearer\s+[\w.+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bGUEST-ACCOUNT-[\w-]+\b|\b[\da-f]{4}-[\da-f]{4}-[\da-f]{2}-[\da-f]{4}-[\da-f]{6}\b|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, "[redacted ID]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*|[a-f\d]{24,}|[\w+-]{32,}={0,2}|[\w+/]{48,}={0,2}/gi, "[redacted token]");
}

function writeAllowed(request: FastifyRequest) {
  return request.headers.origin ? allowedOrigin(request.raw) : request.headers["sec-fetch-site"] !== "cross-site";
}

function admin(request: FastifyRequest, reply: FastifyReply) {
  const account = users.getBySessionId(request.cookies.uid ?? "");
  if (account?.permissions?.split(",").some(role => role.trim() === "admin")) return true;
  reply.code(403).send({ error: "Admin access required" });
  return false;
}

export function registerDebugReports(fastify: FastifyInstance) {
  const byIp = new Map<string, number>();
  const bySession = new Map<string, number>();
  const sweep = () => expired.run(Date.now() - RETAIN_MS);
  let rateResetAt = 0;
  sweep();
  const retention = setInterval(sweep, 60 * 60 * 1000).unref();
  fastify.addHook("onClose", async () => { clearInterval(retention); });

  fastify.post("/api/debug-reports", {
    bodyLimit: BODY_LIMIT,
    onRequest: async (request, reply) => {
      reply.header("Cache-Control", "private, no-store");
      if (!writeAllowed(request)) return reply.code(403).send({ error: "Origin not allowed" });
      if (!/^text\/plain(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
        return reply.code(415).send({ error: "Send the report as plain text" });
      }
      const now = Date.now();
      const ticket = ticketFor(request);
      if (request.headers["x-webgfa-game-report"] && (!ticket || ticket.debugId)) {
        return reply.code(409).send({ error: "That report already has its debug report, or the link expired." });
      }
      if (now >= rateResetAt) {
        byIp.clear();
        bySession.clear();
        rateResetAt = now + RATE_WINDOW;
      }
      const ip = clientIp(request.raw);
      const session = request.cookies.uid ?? "";
      const ipHits = byIp.get(ip) ?? 0;
      const sessionHits = bySession.get(session) ?? 0;
      if (ipHits >= 25 || sessionHits >= 10 || byIp.size >= 10_000 || bySession.size >= 20_000) {
        return reply.header("Retry-After", Math.ceil((rateResetAt - now) / 1000))
          .code(429).send({ error: "Too many debug reports. Try again in a few minutes." });
      }
      byIp.set(ip, ipHits + 1);
      bySession.set(session, sessionHits + 1);
    },
  }, async (request, reply) => {
    if (typeof request.body !== "string" || !request.body.trim()) {
      return reply.code(400).send({ error: "Missing debug report" });
    }
    const session = request.cookies.uid ?? "";
    const account = users.getBySessionId(session);
    const report = redact(request.body, session, account?.password);
    if (Buffer.byteLength(report) > BODY_LIMIT) return reply.code(413).send({ error: "Debug report is too large" });
    const ticket = ticketFor(request);
    const id = store(Date.now(), account?.username ?? "guest", report, ticket?.gameReport ?? null);
    if (ticket) ticket.debugId = id;
    return reply.code(201).send({ id });
  });

  // The short CPU sample taken after a game report, added to that report's debug report. Once per ticket.
  fastify.post<{ Params: { id: string } }>("/api/debug-reports/:id/append", {
    bodyLimit: BODY_LIMIT,
    onRequest: async (request, reply) => {
      reply.header("Cache-Control", "private, no-store");
      if (!writeAllowed(request)) return reply.code(403).send({ error: "Origin not allowed" });
      if (!/^text\/plain(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
        return reply.code(415).send({ error: "Send the report as plain text" });
      }
    },
  }, async (request, reply) => {
    const ticket = ticketFor(request);
    if (!ticket || ticket.debugId !== request.params.id || ticket.appended) return reply.code(404).send({ error: "Report not found" });
    if (typeof request.body !== "string" || !request.body.trim()) return reply.code(400).send({ error: "Missing addition" });
    const session = request.cookies.uid ?? "";
    const addition = "\n\n" + redact(request.body, session, users.getBySessionId(session)?.password);
    ticket.appended = true;
    if (!appendText.run(addition, ticket.debugId, addition, BODY_LIMIT).changes) return reply.code(413).send({ error: "Debug report is too large" });
    return reply.code(204).send();
  });

  const base = "/api/admin/debug-reports";
  fastify.get(base, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!admin(request, reply)) return;
    sweep();
    return { reports: list.all() };
  });
  fastify.get<{ Params: { id: string }; Querystring: { download?: string } }>(base + "/:id", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!admin(request, reply)) return;
    sweep();
    const { id } = request.params;
    const row = ID.test(id) ? get.get(id) as { report: string } | undefined : undefined;
    if (!row) return reply.code(404).send({ error: "Report not found" });
    if (request.query.download === "1") {
      reply.header("Content-Disposition", `attachment; filename="webgfa-debug-${id}.txt"`);
    }
    return reply.header("X-Content-Type-Options", "nosniff").type("text/plain; charset=utf-8").send(row.report);
  });
  fastify.delete<{ Params: { id: string } }>(base + "/:id", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!admin(request, reply)) return;
    if (!writeAllowed(request)) return reply.code(403).send({ error: "Origin not allowed" });
    const { id } = request.params;
    if (!ID.test(id) || !remove.run(id).changes) return reply.code(404).send({ error: "Report not found" });
    return reply.code(204).send();
  });
}
