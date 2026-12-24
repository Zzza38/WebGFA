// YouTube tool for signed-in users. The server fetches videos with yt-dlp, muxes them into a fragmented MP4
// with ffmpeg, and hands the file to the page once. The page keeps it in the browser's Cache Storage, so a
// replay never touches this server. Files here are short-lived: they are deleted after FILE_TTL_MS unused.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { users } from "./database.js";

const ID = /^[\w-]{11}$/;
const HEIGHTS = [144, 240, 360, 480, 720, 1080];
const MAX_DURATION_S = 3 * 60 * 60;
const MAX_ACTIVE_DOWNLOADS = 2;
const MAX_JOBS_PER_USER = 3;
const MAX_LOOKUPS = 4;
const FILE_TTL_MS = 2 * 60 * 60 * 1000;
const INFO_TTL_MS = 60 * 60 * 1000;
const DISK_LIMIT_BYTES = 4 * 1024 ** 3;
const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000;

interface Format {
  format_id: string; vcodec?: string; acodec?: string; protocol?: string;
  width?: number | null; height?: number | null; tbr?: number | null; abr?: number | null;
  filesize?: number | null; filesize_approx?: number | null; language_preference?: number | null;
}
interface Info {
  id: string; title: string; channel?: string; uploader?: string; duration?: number | null;
  view_count?: number | null; upload_date?: string; description?: string; live_status?: string; formats?: Format[];
}
interface Pick { formats: Format[]; size: number; mime: string; height: number }
interface CachedInfo { info: Info; file: string; at: number }
interface Job {
  key: string; id: string; height: number; owner: string; state: "queued" | "fetching" | "muxing" | "ready" | "error";
  pick: Pick; progress: Map<string, number>; error?: string; file: string; size: number; lastUsed: number;
}
interface SearchResult { id: string; title: string; channel: string; duration: number | null; views: number | null; live: boolean }

let workDir = "";
let binPath = "";
let binaryReady: Promise<string> | null = null;
const infoCache = new Map<string, CachedInfo>();
const infoInFlight = new Map<string, Promise<CachedInfo>>();
const searchCache = new Map<string, { at: number; results: SearchResult[] }>();
const searchInFlight = new Map<string, Promise<SearchResult[]>>();
const jobs = new Map<string, Job>();
const queue: Job[] = [];
let active = 0;

export class UserError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

// ---------- yt-dlp binary ----------

function releaseAsset(): string {
  if (process.platform === "linux" && process.arch === "x64") return "yt-dlp_linux";
  if (process.platform === "linux" && process.arch === "arm64") return "yt-dlp_linux_aarch64";
  if (process.platform === "darwin") return "yt-dlp_macos";
  if (process.platform === "win32") return "yt-dlp.exe";
  return "yt-dlp"; // Python zipapp, needs python3 on PATH
}

export function ytDlp(): Promise<string> {
  if (process.env.WEBGFA_YTDLP) return Promise.resolve(process.env.WEBGFA_YTDLP);
  binaryReady ??= (async () => {
    if (fs.existsSync(binPath)) return binPath;
    await fsp.mkdir(path.dirname(binPath), { recursive: true });
    const res = await fetch(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${releaseAsset()}`);
    if (!res.ok) throw new Error(`yt-dlp download failed: HTTP ${res.status}`);
    const tmp = `${binPath}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, Buffer.from(await res.arrayBuffer()), { mode: 0o755 });
    await fsp.rename(tmp, binPath);
    console.log("[youtube] downloaded yt-dlp");
    return binPath;
  })().catch(error => { binaryReady = null; throw error; });
  return binaryReady;
}

// yt-dlp's Linux release is a parent that starts the real worker, so a timeout has to stop the whole process group.
// Killing only the parent leaves the worker running with our pipes open, and run() would wait for it.
const running = new Set<ChildProcess>();
function killTree(child: ChildProcess) {
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}
process.on("exit", () => running.forEach(killTree));

