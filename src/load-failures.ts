import { randomUUID } from "node:crypto";
import { db } from "./database.js";

// One durable notification per accepted report. No URL, reporter, or player-supplied
// text leaves WebGFA. T3 uses eventId as its replay key if an acknowledgement is lost.
export const loadReason = "Won't load";
let enabled = false;
export function enqueueLoadFailure(id: number | bigint) {
  if (enabled) db.prepare("INSERT INTO load_failures(event_id, report_id) VALUES (?, ?)").run(randomUUID(), id);
}

export async function postLoadFailure(url: string, eventId: string) {
  if (new URL(url).protocol !== "https:") throw new Error("HTTPS webhook required");
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event: "webgfa.load_failure", eventId }),
  });
  await response.body?.cancel().catch(() => {});
  return response.status;
}

const due = `
  SELECT f.event_id, f.attempts FROM load_failures f JOIN game_reports r ON r.id=f.report_id
  WHERE f.sent_at IS NULL AND f.finished_at IS NULL AND f.next_at<=? AND r.resolved_at IS NULL AND r.reason=?
  ORDER BY f.next_at, f.report_id LIMIT 1
`;
export async function deliverNextLoadFailure(url: string, now = Date.now()) {
  const row = db.prepare(due).get(now, loadReason) as { event_id: string; attempts: number } | undefined;
  if (!row) return false;
  const delay = Math.min(3600000, 15000 * 2 ** Math.min(row.attempts, 8));
  db.prepare("UPDATE load_failures SET attempts=attempts+1,next_at=? WHERE event_id=?").run(now + delay, row.event_id);
  try {
    const status = await postLoadFailure(url, row.event_id);
    if (status >= 200 && status < 300) db.prepare("UPDATE load_failures SET sent_at=? WHERE event_id=?").run(now, row.event_id);
    else console.warn("[load-failures] Webhook HTTP", status, "will retry");
  } catch {
    // Network exceptions can contain the private webhook URL.
    console.warn("[load-failures] Webhook unavailable, will retry");
  }
  return true;
}

export function startLoadFailures() {
  const url = process.env.WEBGFA_REPORT_WEBHOOK_URL;
  delete process.env.WEBGFA_REPORT_WEBHOOK_URL;
  if (!url) return;
  enabled = true;
  // A deployment can take several minutes. On the first cutover (or a rollback),
  // recover only reports newer than the activation watermark and missing a queue row.
  const after = Number(process.env.WEBGFA_REPORT_WEBHOOK_AFTER?.trim() || NaN);
  if (Number.isSafeInteger(after) && after >= 0) {
    const missing = db.prepare(`
      SELECT r.id FROM game_reports r LEFT JOIN load_failures f ON f.report_id=r.id
      WHERE r.id>? AND r.reason=? AND r.resolved_at IS NULL AND f.event_id IS NULL
    `);
    db.transaction(() => {
      for (const row of missing.all(after, loadReason) as { id: number }[]) enqueueLoadFailure(row.id);
    }).immediate();
  }
  let stopped = false;
  let timer: NodeJS.Timeout;
  async function tick() {
    let active = false;
    try { active = await deliverNextLoadFailure(url!); }
    catch { console.warn("[load-failures] Could not check the queue, will retry"); }
    if (!stopped) timer = setTimeout(tick, active ? 250 : 5000).unref();
  }
  void tick();
  return () => { stopped = true; clearTimeout(timer); };
}
