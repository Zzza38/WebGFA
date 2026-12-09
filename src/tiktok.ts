// TikTok tool for signed-in users. yt-dlp reads single videos and public profiles (TikTok's search, hashtag,
// sound and For You feeds all need a logged-in, signed request, so they aren't offered). The server fetches
// each video once, remuxes it with ffmpeg so it starts playing immediately, and hands it to the page, which
// keeps it in Cache Storage. Files here are short-lived and get deleted after FILE_TTL_MS unused.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { claimWorkDir, run, runYtDlp, signedInUser, UserError } from "./youtube.js";

const ID = /^\d{8,25}$/;
const HANDLE = /^[\w.]{1,40}$/;
const PAGE_SIZE = 24;
const MAX_DURATION_S = 20 * 60;
const MAX_ACTIVE_DOWNLOADS = 3;
const MAX_JOBS_PER_USER = 3;
const MAX_LOOKUPS = 4;
const FILE_TTL_MS = 30 * 60 * 1000;
const INFO_TTL_MS = 60 * 60 * 1000;
const PROFILE_TTL_MS = 10 * 60 * 1000;
const DISK_LIMIT_BYTES = 2 * 1024 ** 3;
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
// Image hosts TikTok serves covers and avatars from. The proxy refuses anything else.
const IMAGE_HOSTS = /(^|\.)(tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|ibyteimg\.com|ibytedtos\.com|byteoversea\.com|muscdn\.com)$/;

interface Format {
  format_id: string; ext?: string; vcodec?: string; acodec?: string; protocol?: string;
  width?: number | null; height?: number | null; tbr?: number | null; filesize?: number | null; filesize_approx?: number | null;
}
interface Thumb { id?: string; url: string }
interface Info {
  id: string; title?: string; description?: string; uploader?: string; channel?: string; duration?: number | null;
  view_count?: number | null; like_count?: number | null; comment_count?: number | null; timestamp?: number | null;
  track?: string; formats?: Format[] | null; thumbnails?: Thumb[];
}
interface Video {
  id: string; caption: string; handle: string; name: string; duration: number | null; views: number | null;
  likes: number | null; comments: number | null; posted: number | null; sound: string;
}
interface CachedInfo { info: Info; video: Video; file: string; at: number }
interface Profile {
  handle: string; name: string; bio: string; verified: boolean; private: boolean;
  followers: number | null; likes: number | null; videoCount: number | null; avatar: boolean;
}
interface Job {
  id: string; owner: string; state: "queued" | "fetching" | "muxing" | "ready" | "error";
  format: Format; expected: number; progress: number; error?: string; file: string; size: number; lastUsed: number;
}

let workDir = "";
const infoCache = new Map<string, CachedInfo>();
const infoInFlight = new Map<string, Promise<CachedInfo>>();
const pageCache = new Map<string, { at: number; videos: Video[]; more: boolean }>();
const pageInFlight = new Map<string, Promise<{ videos: Video[]; more: boolean }>>();
const profileCache = new Map<string, { at: number; profile: Profile | null }>();
const coverUrls = new Map<string, string>();
const avatarUrls = new Map<string, string>();
const imageCache = new Map<string, { type: string; body: Buffer }>();
const jobs = new Map<string, Job>();
const queue: Job[] = [];
const lookingUp = new Map<string, number>();
let active = 0;

// ---------- Small helpers ----------

const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
const str = (value: unknown) => typeof value === "string" ? value : "";

function remember<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

// yt-dlp and page lookups are slow and hit TikTok, so only a few run at once.
let lookups = 0;
const waiting: Array<() => void> = [];
async function limited<T>(work: () => Promise<T>): Promise<T> {
  if (lookups >= MAX_LOOKUPS) await new Promise<void>(resolve => waiting.push(resolve));
  lookups++;
  try { return await work(); } finally { lookups--; waiting.shift()?.(); }
}