export function run(cmd: string, args: string[], timeoutMs: number, onLine?: (line: string) => void) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    running.add(child);
    const out: Buffer[] = [];
    let err = "";
    let partial = "";
    const timer = setTimeout(() => killTree(child), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (!onLine) return void out.push(chunk);
      partial += chunk.toString("utf8");
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      lines.forEach(onLine);
    });
    child.stderr.on("data", (chunk: Buffer) => { err = (err + chunk.toString("utf8")).slice(-8000); });
    child.on("error", error => { clearTimeout(timer); running.delete(child); reject(error); });
    child.on("close", code => { clearTimeout(timer); running.delete(child); resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: err }); });
  });
}

export async function runYtDlp(args: string[], timeoutMs: number, onLine?: (line: string) => void) {
  const bin = await ytDlp();
  return run(bin, ["--ignore-config", "--no-warnings", "--js-runtimes", `node:${process.execPath}`, ...args], timeoutMs, onLine);
}

// Every search and video lookup starts its own yt-dlp, and one video lookup can take over 400 MB. So a few run at once
// and the rest wait. People take turns, so someone with many waiting doesn't hold up everyone else.
let lookups = 0;
const waitingLookups = new Map<string, Array<() => void>>();
export async function lookup(owner: string, args: string[], timeoutMs: number) {
  if (lookups < MAX_LOOKUPS) lookups++;
  else await new Promise<void>(resolve => {
    const line = waitingLookups.get(owner);
    if (line) line.push(resolve);
    else waitingLookups.set(owner, [resolve]);
  });
  try {
    return await runYtDlp(args, timeoutMs);
  } finally {
    // The next one in line takes over this place.
    const next = waitingLookups.entries().next().value;
    if (next) {
      const [user, line] = next;
      line.shift()!();
      waitingLookups.delete(user);
      if (line.length) waitingLookups.set(user, line);
    } else lookups--;
  }
}

// yt-dlp's errors are long; the page only needs to know why a video won't play.
export function explain(stderr: string): UserError {
  // YouTube writes "you’re" with a curly apostrophe.
  const text = stderr.toLowerCase().replace(/’/g, "'");
  if (text.includes("confirm your age") || text.includes("age-restricted")) return new UserError("This video is age-restricted, so it can't be played here.", 403);
  if (text.includes("private video")) return new UserError("This video is private.", 403);
  if (text.includes("members-only") || text.includes("join this channel")) return new UserError("This video is for channel members only.", 403);
  if (text.includes("available in your country")) return new UserError("This video is blocked in the server's country.", 403);
  // Before the unavailable check, because YouTube also starts this one with "Video unavailable".
  if (text.includes("confirm you're not a bot") || text.includes("http error 429") || text.includes("rate-limited")) return new UserError("YouTube is rate-limiting the server. Try again in a few minutes.", 503);
  if (/video (is )?unavailable|has been removed/.test(text)) return new UserError("This video is unavailable.", 404);
  if (text.includes("premieres in") || text.includes("live event will begin")) return new UserError("This video hasn't premiered yet.", 409);
  console.warn("[youtube] yt-dlp failed:", stderr.trim().split("\n").slice(-3).join(" | "));
  return new UserError("YouTube wouldn't give the server this video. Try again in a bit.", 502);
}

// ---------- Search and video info ----------

async function search(query: string, owner: string): Promise<SearchResult[]> {
  const key = query.toLowerCase();
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < 15 * 60 * 1000) return cached.results;
  const pending = searchInFlight.get(key);
  if (pending) return pending;
  const work = findVideos(query, key, owner).finally(() => searchInFlight.delete(key));
  searchInFlight.set(key, work);
  return work;
}

