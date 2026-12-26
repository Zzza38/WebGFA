// Music tool for signed-in users. Spotify only supplies metadata (names, artists, durations, cover art): its
// audio is DRM-protected, so the server never touches it. Each track is matched to an official upload on
// YouTube Music, fetched once as AAC with yt-dlp, and handed to the page, which keeps it in Cache Storage.
//
// Metadata comes from Spotify's public embed pages (open.spotify.com/embed/...), which need no account and
// list up to 100 tracks. Setting SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET (an app from
// developer.spotify.com, whose owner needs Premium) switches search to Spotify's Web API and lets long playlists
// load in full. Without them, search runs against YouTube Music.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { explain, lookup, run, runYtDlp, signedInUser, UserError, ytDlp } from "./youtube.js";

const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;
const VIDEO_ID = /^[\w-]{11}$/;
const KINDS = ["track", "album", "playlist", "artist"] as const;
type Kind = typeof KINDS[number];

// Most of a download is YouTube's forced wait (about 14 s) before the audio link works, not bandwidth or CPU,
// so several can run at once. Kept modest so YouTube doesn't flag the server as a bot.
const MAX_ACTIVE_DOWNLOADS = 6;
const MAX_JOBS_PER_USER = 4;
const MAX_MATCHES_PER_USER = 3;
const MAX_MATCHES_TOTAL = 6;
const MAX_DURATION_S = 60 * 60;
const MAX_COLLECTION_TRACKS = 1000;
const FILE_TTL_MS = 2 * 60 * 60 * 1000;
const DISK_LIMIT_BYTES = 2 * 1024 ** 3;
const META_TTL_MS = 30 * 60 * 1000;
const MATCH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_MATCHES_SAVED = 20_000;
const DEAD_VIDEO_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DEAD_VIDEOS = 5000;
const MAX_TRACK_META = 50_000;
const ART_HOSTS = ["i.scdn.co", "mosaic.scdn.co", "image-cdn-ak.spotifycdn.com", "image-cdn-fa.spotifycdn.com", "i.ytimg.com"];
const ART_HOST_SUFFIXES = [".spotifycdn.com", ".scdn.co", ".googleusercontent.com", ".ggpht.com"];
const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
// YouTube Music's own web client sends these; the "songs" filter keeps results to official audio uploads.
const YTM_CLIENT = { clientName: "WEB_REMIX", clientVersion: "1.20241127.01.00", hl: "en", gl: "US" };
const YTM_SONGS = "EgWKAQIIAWoQEAMQBBAJEAoQBRAREBAQFQ%3D%3D";

export interface Track {
  key: string;              // "sp:<spotify id>" or "yt:<video id>"
  spotifyId?: string;
  videoId?: string;
  title: string;
  artists: string[];
  album?: string;
  duration: number | null;  // seconds
  art?: string;             // a same-origin /api/spotify/art URL
  explicit?: boolean;
}
interface Collection { type: Kind; id: string; name: string; subtitle: string; art?: string; tracks: Track[]; total: number; truncated: boolean }
interface Job {
  videoId: string; owner: string; state: "queued" | "fetching" | "converting" | "ready" | "error";
  error?: string; file: string; size: number; downloaded: number; expected: number; lastUsed: number;
}
// v2: scoring that rejects weak matches without the artist. v3: and other songs by the same artist.
// Older matches are redone on next play.
const MATCH_VERSION = 3;
interface Match { videoId: string; at: number; v?: number }

let workDir = "";
let audioDir = "";
let matchFile = "";
const jobs = new Map<string, Job>();
const queue: Job[] = [];
let active = 0;
const matches = new Map<string, Match>();
// Videos YouTube wouldn't give the server (removed, private, blocked here), and when. Its search may still list them.
const deadVideos = new Map<string, number>();
const matchInFlight = new Map<string, Promise<string>>();
const matchingBy = new Map<string, number>();
let matchingTotal = 0;
const trackMeta = new Map<string, Track>();
const collectionCache = new Map<string, { at: number; value: Collection }>();
const searchCache = new Map<string, { at: number; value: { source: string; tracks: Track[] } }>();
const trackArt = new Map<string, string>();
let matchesDirty = false;

// ---------- Small helpers ----------

const artUrl = (url: string | undefined) => url ? `/api/spotify/art?u=${encodeURIComponent(url)}` : undefined;
const trackArtUrl = (id: string) => `/api/spotify/art/track/${id}`;

function allowedArt(raw: string): URL | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  return ART_HOSTS.includes(host) || ART_HOST_SUFFIXES.some(suffix => host.endsWith(suffix)) ? url : null;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as K);
}

function rememberTrack(track: Track) {
  if (track.spotifyId) remember(trackMeta, track.spotifyId, track, MAX_TRACK_META);
}

function splitArtists(text: unknown): string[] {
  return String(text ?? "").split(",").map(name => name.replace(/ /g, " ").trim()).filter(Boolean);
}

function parseClock(text: string): number | null {
  if (!/^\d+(:\d{1,2}){1,2}$/.test(text)) return null;
  return text.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}