function explainTikTok(stderr: string): UserError {
  const text = stderr.toLowerCase();
  if (text.includes("no video formats found")) return new UserError("This post is a photo slideshow, so there's no video to play.", 415);
  if (text.includes("private") && !text.includes("privacy")) return new UserError("This account or video is private.", 403);
  if (text.includes("login required") || text.includes("log in") || text.includes("age-restricted") || text.includes("age restricted")) return new UserError("TikTok only shows this to logged-in users, so it can't play here.", 403);
  if (text.includes("unable to find") || text.includes("not available") || text.includes("does not exist") || text.includes("http error 404") || text.includes("status code 10204") || text.includes("10216")) {
    return new UserError("TikTok says this doesn't exist anymore.", 404);
  }
  if (text.includes("secondary user id")) return new UserError("Couldn't find that account, or it's private. Check the username.", 404);
  if (text.includes("http error 429") || text.includes("captcha") || text.includes("rate limit") || text.includes("rate-limit") || text.includes("too many requests")) return new UserError("TikTok is rate-limiting the server. Try again in a few minutes.", 503);
  console.warn("[tiktok] yt-dlp failed:", stderr.trim().split("\n").slice(-3).join(" | "));
  return new UserError("TikTok wouldn't give the server this. Try again in a bit.", 502);
}

function coverOf(thumbnails: Thumb[] | undefined): string | undefined {
  const list = thumbnails ?? [];
  // dynamicCover is an animated webp. The plain cover is smaller and works everywhere.
  return (list.find(t => t.id === "cover") ?? list.find(t => t.id === "originCover") ?? list.find(t => t.id !== "dynamicCover") ?? list[0])?.url;
}

function toVideo(entry: Record<string, unknown> | Info): Video {
  const e = entry as Record<string, unknown>;
  const caption = str(e.description) || str(e.title);
  return {
    id: str(e.id), caption: caption.slice(0, 2200), handle: str(e.uploader), name: str(e.channel) || str(e.uploader),
    duration: num(e.duration), views: num(e.view_count), likes: num(e.like_count), comments: num(e.comment_count),
    posted: num(e.timestamp), sound: str(e.track),
  };
}

// ---------- Links ----------

const TIKTOK_HOST = /^(?:[\w-]+\.)*tiktok\.com$/;

function parseTikTokUrl(url: URL): { id?: string; handle?: string; short?: boolean; photo?: boolean } {
  if (!TIKTOK_HOST.test(url.hostname)) return {};
  const host = url.hostname.replace(/^www\./, "");
  if (host === "vm.tiktok.com" || host === "vt.tiktok.com" || /^\/t\/[\w-]+\/?$/.test(url.pathname)) return { short: true };
  const p = url.pathname;
  const video = /^\/@([\w.]+)\/(video|photo)\/(\d+)/.exec(p);
  if (video) return { id: video[3], handle: video[1], photo: video[2] === "photo" };
  const other = /^\/(?:v|embed(?:\/v2)?|player\/v1|share\/video)\/(\d+)/.exec(p);
  if (other) return { id: other[1] };
  const profile = /^\/@([\w.]+)\/?$/.exec(p);
  if (profile) return { handle: profile[1] };
  return {};
}

// Short links (vm.tiktok.com, vt.tiktok.com, tiktok.com/t/...) redirect to the real URL. Only follow
// redirects that stay on tiktok.com.
async function resolve(text: string): Promise<{ id?: string; handle?: string }> {
  const trimmed = text.trim();
  const bareHandle = /^@?([\w.]{1,40})$/.exec(trimmed);
  if (bareHandle && !/^\d+$/.test(bareHandle[1])) return { handle: bareHandle[1] };
  if (ID.test(trimmed)) return { id: trimmed };
  let url: URL;
  try { url = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`); } catch { throw new UserError("That isn't a TikTok link."); }
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== "https:" && url.protocol !== "http:") break;
    const parsed = parseTikTokUrl(url);
    if (parsed.photo) throw new UserError("That's a photo slideshow, so there's no video to play.", 415);
    if (parsed.id) return { id: parsed.id };
    if (parsed.handle) return { handle: parsed.handle };
    if (!parsed.short) break;
    const res = await fetch(url, { redirect: "manual", headers: { "User-Agent": BROWSER_UA }, signal: AbortSignal.timeout(10_000) })
      .catch(() => { throw new UserError("Couldn't reach TikTok to open that short link.", 502); });
    const location = res.headers.get("location");
    if (!location) break;
    url = new URL(location, url);
  }
  if (TIKTOK_HOST.test(url.hostname) && (url.pathname === "/" || url.pathname === "")) throw new UserError("That short link is dead or expired. TikTok sent it to the home page.", 404);
  throw new UserError("That isn't a TikTok video or profile link.");
}

// ---------- Video info ----------

async function videoInfo(id: string): Promise<CachedInfo> {
  const cached = infoCache.get(id);
  // Stream URLs inside the info expire, so downloads always use fresh info.
  if (cached && Date.now() - cached.at < INFO_TTL_MS) return cached;
  const pending = infoInFlight.get(id);
  if (pending) return pending;
  const work = limited(async () => {
    const { code, stdout, stderr } = await runYtDlp(["-J", "--no-playlist", `https://www.tiktok.com/@_/video/${id}`], 60_000);
    if (code !== 0) throw explainTikTok(stderr);
    const info = JSON.parse(stdout) as Info;
    const file = path.join(workDir, `${id}.info.json`);
    await fsp.writeFile(file, stdout);
    const cover = coverOf(info.thumbnails);
    if (cover) remember(coverUrls, id, cover, 5000);
    const entry = { info, video: toVideo(info), file, at: Date.now() };
    infoCache.set(id, entry);
    return entry;
  }).finally(() => infoInFlight.delete(id));
  infoInFlight.set(id, work);
  return work;
}