async function findVideos(query: string, key: string, owner: string): Promise<SearchResult[]> {
  const { code, stdout, stderr } = await lookup(owner, ["--flat-playlist", "-J", `ytsearch30:${query}`], 45_000);
  if (code !== 0) throw explain(stderr);
  const entries = (JSON.parse(stdout).entries ?? []) as Array<Record<string, unknown>>;
  const results = entries
    .filter(entry => entry.ie_key === "Youtube" && typeof entry.id === "string" && ID.test(entry.id))
    .map(entry => ({
      id: entry.id as string,
      title: String(entry.title ?? "Untitled"),
      channel: String(entry.channel ?? entry.uploader ?? ""),
      duration: typeof entry.duration === "number" ? entry.duration : null,
      views: typeof entry.view_count === "number" ? entry.view_count : null,
      live: entry.live_status === "is_live" || entry.live_status === "is_upcoming",
    }));
  searchCache.set(key, { at: Date.now(), results });
  if (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value!);
  return results;
}

async function videoInfo(id: string, owner: string): Promise<CachedInfo> {
  const cached = infoCache.get(id);
  if (cached && Date.now() - cached.at < INFO_TTL_MS) return cached;
  const pending = infoInFlight.get(id);
  if (pending) return pending;
  const work = (async () => {
    const { code, stdout, stderr } = await lookup(owner, ["-J", "--no-playlist", `https://www.youtube.com/watch?v=${id}`], 60_000);
    if (code !== 0) throw explain(stderr);
    const info = trimInfo(JSON.parse(stdout) as Info);
    const file = path.join(workDir, `${id}.info.json`);
    await fsp.writeFile(file, stdout);
    const entry = { info, file, at: Date.now() };
    infoCache.set(id, entry);
    return entry;
  })().finally(() => infoInFlight.delete(id));
  infoInFlight.set(id, work);
  return work;
}

// Most of what yt-dlp says about a video is caption lists nothing here reads, so only the fields in Info and Format stay
// in memory. The download step reads the rest from the saved file.
function trimInfo({ id, title, channel, uploader, duration, view_count, upload_date, description, live_status, formats }: Info): Info {
  return {
    id, title, channel, uploader, duration, view_count, upload_date, description: description?.slice(0, 5000), live_status,
    formats: formats?.map(({ format_id, vcodec, acodec, protocol, width, height, tbr, abr, filesize, filesize_approx, language_preference }) =>
      ({ format_id, vcodec, acodec, protocol, width, height, tbr, abr, filesize, filesize_approx, language_preference })),
  };
}

const isVideo = (f: Format) => Boolean(f.vcodec && f.vcodec !== "none");
const isAudio = (f: Format) => Boolean(f.acodec && f.acodec !== "none");
const shortSide = (f: Format) => Math.min(f.width ?? Infinity, f.height ?? Infinity);
const usable = (f: Format) => !f.protocol || f.protocol === "https";
const sizeOf = (f: Format, duration: number) => f.filesize ?? f.filesize_approx ?? Math.round((f.tbr ?? 0) * duration * 125);
// Safari and older Chromebooks only reliably decode H.264, so it wins at equal resolution.
const codecRank = (f: Format) => f.vcodec?.startsWith("avc1") ? 3 : f.vcodec?.startsWith("vp09") || f.vcodec?.startsWith("vp9") ? 2 : 1;

function qualities(info: Info): number[] {
  const sides = new Set((info.formats ?? []).filter(f => isVideo(f) && usable(f)).map(shortSide));
  return HEIGHTS.filter(h => [...sides].some(side => side <= h && side > (HEIGHTS[HEIGHTS.indexOf(h) - 1] ?? 0)));
}

