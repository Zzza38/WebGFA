import { db } from "./database.js";

// Site-wide announcements. Admins post them from the admin panel; every page and the game
// toolbar show the active ones as a banner that each player can dismiss.
db.exec(`
  CREATE TABLE IF NOT EXISTS announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message TEXT NOT NULL,
    tone TEXT NOT NULL DEFAULT 'info' CHECK (tone IN ('info', 'warning')),
    link TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    ends_at INTEGER,
    ended_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_announcements_active ON announcements(ended_at, ends_at);
`);

export interface Announcement {
  id: number;
  message: string;
  tone: "info" | "warning";
  link: string;
  author: string;
  created_at: number;
  ends_at: number | null;
  ended_at: number | null;
}

export type PublicAnnouncement = Pick<Announcement, "id" | "message" | "tone" | "link" | "created_at">;

const MAX_MESSAGE = 280;
const MAX_ACTIVE = 5;

const insert = db.prepare(`
  INSERT INTO announcements (message, tone, link, author, created_at, ends_at)
  VALUES (@message, @tone, @link, @author, @created_at, @ends_at)
`);
const listActive = db.prepare(`
  SELECT id, message, tone, link, created_at FROM announcements
  WHERE ended_at IS NULL AND (ends_at IS NULL OR ends_at > ?)
  ORDER BY created_at DESC
  LIMIT ${MAX_ACTIVE}
`);
const countActive = db.prepare("SELECT COUNT(*) AS count FROM announcements WHERE ended_at IS NULL AND (ends_at IS NULL OR ends_at > ?)");
const listAll = db.prepare("SELECT * FROM announcements ORDER BY created_at DESC LIMIT 100");
const end = db.prepare("UPDATE announcements SET ended_at = ? WHERE id = ? AND ended_at IS NULL");

// Only same-site paths or plain web links, so an announcement can't carry a javascript: URL.
function cleanLink(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > 500) return null;
  const text = value.trim();
  if (text.startsWith("/") && !text.startsWith("//")) return text;
  try {
    const url = new URL(text);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

export type AnnouncementResult = { ok: true; id: number } | { ok: false; status: number; error: string };

export function postAnnouncement(input: { message: unknown; tone: unknown; link: unknown; hours: unknown }, author: string, now = Date.now()): AnnouncementResult {
  const message = typeof input.message === "string" ? input.message.replace(/\s+/g, " ").trim() : "";
  if (!message) return { ok: false, status: 400, error: "Write the announcement first." };
  if (message.length > MAX_MESSAGE) return { ok: false, status: 400, error: `Keep it under ${MAX_MESSAGE} characters.` };
  const tone = input.tone === "warning" ? "warning" : "info";
  const link = cleanLink(input.link);
  if (link === null) return { ok: false, status: 400, error: "The link has to be a page on this site (/…) or an http(s) address." };
  let ends_at: number | null = null;
  if (input.hours !== undefined && input.hours !== null && input.hours !== "") {
    const hours = Number(input.hours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 90) return { ok: false, status: 400, error: "Pick how long it stays up (up to 90 days)." };
    ends_at = now + Math.round(hours * 3600_000);
  }
  if ((countActive.get(now) as { count: number }).count >= MAX_ACTIVE) {
    return { ok: false, status: 409, error: `There are already ${MAX_ACTIVE} live announcements. End one first.` };
  }
  const result = insert.run({ message, tone, link, author, created_at: now, ends_at });
  return { ok: true, id: Number(result.lastInsertRowid) };
}

export function activeAnnouncements(now = Date.now()): PublicAnnouncement[] {
  return listActive.all(now) as PublicAnnouncement[];
}

export function allAnnouncements(): Announcement[] {
  return listAll.all() as Announcement[];
}

export function endAnnouncement(id: number, now = Date.now()): boolean {
  return end.run(now, id).changes > 0;
}