const hasVideo = (f: Format) => Boolean(f.vcodec && f.vcodec !== "none");
const hasAudio = (f: Format) => Boolean(f.acodec && f.acodec !== "none");
const isH264 = (f: Format) => /^(h264|avc1)/.test(f.vcodec ?? "");
const shortSide = (f: Format) => Math.min(f.width ?? 0, f.height ?? 0) || Math.max(f.width ?? 0, f.height ?? 0);

function pickFormat(info: Info): Format {
  const formats = (info.formats ?? []).filter(f => hasVideo(f) && (!f.protocol || f.protocol === "https"));
  if (!formats.length) throw new UserError("This post is a photo slideshow, so there's no video to play.", 415);
  // "download" is TikTok's watermarked copy, used only if nothing else exists. H.264 beats a higher-resolution
  // H.265 copy because Safari, Firefox and most Chromebooks can't decode TikTok's H.265.
  return [...formats].sort((a, b) =>
    Number(b.format_id !== "download") - Number(a.format_id !== "download") ||
    Number(hasAudio(b)) - Number(hasAudio(a)) ||
    Number(isH264(b)) - Number(isH264(a)) ||
    Math.min(shortSide(b), 1080) - Math.min(shortSide(a), 1080) ||
    (a.tbr ?? 0) - (b.tbr ?? 0))[0];
}

// ---------- Profiles ----------