function pickFormats(info: Info, target: number): Pick {
  const formats = (info.formats ?? []).filter(usable);
  const duration = info.duration ?? 0;
  const byPreference = (a: Format, b: Format) =>
    shortSide(b) - shortSide(a) || codecRank(b) - codecRank(a) || (b.tbr ?? 0) - (a.tbr ?? 0);
  const video = formats.filter(f => isVideo(f) && !isAudio(f) && shortSide(f) <= target).sort(byPreference)[0];
  // The original-language track first, then non-DRC AAC (MP4-friendly), then bitrate.
  const audio = formats.filter(f => isAudio(f) && !isVideo(f)).sort((a, b) =>
    (b.language_preference ?? 0) - (a.language_preference ?? 0) ||
    Number(a.format_id.includes("drc")) - Number(b.format_id.includes("drc")) ||
    Number(Boolean(b.acodec?.startsWith("mp4a"))) - Number(Boolean(a.acodec?.startsWith("mp4a"))) ||
    (b.abr ?? 0) - (a.abr ?? 0))[0];
  const chosen = video && audio ? [video, audio]
    : formats.filter(f => isVideo(f) && isAudio(f) && shortSide(f) <= target).sort(byPreference).slice(0, 1);
  if (!chosen.length) throw new UserError("No playable format at that quality.", 404);
  const codecs = chosen.flatMap(f => [isVideo(f) ? f.vcodec : null, isAudio(f) ? f.acodec : null]).filter(Boolean);
  return {
    formats: chosen,
    size: chosen.reduce((sum, f) => sum + sizeOf(f, duration), 0),
    mime: `video/mp4; codecs="${codecs.join(", ")}"`,
    height: shortSide(chosen[0]),
  };
}

// ---------- Download jobs ----------

function jobView(job: Job) {
  const done = [...job.progress.values()].reduce((sum, n) => sum + n, 0);
  return {
    state: job.state, error: job.error, mime: job.pick.mime, height: job.pick.height,
    size: job.state === "ready" ? job.size : job.pick.size,
    progress: job.state === "ready" ? 1 : job.state === "muxing" ? 0.99 : Math.min(0.98, job.pick.size ? done / job.pick.size : 0),
    url: job.state === "ready" ? `/api/youtube/file/${job.key}` : undefined,
  };
}

function pump() {
  while (active < MAX_ACTIVE_DOWNLOADS && queue.length) {
    const job = queue.shift()!;
    active++;
    download(job).catch(error => {
      job.state = "error";
      job.error = error instanceof UserError ? error.message : "Something broke while preparing this video.";
      if (!(error instanceof UserError)) console.warn("[youtube] job failed:", error);
    }).finally(() => { active--; pump(); });
  }
}

async function download(job: Job) {
  job.state = "fetching";
  // Stream URLs inside the saved info expire after a few hours, so the info must be fresh.
  const { file: infoFile } = await videoInfo(job.id, job.owner);
  const parts = path.join(workDir, `${job.key}.part`);
  await fsp.rm(parts, { recursive: true, force: true });
  await fsp.mkdir(parts, { recursive: true });
  try {
    const { code, stderr } = await runYtDlp([
      "--load-info-json", infoFile, "-f", job.pick.formats.map(f => f.format_id).join(","),
      "-o", path.join(parts, "%(format_id)s.%(ext)s"), "--no-part", "--newline", "--quiet", "--progress",
      "--progress-template", "download:WGFA %(info.format_id)s %(progress.downloaded_bytes)s",
    ], 30 * 60_000, line => {
      const match = /^WGFA (\S+) (\d+)/.exec(line);
      if (match) job.progress.set(match[1], Number(match[2]));
    });
    if (code !== 0) throw explain(stderr);
    const files = await fsp.readdir(parts);
    const inputs = job.pick.formats.map(f => {
      const name = files.find(file => file.startsWith(`${f.format_id}.`));
      if (!name) throw new Error(`format ${f.format_id} missing after download`);
      return path.join(parts, name);
    });
    job.state = "muxing";
    const out = path.join(workDir, `${job.key}.mp4.tmp`);
    // Fragmented MP4 lets the page start playing while the file is still arriving. global_sidx keeps
    // seeking cheap once the whole file sits in the browser.
    const maps = inputs.length === 2 ? ["-map", "0:v:0", "-map", "1:a:0"] : ["-map", "0"];
    const mux = await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", ...inputs.flatMap(input => ["-i", input]), ...maps, "-c", "copy",
      "-movflags", "+frag_keyframe+empty_moov+default_base_moof+global_sidx", "-f", "mp4", out,
    ], 10 * 60_000);
    if (mux.code !== 0) throw new Error(`ffmpeg failed: ${mux.stderr.trim().slice(-500)}`);
    await fsp.rename(out, job.file);
    job.size = (await fsp.stat(job.file)).size;
    job.lastUsed = Date.now();
    job.state = "ready";
  } finally {
    await fsp.rm(parts, { recursive: true, force: true });
  }
}