async function fetchText(url: string, timeoutMs = 15_000) {
  const res = await fetch(url, { headers: { "User-Agent": BROWSER_UA, "Accept-Language": "en" }, signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, text: res.ok ? await res.text() : "" };
}

// ---------- Spotify metadata: public embed pages ----------

interface EmbedTrack { uri?: string; title?: string; subtitle?: string; duration?: number; isExplicit?: boolean; isPlayable?: boolean }
interface EmbedEntity {
  type?: string; id?: string; name?: string; title?: string; subtitle?: string; duration?: number; isExplicit?: boolean;
  artists?: Array<{ name?: string }>; authors?: Array<{ name?: string }>; trackList?: EmbedTrack[];
  coverArt?: { sources?: Array<{ url?: string; width?: number | null }> };
  visualIdentity?: { image?: Array<{ url?: string; maxWidth?: number }> };
}

function biggest(images: Array<{ url?: string; maxWidth?: number; width?: number | null }> | undefined, under = 640) {
  const usable = (images ?? []).filter(image => image.url);
  const size = (image: typeof usable[number]) => image.maxWidth ?? image.width ?? 300;
  return usable.filter(image => size(image) <= under).sort((a, b) => size(b) - size(a))[0]?.url ?? usable[0]?.url;
}

async function embedEntity(kind: Kind, id: string): Promise<EmbedEntity> {
  const { status, text } = await fetchText(`https://open.spotify.com/embed/${kind}/${id}`);
  if (status === 404) throw new UserError(`Spotify doesn't have that ${kind}, or it's private.`, 404);
  if (status !== 200) throw new UserError("Spotify didn't answer. Try again in a bit.", 502);
  const json = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(text)?.[1];
  const entity = json ? (JSON.parse(json) as { props?: { pageProps?: { state?: { data?: { entity?: EmbedEntity } } } } })
    .props?.pageProps?.state?.data?.entity : undefined;
  if (!entity) throw new UserError(`Spotify doesn't have that ${kind}, or it's private.`, 404);
  return entity;
}

async function embedCollection(kind: Kind, id: string): Promise<Collection> {
  const entity = await embedEntity(kind, id);
  const cover = biggest(entity.visualIdentity?.image) ?? biggest(entity.coverArt?.sources);
  if (kind === "track") {
    const track: Track = {
      key: `sp:${id}`, spotifyId: id, title: entity.name ?? entity.title ?? "Untitled",
      artists: (entity.artists ?? []).map(a => a.name ?? "").filter(Boolean),
      duration: entity.duration ? Math.round(entity.duration / 1000) : null, art: artUrl(cover), explicit: entity.isExplicit,
    };
    if (cover) remember(trackArt, id, cover, MAX_TRACK_META);
    return { type: kind, id, name: track.title, subtitle: track.artists.join(", "), art: track.art, tracks: [track], total: 1, truncated: false };
  }
  const tracks = (entity.trackList ?? []).flatMap((item): Track[] => {
    const trackId = /^spotify:track:([A-Za-z0-9]{22})$/.exec(item.uri ?? "")?.[1];
    if (!trackId) return []; // podcast episodes and local files
    return [{
      key: `sp:${trackId}`, spotifyId: trackId, title: item.title ?? "Untitled", artists: splitArtists(item.subtitle),
      album: kind === "album" ? entity.name : undefined,
      duration: item.duration ? Math.round(item.duration / 1000) : null, explicit: item.isExplicit,
      // Albums share one cover. Playlist rows look their own cover up lazily.
      art: kind === "album" && cover ? artUrl(cover) : trackArtUrl(trackId),
    }];
  });
  if (kind === "album" && cover) for (const track of tracks) remember(trackArt, track.spotifyId!, cover, MAX_TRACK_META);
  const owner = (entity.authors ?? []).map(a => a.name).filter(Boolean).join(", ");
  return {
    type: kind, id, name: entity.name ?? entity.title ?? "Untitled",
    subtitle: kind === "artist" ? "Top tracks" : entity.subtitle || owner, art: artUrl(cover), tracks,
    total: tracks.length, truncated: kind !== "artist" && (entity.trackList?.length ?? 0) >= 100,
  };
}

// ---------- Spotify metadata: optional Web API ----------

let apiToken: { value: string; expires: number } | null = null;

const hasCredentials = () => Boolean(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET);

async function spotifyApi<T>(pathname: string): Promise<T> {
  if (!apiToken || Date.now() > apiToken.expires) {
    const basic = Buffer.from(`${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`).toString("base64");
    const res = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST", body: "grant_type=client_credentials", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
    });
    if (!res.ok) throw new Error(`Spotify token request failed: HTTP ${res.status}`);
    const body = await res.json() as { access_token: string; expires_in: number };
    apiToken = { value: body.access_token, expires: Date.now() + (body.expires_in - 60) * 1000 };
  }
  const res = await fetch(`https://api.spotify.com/v1${pathname}`, {
    headers: { Authorization: `Bearer ${apiToken.value}` }, signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401) apiToken = null;
  if (!res.ok) throw new Error(`Spotify API ${pathname.split("?")[0]} failed: HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

interface ApiImage { url: string; width?: number | null }
interface ApiTrack {
  id: string | null; name: string; duration_ms: number; explicit?: boolean; type?: string; is_local?: boolean;
  artists: Array<{ name: string }>; album?: { name: string; images?: ApiImage[] };
}
interface Page<T> { items: T[]; next: string | null; total: number }

function apiTrack(item: ApiTrack | null | undefined, album?: { name: string; cover?: string }): Track | null {
  if (!item?.id || item.is_local || (item.type && item.type !== "track")) return null;
  const cover = album?.cover ?? biggest(item.album?.images?.map(i => ({ url: i.url, width: i.width })));
  if (cover) remember(trackArt, item.id, cover, MAX_TRACK_META);
  return {
    key: `sp:${item.id}`, spotifyId: item.id, title: item.name, artists: item.artists.map(a => a.name),
    album: album?.name ?? item.album?.name, duration: Math.round(item.duration_ms / 1000), art: artUrl(cover), explicit: item.explicit,
  };
}

async function apiPages<T>(first: string, initial?: Page<T>): Promise<{ items: T[]; total: number }> {
  let page = initial ?? await spotifyApi<Page<T>>(first);
  const items = [...page.items];
  while (page.next && items.length < MAX_COLLECTION_TRACKS) {
    page = await spotifyApi<Page<T>>(page.next.replace("https://api.spotify.com/v1", ""));
    items.push(...page.items);
  }
  return { items: items.slice(0, MAX_COLLECTION_TRACKS), total: page.total };
}

async function apiCollection(kind: Kind, id: string): Promise<Collection | null> {
  if (kind === "playlist") {
    const meta = await spotifyApi<{ name: string; owner?: { display_name?: string }; images?: ApiImage[] }>(
      `/playlists/${id}?fields=name,owner(display_name),images`);
    const { items, total } = await apiPages<{ item: ApiTrack | null }>(`/playlists/${id}/items?limit=100`);
    const tracks = items.map(entry => apiTrack(entry.item)).filter((t): t is Track => Boolean(t));
    const cover = biggest(meta.images?.map(i => ({ url: i.url, width: i.width })));
    return { type: kind, id, name: meta.name, subtitle: meta.owner?.display_name ?? "", art: artUrl(cover), tracks, total, truncated: total > tracks.length };
  }
  if (kind === "album") {
    const meta = await spotifyApi<{ name: string; artists: Array<{ name: string }>; images?: ApiImage[]; tracks: Page<ApiTrack> }>(`/albums/${id}`);
    const cover = biggest(meta.images?.map(i => ({ url: i.url, width: i.width })));
    const { items, total } = await apiPages<ApiTrack>("", meta.tracks);
    const tracks = items.map(item => apiTrack(item, { name: meta.name, cover })).filter((t): t is Track => Boolean(t));
    return { type: kind, id, name: meta.name, subtitle: meta.artists.map(a => a.name).join(", "), art: artUrl(cover), tracks, total, truncated: false };
  }
  return null; // tracks and artists load fine from the embed pages
}

async function collection(kind: Kind, id: string): Promise<Collection> {
  const key = `${kind}:${id}`;
  const cached = collectionCache.get(key);
  if (cached && Date.now() - cached.at < META_TTL_MS) return cached.value;
  let value: Collection | null = null;
  if (hasCredentials()) {
    // Spotify hides its own editorial playlists from new API apps, so the embed page stays the fallback.
    value = await apiCollection(kind, id).catch(error => { console.warn("[spotify]", error.message); return null; });
  }
  value ??= await embedCollection(kind, id);
  value.tracks.forEach(rememberTrack);
  remember(collectionCache, key, { at: Date.now(), value }, 200);
  return value;
}

async function spotifyTrack(id: string): Promise<Track> {
  const known = trackMeta.get(id);
  if (known) return known;
  const { tracks } = await collection("track", id);
  if (!tracks[0]) throw new UserError("Spotify doesn't have that track.", 404);
  return tracks[0];
}

// Accepts open.spotify.com links (with or without /intl-xx/), spotify: URIs, and spotify.link short links.
async function parseLink(raw: string): Promise<{ kind: Kind; id: string } | null> {
  const text = raw.trim();
  const uri = /^spotify:(track|album|playlist|artist):([A-Za-z0-9]{22})$/.exec(text);
  if (uri) return { kind: uri[1] as Kind, id: uri[2] };
  let url: URL;
  try { url = new URL(text.includes("://") ? text : `https://${text}`); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (host === "spotify.link" || host === "spotify.app.link") {
    if (url.protocol !== "https:" || url.port) return null;
    const res = await fetch(url, { redirect: "manual", headers: { "User-Agent": BROWSER_UA }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
    const next = res?.headers.get("location");
    if (next) return parseLink(next);
    // Some short links answer with an HTML page that carries the real link.
    const body = res?.ok ? await res.text() : "";
    const found = /https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:track|album|playlist|artist)\/[A-Za-z0-9]{22}/.exec(body)?.[0];
    return found ? parseLink(found) : null;
  }
  if (host !== "open.spotify.com" && host !== "play.spotify.com") return null;
  const match = /^\/(?:intl-[a-z-]+\/)?(?:embed\/)?(track|album|playlist|artist)\/([A-Za-z0-9]{22})/.exec(url.pathname);
  return match ? { kind: match[1] as Kind, id: match[2] } : null;
}

// ---------- YouTube Music ----------

interface YtmSong { videoId: string; title: string; artists: string[]; album?: string; duration: number | null; thumb?: string; official: boolean }

type Json = Record<string, unknown>;
function* findKey(node: unknown, key: string): Generator<Json> {
  if (Array.isArray(node)) for (const child of node) yield* findKey(child, key);
  else if (node && typeof node === "object") {
    const obj = node as Json;
    if (key in obj) yield obj[key] as Json;
    for (const child of Object.values(obj)) yield* findKey(child, key);
  }
}

async function ytmSearch(query: string): Promise<YtmSong[]> {
  const res = await fetch(`https://music.youtube.com/youtubei/v1/search?prettyPrint=false`, {
    method: "POST", signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", Origin: "https://music.youtube.com", "User-Agent": BROWSER_UA },
    body: JSON.stringify({ context: { client: YTM_CLIENT }, query, params: decodeURIComponent(YTM_SONGS) }),
  });
  if (!res.ok) throw new Error(`YouTube Music search failed: HTTP ${res.status}`);
  const songs: YtmSong[] = [];
  for (const item of findKey(await res.json(), "musicResponsiveListItemRenderer")) {
    const videoId = (item.playlistItemData as Json | undefined)?.videoId;
    if (typeof videoId !== "string" || !VIDEO_ID.test(videoId)) continue;
    type Run = { text?: string; navigationEndpoint?: { browseEndpoint?: { browseEndpointContextSupportedConfigs?: { browseEndpointContextMusicConfig?: { pageType?: string } } } } };
    const columns = (item.flexColumns as Array<{ musicResponsiveListItemFlexColumnRenderer?: { text?: { runs?: Run[] } } }> | undefined) ?? [];
    const runs = columns.map(column => column.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? []);
    const title = runs[0]?.map(r => r.text ?? "").join("").trim();
    if (!title) continue;
    const pageType = (r: Run) => r.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
    // The second column reads "Artist & Artist • Album • 3:22". Split it on the bullets.
    const parts: Run[][] = [[]];
    for (const r of runs[1] ?? []) {
      if (r.text === " • ") parts.push([]);
      else parts[parts.length - 1].push(r);
    }
    const last = parts[parts.length - 1].map(r => r.text).join("").trim();
    const duration = parseClock(last);
    const artistRuns = parts[0].filter(r => r.text && !/^\s*(&|,|and|x)\s*$/i.test(r.text));
    const albumRun = parts.slice(1).flat().find(r => pageType(r) === "MUSIC_PAGE_TYPE_ALBUM");
    const thumbs = (item.thumbnail as { musicThumbnailRenderer?: { thumbnail?: { thumbnails?: Array<{ url?: string }> } } } | undefined)
      ?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? [];
    const thumb = thumbs[thumbs.length - 1]?.url?.replace(/=w\d+-h\d+[^&?]*$/, "=w226-h226-l90-rj");
    songs.push({
      videoId, title, artists: artistRuns.map(r => r.text!.trim()), album: albumRun?.text, duration, thumb,
      official: artistRuns.some(r => pageType(r) === "MUSIC_PAGE_TYPE_ARTIST"),
    });
  }
  return songs;
}

// Last resort when YouTube Music's search endpoint changes shape: plain YouTube search through yt-dlp.
async function ytSearch(query: string, owner: string): Promise<YtmSong[]> {
  const { code, stdout, stderr } = await lookup(owner, ["--flat-playlist", "-J", `ytsearch10:${query}`], 45_000);
  if (code !== 0) throw explain(stderr);
  const entries = (JSON.parse(stdout).entries ?? []) as Json[];
  return entries.filter(e => typeof e.id === "string" && VIDEO_ID.test(e.id) && e.live_status !== "is_live").map(e => {
    const channel = String(e.channel ?? e.uploader ?? "");
    return {
      videoId: e.id as string, title: String(e.title ?? ""), artists: [channel.replace(/ - Topic$/, "")],
      duration: typeof e.duration === "number" ? e.duration : null, official: channel.endsWith(" - Topic"),
    };
  });
}

// ---------- Matching Spotify tracks to YouTube ----------

const VERSION_WORDS = ["remix", "live", "cover", "karaoke", "instrumental", "acoustic", "sped up", "slowed", "nightcore", "8d", "reverb", "edit", "version", "mix", "remaster", "demo", "extended", "acapella", "a cappella"];

function normalize(text: string): string {
  return text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/ß/g, "ss").replace(/['’`´]/g, "").replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

// "Song (feat. X) - Remastered 2011" → "song"
function coreTitle(title: string): string {
  return normalize(title.replace(/\s*[([][^)\]]*(feat|ft\.|with |remaster)[^)\]]*[)\]]/gi, "").replace(/\s+-\s+.*$/, "")) || normalize(title);
}