async function profileDetails(handle: string): Promise<Profile | null> {
  const key = handle.toLowerCase();
  const cached = profileCache.get(key);
  if (cached && Date.now() - cached.at < INFO_TTL_MS) return cached.profile;
  // The public profile page carries the name, avatar and counts that yt-dlp's playlist doesn't. It's only
  // decoration, so any failure just leaves the header plain.
  const profile = await limited(async () => {
    const res = await fetch(`https://www.tiktok.com/@${encodeURIComponent(handle)}`, {
      headers: { "User-Agent": BROWSER_UA, "Accept-Language": "en-US,en;q=0.8" }, signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const match = /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
    if (!match) return null;
    const detail = JSON.parse(match[1])?.__DEFAULT_SCOPE__?.["webapp.user-detail"];
    const user = detail?.userInfo?.user;
    if (!user?.uniqueId) return null;
    const stats = detail.userInfo.stats ?? {};
    const avatar = str(user.avatarMedium) || str(user.avatarThumb) || str(user.avatarLarger);
    if (avatar) remember(avatarUrls, key, avatar, 2000);
    return {
      handle: str(user.uniqueId), name: str(user.nickname), bio: str(user.signature).slice(0, 500),
      verified: Boolean(user.verified), private: Boolean(user.privateAccount),
      followers: num(stats.followerCount), likes: num(stats.heartCount ?? stats.heart), videoCount: num(stats.videoCount), avatar: Boolean(avatar),
    } satisfies Profile;
  }).catch(() => null);
  remember(profileCache, key, { at: Date.now(), profile }, 1000);
  return profile;
}

async function profilePage(handle: string, page: number): Promise<{ videos: Video[]; more: boolean }> {
  const key = `${handle.toLowerCase()}:${page}`;
  const cached = pageCache.get(key);
  if (cached && Date.now() - cached.at < PROFILE_TTL_MS) return cached;
  const pending = pageInFlight.get(key);
  if (pending) return pending;
  const work = limited(async () => {
    const start = page * PAGE_SIZE + 1;
    const { code, stdout, stderr } = await runYtDlp([
      "--flat-playlist", "-J", "--playlist-items", `${start}:${start + PAGE_SIZE - 1}`, `https://www.tiktok.com/@${handle}`,
    ], 90_000);
    if (code !== 0) throw explainTikTok(stderr);
    const entries = (JSON.parse(stdout).entries ?? []) as Array<Record<string, unknown>>;
    const videos: Video[] = [];
    for (const entry of entries) {
      const id = str(entry.id);
      if (!ID.test(id)) continue;
      const thumbs = (entry.thumbnails ?? []) as Thumb[];
      // Photo slideshows have no duration and photomode covers. They have no video to play.
      if (entry.duration == null || thumbs.some(t => t.url?.includes("photomode"))) continue;
      const cover = coverOf(thumbs);
      if (cover) remember(coverUrls, id, cover, 5000);
      videos.push(toVideo(entry));
    }
    const result = { videos, more: entries.length >= PAGE_SIZE };
    remember(pageCache, key, { at: Date.now(), ...result }, 500);
    return result;
  }).finally(() => pageInFlight.delete(key));
  pageInFlight.set(key, work);
  return work;
}

// ---------- Download jobs ----------

function jobView(job: Job) {
  return {
    state: job.state, error: job.error, size: job.state === "ready" ? job.size : job.expected,
    progress: job.state === "ready" ? 1 : job.state === "muxing" ? 0.99 : Math.min(0.98, job.expected ? job.progress / job.expected : 0),
    url: job.state === "ready" ? `/api/tiktok/file/${job.id}` : undefined,
  };
}

function pump() {
  while (active < MAX_ACTIVE_DOWNLOADS && queue.length) {
    const job = queue.shift()!;
    active++;
    download(job).catch(error => {
      job.state = "error";
      job.lastUsed = Date.now();
      job.error = error instanceof UserError ? error.message : "Something broke while preparing this video.";
      if (!(error instanceof UserError)) console.warn("[tiktok] job failed:", error);
    }).finally(() => { active--; pump(); });
  }
}

async function download(job: Job) {
  job.state = "fetching";
  const { file: infoFile } = await videoInfo(job.id);
  const raw = path.join(workDir, `${job.id}.raw.mp4`);
  const out = path.join(workDir, `${job.id}.mp4.tmp`);
  try {
    const { code, stderr } = await runYtDlp([
      "--load-info-json", infoFile, "-f", job.format.format_id, "-o", raw, "--no-part", "--newline", "--quiet", "--progress",
      "--progress-template", "download:WGFA %(progress.downloaded_bytes)s",
    ], 10 * 60_000, line => {
      const match = /^WGFA (\d+)/.exec(line);
      if (match) job.progress = Number(match[1]);
    });
    if (code !== 0) throw explainTikTok(stderr);
    job.state = "muxing";
    // TikTok's files sometimes keep the index at the end. faststart moves it up front so playback starts
    // before the whole blob is decoded.
    const mux = await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", "-i", raw, "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
      "-movflags", "+faststart", "-f", "mp4", out,
    ], 5 * 60_000);
    if (mux.code !== 0) throw new Error(`ffmpeg failed: ${mux.stderr.trim().slice(-500)}`);
    await fsp.rename(out, job.file);
    job.size = (await fsp.stat(job.file)).size;
    job.lastUsed = Date.now();
    job.state = "ready";
  } finally {
    await fsp.rm(raw, { force: true });
    await fsp.rm(out, { force: true });
  }
}