// The job already running or finished for this video, or undefined when this user may start one.
function currentJob(key: string, owner: string) {
  const existing = jobs.get(key);
  if (existing && existing.state !== "error") {
    existing.lastUsed = Date.now();
    return existing;
  }
  const busy = [...jobs.values()].filter(job => job.owner === owner && (job.state === "queued" || job.state === "fetching" || job.state === "muxing"));
  if (busy.length >= MAX_JOBS_PER_USER) throw new UserError("You already have a few videos loading. Wait for one to finish.", 429);
}

async function prepare(id: string, height: number, owner: string) {
  const key = `${id}-${height}`;
  let existing = currentJob(key, owner);
  if (existing) return jobView(existing);
  const { info } = await videoInfo(id, owner);
  // Look again: other requests ran during that wait. Nothing below waits, so only one of them starts the download.
  existing = currentJob(key, owner);
  if (existing) return jobView(existing);
  if (info.live_status === "is_live" || info.live_status === "is_upcoming") throw new UserError("Live streams can't be saved.", 409);
  if ((info.duration ?? 0) > MAX_DURATION_S) throw new UserError("Videos longer than 3 hours aren't supported.", 413);
  const job: Job = {
    key, id, height, owner, state: "queued", pick: pickFormats(info, height), progress: new Map(),
    file: path.join(workDir, `${key}.mp4`), size: 0, lastUsed: Date.now(),
  };
  jobs.set(key, job);
  queue.push(job);
  pump();
  return jobView(job);
}

async function cleanup() {
  const now = Date.now();
  for (const [key, job] of jobs) {
    if ((job.state === "ready" || job.state === "error") && now - job.lastUsed > FILE_TTL_MS) {
      jobs.delete(key);
      await fsp.rm(job.file, { force: true });
    }
  }
  const ready = [...jobs.values()].filter(job => job.state === "ready").sort((a, b) => a.lastUsed - b.lastUsed);
  let total = ready.reduce((sum, job) => sum + job.size, 0);
  for (const job of ready) {
    if (total <= DISK_LIMIT_BYTES) break;
    jobs.delete(job.key);
    total -= job.size;
    await fsp.rm(job.file, { force: true });
  }
  for (const [id, entry] of infoCache) {
    if (now - entry.at > INFO_TTL_MS * 3) { infoCache.delete(id); await fsp.rm(entry.file, { force: true }); }
  }
}

// ---------- HTTP ----------

export function signedInUser(req: FastifyRequest): string | undefined {
  const session = req.cookies.uid;
  if (!session || session.startsWith("GUEST-ACCOUNT-")) return undefined;
  const user = users.getBySessionId(session);
  return user && user.username !== "guest" ? user.username : undefined;
}

function fail(reply: FastifyReply, error: unknown) {
  // The route may have set a max-age already. A browser that kept the error would show it again without asking.
  reply.header("Cache-Control", "private, no-store");
  if (error instanceof UserError) return reply.code(error.status).send({ error: error.message });
  console.warn("[youtube]", error);
  return reply.code(500).send({ error: "Something broke on the server." });
}

function parseHeight(value: unknown): number | null {
  const height = Number(value);
  return HEIGHTS.includes(height) ? height : null;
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
  let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  let end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start >= size || start > end) return reply.code(416).header("Content-Range", `bytes */${size}`).send();
  reply.code(206).header("Content-Range", `bytes ${start}-${end}/${size}`).header("Content-Length", end - start + 1);
  return reply.send(fs.createReadStream(job.file, { start, end }));
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