function wordOverlap(a: string, b: string): number {
  const left = new Set(a.split(" ").filter(Boolean));
  const right = new Set(b.split(" ").filter(Boolean));
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared++;
  return shared / Math.max(left.size, right.size);
}

const ALPHABETS = ["Latin", "Cyrillic", "Greek", "Hangul", "Arabic", "Hebrew", "Devanagari", "Thai"].map(name => new RegExp(`\\p{Script=${name}}`, "u"));
const HAN_OR_KANA = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

// A title in Japanese and its English name have no letters in common. Neither do 桜 and さくら, or 爱 and 愛.
function comparable(a: string, b: string): boolean {
  if (!/\p{L}/u.test(a) || !/\p{L}/u.test(b)) return true; // "22" is written the same everywhere
  if (HAN_OR_KANA.test(a) && HAN_OR_KANA.test(b)) return false;
  return ALPHABETS.some(alphabet => alphabet.test(a) && alphabet.test(b));
}

// "gangsta" and "gansta": one letter added, missing or different. Too many short words are that close to another one.
function nearlySameWord(a: string, b: string): boolean {
  const shorter = Math.min(a.length, b.length);
  if (shorter < 6) return false;
  let start = 0, end = 0;
  while (start < shorter && a[start] === b[start]) start++;
  while (end < shorter - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  return Math.max(a.length, b.length) - start - end <= 1;
}

// "The Night" and "The Ocean" have nothing in common.
const FILLER_WORDS = new Set(["the", "a", "an", "of", "in", "on", "to", "and"]);

function couldBeSameTitle(wantedTitle: string, theirTitle: string): boolean {
  const [a, b] = [coreTitle(wantedTitle), normalize(theirTitle)];
  if (!a || !b) { // "!!!" has nothing to compare but the signs themselves
    const [left, right] = [wantedTitle, theirTitle].map(title => title.normalize("NFKC").toLowerCase().split(/\s+-\s+|\s*[([]/).map(part => part.trim()).filter(Boolean));
    return left.some(part => right.includes(part));
  }
  const [mine, theirs] = [a, b].map(title => title.split(" ").filter(word => !FILLER_WORDS.has(word)).join(" "));
  if (wordOverlap(mine || a, theirs || b) || !comparable(a, b)) return true;
  const [left, right] = [a, b].map(title => title.replaceAll(" ", "")); // "LoveGame" is "Love Game"
  // "Me" is in "Home" by accident.
  const chance = /^[a-z\d]{1,3}$/;
  if (left === right || (!chance.test(left) && !chance.test(right) && (left.includes(right) || right.includes(left)))) return true;
  return a.split(" ").some(word => b.split(" ").some(other => nearlySameWord(word, other)));
}

export function score(track: Pick<Track, "title" | "artists" | "duration">, song: YtmSong): number {
  let total = 0;
  if (track.duration && song.duration) {
    // Smooth, so one second either side of a cutoff can't decide between two candidates.
    const off = Math.abs(track.duration - song.duration);
    total += Math.max(-40, 40 - Math.max(0, off - 2) * 2.5);
  }
  const wanted = coreTitle(track.title);
  const got = normalize(song.title);
  const titleMatch = wordOverlap(wanted, coreTitle(song.title));
  total += titleMatch * 40 + (got.includes(wanted) ? 5 : 0);
  const theirArtists = normalize(song.artists.join(" "));
  const artistHits = track.artists.filter(name => { const n = normalize(name); return n && theirArtists.includes(n); }).length;
  const artistInTitle = Boolean(track.artists[0] && got.includes(normalize(track.artists[0])));
  // With no artist in common, only a near-identical title counts. Otherwise a different song that
  // shares a few words ("Cool Kids X Bad Piggies" for "Can't Hold Us x Bad Piggies") could win.
  if (!artistHits && !artistInTitle && titleMatch < 0.75) return -100;
  // A song of the same length by the same artist isn't enough either.
  if (!couldBeSameTitle(track.title, song.title)) return -100;
  total += artistHits ? 25 + Math.min(artistHits - 1, 2) * 3 : (artistInTitle ? 10 : -15);
  const plain = normalize(track.title);
  for (const word of VERSION_WORDS) if (got.includes(word) !== plain.includes(word)) total -= 20;
  if (song.official) total += 5;
  return total;
}

function best(track: Track, songs: YtmSong[]) {
  const alive = songs.filter(song => Date.now() - (deadVideos.get(song.videoId) ?? 0) > DEAD_VIDEO_TTL_MS);
  return alive.map(song => ({ song, score: score(track, song) })).sort((a, b) => b.score - a.score)[0];
}

async function findVideo(track: Track, owner: string): Promise<string> {
  const query = `${track.artists.slice(0, 2).join(" ")} ${track.title}`.slice(0, 200);
  let top = await ytmSearch(query).then(songs => best(track, songs)).catch(error => {
    console.warn("[spotify] YouTube Music search failed:", error.message);
    return undefined;
  });
  if (!top || top.score < 55) {
    const fallback = await ytSearch(`${track.artists[0] ?? ""} ${track.title} audio`, owner).then(songs => best(track, songs)).catch(() => undefined);
    if (fallback && (!top || fallback.score > top.score)) top = fallback;
  }
  if (!top || top.score < 30) throw new UserError(`Couldn't find "${track.title}" on YouTube.`, 404);
  return top.song.videoId;
}

function saveMatchesSoon() {
  if (matchesDirty) return;
  matchesDirty = true;
  setTimeout(() => {
    matchesDirty = false;
    const tmp = `${matchFile}.${process.pid}.tmp`;
    fsp.writeFile(tmp, JSON.stringify(Object.fromEntries(matches))).then(() => fsp.rename(tmp, matchFile))
      .catch(error => console.warn("[spotify] couldn't save matches:", error.message));
  }, 5000).unref();
}

async function matchTrack(spotifyId: string, owner: string): Promise<string> {
  const cached = matches.get(spotifyId);
  if (cached && cached.v === MATCH_VERSION && Date.now() - cached.at < MATCH_TTL_MS) return cached.videoId;
  const pending = matchInFlight.get(spotifyId);
  if (pending) return pending;
  if ((matchingBy.get(owner) ?? 0) >= MAX_MATCHES_PER_USER || matchingTotal >= MAX_MATCHES_TOTAL) {
    throw new UserError("The server is busy finding songs. Try again in a moment.", 429);
  }
  matchingBy.set(owner, (matchingBy.get(owner) ?? 0) + 1);
  matchingTotal++;
  const work = (async () => {
    // Metadata comes from Spotify itself, never from the page, so nobody can point a track at another video.
    const videoId = await findVideo(await spotifyTrack(spotifyId), owner);
    remember(matches, spotifyId, { videoId, at: Date.now(), v: MATCH_VERSION }, MAX_MATCHES_SAVED);
    saveMatchesSoon();
    return videoId;
  })().finally(() => {
    matchInFlight.delete(spotifyId);
    matchingTotal--;
    const left = (matchingBy.get(owner) ?? 1) - 1;
    if (left > 0) matchingBy.set(owner, left); else matchingBy.delete(owner);
  });
  matchInFlight.set(spotifyId, work);
  return work;
}

// The next play of a song matched to this video searches again.
function forgetVideo(videoId: string) {
  remember(deadVideos, videoId, Date.now(), MAX_DEAD_VIDEOS);
  for (const [spotifyId, match] of matches) if (match.videoId === videoId) matches.delete(spotifyId);
  saveMatchesSoon();
}

// ---------- Search ----------

async function search(query: string, owner: string): Promise<{ source: string; tracks: Track[] }> {
  const key = query.toLowerCase();
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < 15 * 60 * 1000) return cached.value;
  let value: { source: string; tracks: Track[] } | null = null;
  if (hasCredentials()) {
    // 10 is the most Spotify allows.
    value = await spotifyApi<{ tracks: Page<ApiTrack> }>(`/search?type=track&limit=10&q=${encodeURIComponent(query)}`)
      .then(body => ({ source: "spotify", tracks: body.tracks.items.map(item => apiTrack(item)).filter((t): t is Track => Boolean(t)) }))
      .catch(error => { console.warn("[spotify]", error.message); return null; });
  }
  value ??= {
    source: "youtube-music",
    tracks: (await ytmSearch(query).catch(async () => ytSearch(query, owner))).map(song => ({
      key: `yt:${song.videoId}`, videoId: song.videoId, title: song.title, artists: song.artists,
      album: song.album, duration: song.duration, art: song.thumb ? artUrl(song.thumb) : artUrl(`https://i.ytimg.com/vi/${song.videoId}/mqdefault.jpg`),
    })),
  };
  value.tracks.forEach(rememberTrack);
  remember(searchCache, key, { at: Date.now(), value }, 300);
  return value;
}

// ---------- Audio jobs ----------

function jobView(job: Job) {
  return {
    videoId: job.videoId, state: job.state, error: job.error,
    size: job.state === "ready" ? job.size : job.expected || null,
    progress: job.state === "ready" ? 1 : job.state === "converting" ? 0.99 : job.expected ? Math.min(0.98, job.downloaded / job.expected) : 0,
    url: job.state === "ready" ? `/api/spotify/file/${job.videoId}` : undefined,
  };
}

function pump() {
  while (active < MAX_ACTIVE_DOWNLOADS && queue.length) {
    const job = queue.shift()!;
    active++;
    download(job).catch(error => {
      job.state = "error";
      job.error = error instanceof UserError ? error.message : "Something broke while getting this song.";
      if (!(error instanceof UserError)) console.warn("[spotify] job failed:", error);
      else if (error.status === 403 || error.status === 404) forgetVideo(job.videoId);
    }).finally(() => { active--; pump(); });
  }
}

async function download(job: Job) {
  job.state = "fetching";
  const parts = path.join(workDir, `${job.videoId}.part`);
  await fsp.rm(parts, { recursive: true, force: true });
  await fsp.mkdir(parts, { recursive: true });
  try {
    // 140 is YouTube's 128 kbps AAC stream. It plays everywhere, Safari included, and needs no re-encode.
    const { code, stderr } = await runYtDlp([
      "-f", "140/bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio", "--no-playlist",
      "--match-filter", `!is_live & duration <= ${MAX_DURATION_S}`,
      "-o", path.join(parts, "audio.%(ext)s"), "--no-part", "--newline", "--quiet", "--progress",
      "--progress-template", "download:WGFA %(progress.downloaded_bytes)s %(progress.total_bytes,progress.total_bytes_estimate)s",
      `https://www.youtube.com/watch?v=${job.videoId}`,
    ], 15 * 60_000, line => {
      const match = /^WGFA (\d+) (\d+(?:\.\d+)?)/.exec(line);
      if (match) { job.downloaded = Number(match[1]); job.expected = Math.round(Number(match[2])); }
    });
    if (code !== 0) throw explain(stderr);
    const input = (await fsp.readdir(parts)).find(name => name.startsWith("audio."));
    if (!input) throw new UserError("This song is too long or is a live stream, so it can't be played here.", 413);
    job.state = "converting";
    const out = path.join(parts, "out.m4a");
    const copy = /\.(m4a|mp4)$/.test(input);
    // faststart puts the index up front so the browser can seek before the whole file has arrived.
    const result = await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", "-i", path.join(parts, input), "-map", "0:a:0", "-vn",
      ...(copy ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "160k"]), "-movflags", "+faststart", "-f", "mp4", out,
    ], 10 * 60_000);
    if (result.code !== 0) throw new Error(`ffmpeg failed: ${result.stderr.trim().slice(-500)}`);
    await fsp.rename(out, job.file);
    job.size = (await fsp.stat(job.file)).size;
    job.lastUsed = Date.now();
    job.state = "ready";
  } finally {
    await fsp.rm(parts, { recursive: true, force: true });
  }
}

