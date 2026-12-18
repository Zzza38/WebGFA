// The link between a game report and the debug report its browser sends along (see debug-reports.ts). Kept apart
// from debug-reports.ts so the game report code can use it without loading the upload routes and their imports.
import { randomBytes } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { db } from "./database.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS debug_reports (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    username TEXT NOT NULL,
    report TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS debug_reports_recent ON debug_reports(created_at DESC);
`);
// A game report (the toolbar's "Report a problem") sends a debug report along with it. This is the link.
if (!db.prepare("SELECT 1 FROM pragma_table_info('debug_reports') WHERE name = 'game_report_id'").get()) {
  db.exec("ALTER TABLE debug_reports ADD COLUMN game_report_id INTEGER");
}
db.exec("CREATE INDEX IF NOT EXISTS debug_reports_game_report ON debug_reports(game_report_id) WHERE game_report_id IS NOT NULL");

// ---------- Debug reports that come with a game report ----------
// /api/report-game hands the browser a one-time ticket for the report it just saved. The browser uploads its debug
// report with that ticket (linking the two), and may add one short CPU sample to it afterwards. A ticket belongs to the
// session that filed the report, lasts 10 minutes, and covers one report plus one addition.
const TICKET_MS = 10 * 60 * 1000;
const MAX_TICKETS = 5_000;
interface Ticket { gameReport: number; session: string; expires: number; debugId?: string; appended?: boolean }
const tickets = new Map<string, Ticket>();

export function issueDebugTicket(gameReport: number, session: string, now = Date.now()) {
  for (const [key, ticket] of tickets) if (ticket.expires <= now) tickets.delete(key);
  if (tickets.size >= MAX_TICKETS) return null;
  const ticket = randomBytes(16).toString("hex");
  tickets.set(ticket, { gameReport, session, expires: now + TICKET_MS });
  return ticket;
}

export function ticketFor(request: FastifyRequest) {
  const key = request.headers["x-webgfa-game-report"];
  const ticket = typeof key === "string" ? tickets.get(key) : undefined;
  if (!ticket || ticket.expires <= Date.now() || ticket.session !== (request.cookies.uid ?? "")) return null;
  return ticket;
}

/** The debug report that came with a game report, if any (newest first). */
export const debugReportForGameReport = db.prepare("SELECT id FROM debug_reports WHERE game_report_id = ? ORDER BY created_at DESC LIMIT 1").pluck();