// Gives this process its own folder under root. Jobs live in memory, so a folder whose process has exited
// can never be served again and gets deleted. Folders of processes still running (a second instance, a test
// server) are left alone.
function claimWorkDir(root: string): string {
  fs.mkdirSync(root, { recursive: true });
  for (const name of fs.readdirSync(root)) {
    const pid = Number(name);
    if (pid === process.pid || (Number.isInteger(pid) && pid > 0 && processAlive(pid))) continue;
    fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
  const dir = path.join(root, String(process.pid));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function registerYouTube(app: FastifyInstance, projectRoot: string) {
  workDir = claimWorkDir(path.join(projectRoot, ".youtube", "work"));
  binPath = path.join(projectRoot, ".youtube", "bin", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");

  ytDlp().then(bin => {
    const update = () => run(bin, ["-U"], 120_000).then(result => {
      const line = result.stdout.trim().split("\n").pop();
      if (line) console.log(`[youtube] ${line}`);
    }).catch(() => {});
    if (!process.env.WEBGFA_YTDLP) { update(); setInterval(update, UPDATE_EVERY_MS).unref(); }
  }).catch(error => console.warn("[youtube] yt-dlp is unavailable:", error.message));
  setInterval(() => void cleanup().catch(error => console.warn("[youtube] cleanup failed:", error)), 10 * 60_000).unref();

  app.addHook("onRequest", async (req, reply) => {
    // The matched route, not req.url: the router also accepts /api/youtub%65/.
    if (!req.routeOptions.url?.startsWith("/api/youtube/")) return;
    if (!signedInUser(req)) return reply.code(401).header("Cache-Control", "private, no-store").send({ error: "Log in to use YouTube." });
  });

  app.get("/api/youtube/me", async (req, reply) => reply.header("Cache-Control", "private, no-store").send({ user: signedInUser(req) }));

  app.get("/api/youtube/search", async (req, reply) => {
    const query = String((req.query as Record<string, unknown>).q ?? "").trim().slice(0, 200);
    if (!query) return reply.code(400).send({ error: "Type something to search for." });
    try { return reply.header("Cache-Control", "private, max-age=600").send({ results: await search(query, signedInUser(req)!) }); }
    catch (error) { return fail(reply, error); }
  });

  app.get("/api/youtube/video/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!ID.test(id)) return reply.code(400).send({ error: "That isn't a YouTube video ID." });
    try {
      const { info } = await videoInfo(id, signedInUser(req)!);
      return reply.header("Cache-Control", "private, max-age=600").send({
        id, title: info.title, channel: info.channel ?? info.uploader ?? "", duration: info.duration ?? null,
        views: info.view_count ?? null, uploaded: info.upload_date ?? null, description: info.description ?? "",
        live: info.live_status === "is_live" || info.live_status === "is_upcoming", qualities: qualities(info),
        sizes: Object.fromEntries(qualities(info).map(h => [h, pickFormats(info, h).size])),
      });
    } catch (error) { return fail(reply, error); }
  });

  app.post("/api/youtube/prepare", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const id = String(body.id ?? "");
    const height = parseHeight(body.quality);
    if (!ID.test(id) || !height) return reply.code(400).send({ error: "Bad video or quality." });
    reply.header("Cache-Control", "private, no-store");
    try { return reply.send(await prepare(id, height, signedInUser(req)!)); }
    catch (error) { return fail(reply, error); }
  });

  app.get("/api/youtube/prepare", async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const job = jobs.get(`${query.id}-${parseHeight(query.quality)}`);
    reply.header("Cache-Control", "private, no-store");
    if (!job) return reply.code(404).send({ error: "That video isn't loading. Start it again." });
    job.lastUsed = Date.now();
    return reply.send(jobView(job));
  });

  app.get("/api/youtube/file/:key", async (req, reply) => {
    const job = jobs.get((req.params as { key: string }).key);
    if (!job || job.state !== "ready") return reply.code(404).send({ error: "This video expired on the server. Load it again." });
    return sendFile(req, reply, job);
  });

  app.get("/api/youtube/thumb/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!ID.test(id)) return reply.code(400).send();
    const upstream = await fetch(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`).catch(() => null);
    if (!upstream?.ok) return reply.code(404).send();
    return reply.header("Content-Type", "image/jpeg").header("Cache-Control", "private, max-age=86400")
      .send(Buffer.from(await upstream.arrayBuffer()));
  });
}