const audioFile = (videoId: string) => path.join(audioDir, `${videoId}.m4a`);

// Finished files are shared by every server process (a restart can overlap two), so a job another process finished, or one
// from before a restart, still counts as ready here.
function findJob(videoId: string, owner = ""): Job | undefined {
  const job = jobs.get(videoId);
  if (job && job.state !== "error") return job;
  let size = 0;
  try { size = fs.statSync(audioFile(videoId)).size; } catch { return job; }
  const ready: Job = { videoId, owner, state: "ready", file: audioFile(videoId), size, downloaded: size, expected: size, lastUsed: Date.now() };
  jobs.set(videoId, ready);
  return ready;
}

function touch(job: Job) {
  job.lastUsed = Date.now();
  const now = new Date();
  if (job.state === "ready") fsp.utimes(job.file, now, now).catch(() => {});
}

function prepare(videoId: string, owner: string) {
  const existing = findJob(videoId, owner);
  if (existing && existing.state !== "error") {
    touch(existing);
    return jobView(existing);
  }
  const busy = [...jobs.values()].filter(job => job.owner === owner && job.state !== "ready" && job.state !== "error");
  if (busy.length >= MAX_JOBS_PER_USER) throw new UserError("You already have a few songs loading. Wait for one to finish.", 429);
  const job: Job = {
    videoId, owner, state: "queued", file: audioFile(videoId),
    size: 0, downloaded: 0, expected: 0, lastUsed: Date.now(),
  };
  jobs.set(videoId, job);
  queue.push(job);
  pump();
  return jobView(job);
}