async function prepare(id: string, owner: string) {
  const existing = jobs.get(id);
  if (existing && existing.state !== "error") {
    existing.lastUsed = Date.now();
    return jobView(existing);
  }
  const checkBusy = () => {
    const busy = [...jobs.values()].filter(job => job.owner === owner && (job.state === "queued" || job.state === "fetching" || job.state === "muxing"));
    if (busy.length + (lookingUp.get(owner) ?? 0) >= MAX_JOBS_PER_USER) throw new UserError("You already have a few videos loading. Wait for one to finish.", 429);
  };
  checkBusy();
  // The info lookup takes seconds, so lookups in flight count toward the limit too.
  lookingUp.set(owner, (lookingUp.get(owner) ?? 0) + 1);
  let info: Info;
  try { ({ info } = await videoInfo(id)); }
  finally { lookingUp.set(owner, lookingUp.get(owner)! - 1); if (!lookingUp.get(owner)) lookingUp.delete(owner); }
  const again = jobs.get(id);
  if (again && again.state !== "error") { again.lastUsed = Date.now(); return jobView(again); }
  checkBusy();
  if ((info.duration ?? 0) > MAX_DURATION_S) throw new UserError("Videos longer than 20 minutes aren't supported.", 413);
  const format = pickFormat(info);
  const job: Job = {
    id, owner, state: "queued", format, expected: format.filesize ?? format.filesize_approx ?? 0, progress: 0,
    file: path.join(workDir, `${id}.mp4`), size: 0, lastUsed: Date.now(),
  };
  jobs.set(id, job);
  queue.push(job);
  pump();
  return jobView(job);
}

async function cleanup() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if ((job.state === "ready" || job.state === "error") && now - job.lastUsed > FILE_TTL_MS) {
      jobs.delete(id);
      await fsp.rm(job.file, { force: true });
    }
  }
  const ready = [...jobs.values()].filter(job => job.state === "ready").sort((a, b) => a.lastUsed - b.lastUsed);
  let total = ready.reduce((sum, job) => sum + job.size, 0);
  for (const job of ready) {
    if (total <= DISK_LIMIT_BYTES) break;
    jobs.delete(job.id);
    total -= job.size;
    await fsp.rm(job.file, { force: true });
  }
  for (const [id, entry] of infoCache) {
    if (now - entry.at > INFO_TTL_MS && !jobs.has(id)) { infoCache.delete(id); await fsp.rm(entry.file, { force: true }); }
  }
}

// ---------- HTTP ----------

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof UserError) return reply.code(error.status).send({ error: error.message });
  console.warn("[tiktok]", error);
  return reply.code(500).send({ error: "Something broke on the server." });
}

async function sendFile(req: FastifyRequest, reply: FastifyReply, job: Job) {
  job.lastUsed = Date.now();
  const size = job.size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
  reply.header("Content-Type", "video/mp4").header("Accept-Ranges", "bytes").header("Cache-Control", "private, no-store");
  if (!range || (!range[1] && !range[2])) {
    reply.header("Content-Length", size);
    return reply.send(fs.createReadStream(job.file));
  }
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start >= size || start > end) return reply.code(416).header("Content-Range", `bytes */${size}`).send();
  reply.code(206).header("Content-Range", `bytes ${start}-${end}/${size}`).header("Content-Length", end - start + 1);
  return reply.send(fs.createReadStream(job.file, { start, end }));
}

