import { randomUUID } from "node:crypto";
import { enqueueLoadFailure, loadReason } from "./load-failures.js";
import { db } from "./database.js";
// Its table and the game_report_id link must exist before the report list below joins them.
import "./debug-report-links.js";

// Players flag broken games from the toolbar; admins work through them in the admin panel.
db.exec(`
  CREATE TABLE IF NOT EXISTS game_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    page_url TEXT NOT NULL,
    page_title TEXT NOT NULL,
    reason TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    reporter TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_game_reports_open ON game_reports(resolved_at, created_at);
  CREATE TABLE IF NOT EXISTS load_failures (
    event_id TEXT PRIMARY KEY,
    report_id INTEGER NOT NULL UNIQUE REFERENCES game_reports(id) ON DELETE CASCADE,
    next_at INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    sent_at INTEGER,
    lease TEXT,
    lease_until INTEGER,
    revision INTEGER NOT NULL DEFAULT 1,
    outcome TEXT,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS load_failure_due ON load_failures(next_at) WHERE sent_at IS NULL AND finished_at IS NULL;
  CREATE TRIGGER IF NOT EXISTS load_failure_revision AFTER UPDATE ON game_reports
  BEGIN
    UPDATE load_failures SET revision=revision+1, lease=NULL, lease_until=NULL WHERE report_id=NEW.id;
  END;
`);

export const reportReasons = [loadReason, "Crashes or freezes", "Controls don't work", "No sound", "Wrong language", "Something else"] as const;

export interface GameReport {
  id: number;
  page_url: string;
  page_title: string;
  reason: string;
  note: string;
  reporter: string;
  created_at: number;
  resolved_at: number | null;
}

const insert = db.prepare(`
  INSERT INTO game_reports (page_url, page_title, reason, note, reporter, created_at)
  VALUES (@page_url, @page_title, @reason, @note, @reporter, @created_at)
`);
const saveReport = db.transaction((report: Omit<GameReport, "id" | "resolved_at">, queue: boolean) => {
  const { lastInsertRowid } = insert.run(report);
  // Test accounts' reports stay off the outside notification queue.
  if (queue) enqueueLoadFailure(lastInsertRowid);
  return Number(lastInsertRowid);
});
const recentByReporter = db.prepare("SELECT COUNT(*) AS count FROM game_reports WHERE reporter = ? AND created_at > ?");
const duplicate = db.prepare(`
  SELECT id, note FROM game_reports
  WHERE reporter = ? AND page_url = ? AND reason = ? AND resolved_at IS NULL AND created_at > ?
  ORDER BY created_at DESC, id DESC LIMIT 1
`);
const setNote = db.prepare("UPDATE game_reports SET note = ? WHERE id = ?");
const listReports = db.prepare(`
  SELECT *, (SELECT d.id FROM debug_reports d WHERE d.game_report_id = game_reports.id ORDER BY d.created_at DESC LIMIT 1) AS debug_report
  FROM game_reports
  WHERE (@showResolved = 1 OR resolved_at IS NULL)
  ORDER BY resolved_at IS NOT NULL, created_at DESC
  LIMIT 300
`);
const setResolved = db.prepare("UPDATE game_reports SET resolved_at = ? WHERE id = ?");
// A finished review starts over when its resolved report is reopened. The new event id keeps the notification from
// being skipped as a repeat of the old one.
const reviewAgain = db.prepare(`
  UPDATE load_failures SET event_id = ?, next_at = 0, attempts = 0, sent_at = NULL, lease = NULL, lease_until = NULL,
    outcome = NULL, finished_at = NULL
  WHERE report_id = ? AND finished_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM game_reports WHERE id = report_id AND resolved_at IS NOT NULL)
`);

const windowMs = 10 * 60 * 1000;
const maxPerWindow = 8;

/** `id` is set only when a new report was saved (a repeat of an open one is accepted without saving). */
export type ReportResult = { ok: true; id?: number } | { ok: false; status: number; error: string };

export function addGameReport(input: { url: unknown; title: unknown; reason: unknown; note: unknown }, reporter: string, now = Date.now(), queue = true): ReportResult {
  if (typeof input.url !== "string" || input.url.length > 2000) return { ok: false, status: 400, error: "Missing page." };
  let path: string;
  try {
    const url = new URL(input.url, "https://webgfa.invalid");
    if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, status: 400, error: "Missing page." };
    // The admin panel links to this path. "//name" would be a link to another site.
    path = url.pathname.replace(/^\/+/, "/") + url.search;
  } catch {
    return { ok: false, status: 400, error: "Missing page." };
  }
  if (typeof input.reason !== "string" || !(reportReasons as readonly string[]).includes(input.reason)) {
    return { ok: false, status: 400, error: "Pick what's wrong." };
  }
  const title = typeof input.title === "string" ? input.title.trim().slice(0, 200) : "";
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 1000) : "";
  const since = now - windowMs;
  if ((recentByReporter.get(reporter, since) as { count: number }).count >= maxPerWindow) {
    return { ok: false, status: 429, error: "That's a lot of reports. Try again in a few minutes." };
  }
  // A repeat of the same open report just counts as sent. It can still add the note the first one left out.
  const repeat = duplicate.get(reporter, path, input.reason, since) as { id: number; note: string } | undefined;
  if (repeat) {
    if (note && !repeat.note) setNote.run(note, repeat.id);
    return { ok: true };
  }
  const id = saveReport({ page_url: path, page_title: title || path, reason: input.reason, note, reporter, created_at: now }, queue);
  return { ok: true, id };
}

export function gameReports(showResolved: boolean): GameReport[] {
  return listReports.all({ showResolved: showResolved ? 1 : 0 }) as GameReport[];
}

export const resolveGameReport = db.transaction((id: number, resolved: boolean) => {
  if (!resolved) reviewAgain.run(randomUUID(), id);
  return setResolved.run(resolved ? Date.now() : null, id).changes > 0;
});