async function cleanup() {
  const now = Date.now();
  for (const [key, job] of jobs) {
    if (job.state === "error" && now - job.lastUsed > FILE_TTL_MS) jobs.delete(key);
  }
  // The files on disk are the truth, since other processes share them. A file's mtime is its last use.
  const files = (await Promise.all((await fsp.readdir(audioDir)).filter(name => name.endsWith(".m4a")).map(async name => {
    const stat = await fsp.stat(path.join(audioDir, name)).catch(() => null);
    return stat ? { videoId: name.slice(0, -4), size: stat.size, used: stat.mtimeMs } : null;
  }))).filter(file => file !== null).sort((a, b) => a.used - b.used);
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files) {
    if (now - file.used <= FILE_TTL_MS && total <= DISK_LIMIT_BYTES) continue;
    const job = jobs.get(file.videoId);
    if (job && job.state !== "ready") continue;
    jobs.delete(file.videoId);
    total -= file.size;
    await fsp.rm(audioFile(file.videoId), { force: true });
  }
  for (const [key, job] of jobs) if (job.state === "ready" && !fs.existsSync(job.file)) jobs.delete(key);
  for (const [key, entry] of collectionCache) if (now - entry.at > META_TTL_MS) collectionCache.delete(key);
  for (const [key, entry] of searchCache) if (now - entry.at > 15 * 60 * 1000) searchCache.delete(key);
}