async function sendImage(reply: FastifyReply, cacheKey: string, url: string | undefined) {
  const hit = imageCache.get(cacheKey);
  if (hit) return reply.header("Content-Type", hit.type).header("Cache-Control", "private, max-age=86400").send(hit.body);
  let host = "";
  try { host = url ? new URL(url).hostname : ""; } catch { /* bad url */ }
  if (!url || !IMAGE_HOSTS.test(host)) return reply.code(404).send();
  const upstream = await fetch(url, { headers: { "User-Agent": BROWSER_UA, Referer: "https://www.tiktok.com/" }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const type = upstream?.headers.get("content-type") ?? "";
  if (!upstream?.ok || !type.startsWith("image/")) return reply.code(404).send();
  const body = Buffer.from(await upstream.arrayBuffer());
  if (body.length < 2 * 1024 ** 2) remember(imageCache, cacheKey, { type, body }, 400);
  return reply.header("Content-Type", type).header("Cache-Control", "private, max-age=86400").send(body);
}

export function registerTikTok(app: FastifyInstance, projectRoot: string) {
  workDir = claimWorkDir(path.join(projectRoot, ".tiktok", "work"));
  setInterval(() => void cleanup().catch(error => console.warn("[tiktok] cleanup failed:", error)), 5 * 60_000).unref();

  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/tiktok/")) return;
    if (!signedInUser(req)) return reply.code(401).header("Cache-Control", "private, no-store").send({ error: "Log in to use TikTok." });
  });

  app.get("/api/tiktok/me", async (req, reply) => reply.header("Cache-Control", "private, no-store").send({ user: signedInUser(req) }));

  app.get("/api/tiktok/resolve", async (req, reply) => {
    const text = String((req.query as Record<string, unknown>).url ?? "").slice(0, 500);
    if (!text.trim()) return reply.code(400).send({ error: "Paste a TikTok link or @username." });
    try { return reply.header("Cache-Control", "private, max-age=3600").send(await resolve(text)); }
    catch (error) { return fail(reply, error); }
  });

  app.get("/api/tiktok/video/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!ID.test(id)) return reply.code(400).send({ error: "That isn't a TikTok video ID." });
    try {
      const { info, video } = await videoInfo(id);
      if (!(info.formats ?? []).some(hasVideo)) throw new UserError("This post is a photo slideshow, so there's no video to play.", 415);
      return reply.header("Cache-Control", "private, max-age=600").send(video);
    } catch (error) { return fail(reply, error); }
  });

  app.get("/api/tiktok/profile/:handle", async (req, reply) => {
    const handle = (req.params as { handle: string }).handle.replace(/^@/, "");
    const page = Math.max(0, Math.min(40, Number((req.query as Record<string, unknown>).page) || 0));
    if (!HANDLE.test(handle)) return reply.code(400).send({ error: "That isn't a TikTok username." });
    try {
      const [details, list] = await Promise.all([
        page === 0 ? profileDetails(handle) : Promise.resolve(null),
        profilePage(handle, page).catch((error: unknown) => error instanceof Error ? error : new Error(String(error))),
      ]);
      if (details?.private && (list instanceof Error || !list.videos.length)) throw new UserError("This account is private.", 403);
      if (list instanceof Error) throw list;
      return reply.header("Cache-Control", "private, max-age=300").send({ handle, profile: details, page, ...list });
    } catch (error) { return fail(reply, error); }
  });

  app.post("/api/tiktok/prepare", async (req, reply) => {
    const id = String(((req.body ?? {}) as Record<string, unknown>).id ?? "");
    if (!ID.test(id)) return reply.code(400).send({ error: "That isn't a TikTok video ID." });
    reply.header("Cache-Control", "private, no-store");
    try { return reply.send(await prepare(id, signedInUser(req)!)); }
    catch (error) { return fail(reply, error); }
  });

  app.get("/api/tiktok/prepare", async (req, reply) => {
    const job = jobs.get(String((req.query as Record<string, unknown>).id ?? ""));
    reply.header("Cache-Control", "private, no-store");
    if (!job) return reply.code(404).send({ error: "That video isn't loading. Start it again." });
    job.lastUsed = Date.now();
    return reply.send(jobView(job));
  });

  app.get("/api/tiktok/file/:id", async (req, reply) => {
    const job = jobs.get((req.params as { id: string }).id);
    if (!job || job.state !== "ready") return reply.code(404).send({ error: "This video expired on the server. Load it again." });
    return sendFile(req, reply, job);
  });

  app.get("/api/tiktok/thumb/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!ID.test(id)) return reply.code(400).send();
    let url = coverUrls.get(id);
    if (!url) url = await videoInfo(id).then(() => coverUrls.get(id)).catch(() => undefined);
    return sendImage(reply, `thumb:${id}`, url);
  });

  app.get("/api/tiktok/avatar/:handle", async (req, reply) => {
    const handle = (req.params as { handle: string }).handle.toLowerCase();
    if (!HANDLE.test(handle)) return reply.code(400).send();
    if (!avatarUrls.has(handle)) await profileDetails(handle);
    return sendImage(reply, `avatar:${handle}`, avatarUrls.get(handle));
  });
}