// ---------- HTTP ----------

function fail(reply: FastifyReply, error: unknown) {
  // The route may have set a max-age already. A browser that kept the error would show it again without asking.
  reply.header("Cache-Control", "private, no-store");
  if (error instanceof UserError) return reply.code(error.status).send({ error: error.message });
  console.warn("[spotify]", error);
  return reply.code(500).send({ error: "Something broke on the server." });
}

async function sendFile(req: FastifyRequest, reply: FastifyReply, job: Job) {
  touch(job);
  const size = job.size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
  reply.header("Content-Type", "audio/mp4").header("Accept-Ranges", "bytes").header("Cache-Control", "private, no-store");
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

async function proxyImage(reply: FastifyReply, url: URL) {
  const upstream = await fetch(url, { redirect: "error", headers: { "User-Agent": BROWSER_UA }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  const type = upstream?.headers.get("content-type") ?? "";
  if (!upstream?.ok || !type.startsWith("image/")) return reply.code(404).send();
  const body = Buffer.from(await upstream.arrayBuffer());
  if (body.length > 5 * 1024 * 1024) return reply.code(413).send();
  return reply.header("Content-Type", type).header("Cache-Control", "private, max-age=604800").send(body);
}

export function registerSpotify(app: FastifyInstance, projectRoot: string) {
  const root = path.join(projectRoot, ".spotify");
  const tmpRoot = path.join(root, "tmp");
  workDir = path.join(tmpRoot, String(process.pid));
  audioDir = path.join(root, "audio");
  matchFile = path.join(root, "matches.json");
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  // Half-finished downloads belong to one process. Clear out the ones whose process has exited.
  for (const name of fs.readdirSync(tmpRoot)) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") fs.rmSync(path.join(tmpRoot, name), { recursive: true, force: true });
    }
  }
  try {
    const saved = JSON.parse(fs.readFileSync(matchFile, "utf8")) as Record<string, Match>;
    for (const [id, match] of Object.entries(saved)) {
      if (SPOTIFY_ID.test(id) && VIDEO_ID.test(match.videoId) && Date.now() - match.at < MATCH_TTL_MS) matches.set(id, match);
    }
  } catch { /* first run */ }
  ytDlp().catch(error => console.warn("[spotify] yt-dlp is unavailable:", error.message));
  setInterval(() => void cleanup().catch(error => console.warn("[spotify] cleanup failed:", error)), 10 * 60_000).unref();

  app.addHook("onRequest", async (req, reply) => {
    // The matched route, not req.url: the router also accepts /api/spotif%79/.
    if (!req.routeOptions.url?.startsWith("/api/spotify/")) return;
    if (!signedInUser(req)) return reply.code(401).header("Cache-Control", "private, no-store").send({ error: "Log in to use music." });
  });

  app.get("/api/spotify/me", async (req, reply) => reply.header("Cache-Control", "private, no-store")
    .send({ user: signedInUser(req), searchSource: hasCredentials() ? "spotify" : "youtube-music" }));

  app.get("/api/spotify/search", async (req, reply) => {
    const query = String((req.query as Json).q ?? "").trim().slice(0, 200);
    if (!query) return reply.code(400).send({ error: "Type something to search for." });
    try { return reply.header("Cache-Control", "private, max-age=600").send(await search(query, signedInUser(req)!)); }
    catch (error) { return fail(reply, error); }
  });

  app.get("/api/spotify/link", async (req, reply) => {
    const raw = String((req.query as Json).url ?? "").slice(0, 500);
    try {
      const link = await parseLink(raw);
      if (!link || !KINDS.includes(link.kind) || !SPOTIFY_ID.test(link.id)) throw new UserError("That isn't a Spotify track, album, playlist, or artist link.");
      return reply.header("Cache-Control", "private, max-age=300").send(await collection(link.kind, link.id));
    } catch (error) { return fail(reply, error); }
  });

  app.post("/api/spotify/prepare", async (req, reply) => {
    const body = (req.body ?? {}) as Json;
    const owner = signedInUser(req)!;
    reply.header("Cache-Control", "private, no-store");
    try {
      let videoId = typeof body.videoId === "string" ? body.videoId : "";
      if (!videoId) {
        const spotifyId = String(body.spotifyId ?? "");
        if (!SPOTIFY_ID.test(spotifyId)) throw new UserError("Bad track.");
        videoId = await matchTrack(spotifyId, owner);
      }
      if (!VIDEO_ID.test(videoId)) throw new UserError("Bad track.");
      return reply.send(prepare(videoId, owner));
    } catch (error) { return fail(reply, error); }
  });

  app.get("/api/spotify/match/:spotifyId", async (req, reply) => {
    const { spotifyId } = req.params as { spotifyId: string };
    reply.header("Cache-Control", "private, no-store");
    if (!SPOTIFY_ID.test(spotifyId)) return reply.code(400).send({ error: "Bad track." });
    try { return reply.send({ videoId: await matchTrack(spotifyId, signedInUser(req)!) }); }
    catch (error) { return fail(reply, error); }
  });

  app.get("/api/spotify/prepare/:videoId", async (req, reply) => {
    const { videoId } = req.params as { videoId: string };
    const job = VIDEO_ID.test(videoId) ? findJob(videoId) : undefined;
    reply.header("Cache-Control", "private, no-store");
    if (!job) return reply.code(404).send({ error: "That song isn't loading. Play it again." });
    touch(job);
    return reply.send(jobView(job));
  });

  app.get("/api/spotify/file/:videoId", async (req, reply) => {
    const { videoId } = req.params as { videoId: string };
    const job = VIDEO_ID.test(videoId) ? findJob(videoId) : undefined;
    if (!job || job.state !== "ready") return reply.code(404).send({ error: "This song expired on the server. Play it again." });
    return sendFile(req, reply, job);
  });

  app.get("/api/spotify/art", async (req, reply) => {
    const url = allowedArt(String((req.query as Json).u ?? ""));
    if (!url) return reply.code(400).send();
    return proxyImage(reply, url);
  });

  // Playlist rows don't carry their cover, so look it up from Spotify's public oEmbed endpoint once.
  app.get("/api/spotify/art/track/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!SPOTIFY_ID.test(id)) return reply.code(400).send();
    let cover = trackArt.get(id);
    if (!cover) {
      const { text } = await fetchText(`https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${id}`)}`, 10_000)
        .catch(() => ({ text: "" }));
      try { cover = (JSON.parse(text) as { thumbnail_url?: string }).thumbnail_url; } catch { /* no cover */ }
      if (cover) remember(trackArt, id, cover, MAX_TRACK_META);
    }
    const url = cover ? allowedArt(cover) : null;
    if (!url) return reply.code(404).send();
    return proxyImage(reply, url);
  });
}
