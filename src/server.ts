/////////////////////////////////////////////////////////////
//                   IMPORT STATEMENTS                     //
/////////////////////////////////////////////////////////////

// Server
import Fastify, { FastifyReply, FastifyRequest } from "fastify";
import fastifyCompress from "@fastify/compress";
import fastifyStatic from "@fastify/static";
import fastifyCookie from "@fastify/cookie";
import fastifyFormbody from "@fastify/formbody";
import fastifyMultipart from "@fastify/multipart";

// Node Built-ins
import path from "path";
import fs from "fs";
import { exec } from "child_process";
import crypto from "crypto";
import { EventEmitter } from "events";
import type { Duplex, Readable } from "stream";
import { fileURLToPath } from "url";

// Database
import {
  isTestAccount,
  users,
} from "./database.js";
import { playerKey, recordGameView, recordGameActivity, recordToolView, recordToolActivity } from "./game-activity.js";
import { recordTasteSignal } from "./taste-activity.js";
import { recordTool } from "./recommendations.js";
import { handleRecommendations } from "./recommendation-api.js";

// API
import { handleApiRequest, handleLogin, toolsPayload } from "./api.js";
import { getArtworkBundle } from "./artwork.js";
import { registerWebhook, releaseInfo } from "./release.js";
import { registerChat } from "./chat.js";
import { accountId, registerSaves } from "./saves.js";
import { startLoadFailures } from "./load-failures.js";
import { registerAppLogins } from "./app-logins.js";
import { registerWebSsh, SSH_PREFIX } from "./webssh.js";
import { registerKrillion } from "./krillion.js";
import { registerUnkrillion } from "./unkrillion.js";
import { onAccountRenamed, renameGate, renameInRequestLog } from "./account-rename.js";
import { registerHappyWheelsProxy } from "./hw-proxy.js";
import { shieldGamePage } from "./ad-shield.js";
import { splitLargePage, type LargePage } from "./large-page.js";
import { registerSelfplay } from "./selfplay.js";
import { selfplayOptedOut } from "./selfplay-optout.js";
import { isRobloxProxyUrl, registerRobloxWebPlay } from "./roblox.js";
import { QUASAR_TOOLBAR, registerQuasar } from "./quasar.js";
import { registerLauncher } from "./launcher.js";
import { registerP2P, SIGNAL_PATH } from "./p2p.js";
import { registerDebugReports } from "./debug-reports.js";
import { gameAsset, gameFile, registerGameAssets } from "./game-assets.js";
import { isOfflineAsset, registerOffline, siteFileHash, siteStamp, stampOf } from "./offline.js";
import { generateUID, SESSION_COOKIE } from "./session-cookie.js";
import { registerYouTube } from "./youtube.js";
import { registerSpotify } from "./spotify.js";
import { registerSpotifyWeb, WISP_PATH } from "./spotify-web.js";
import { registerMessageBoard } from "./message-board.js";
import { isBoardPage, leaderboardGameTag, publicLeaderboardPaths, registerLeaderboards } from "./leaderboards/routes.js";

// Dotenv
import { config } from "dotenv";

config();

// needed to have the directory be at /src, not / (relative to the package.json)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
process.chdir(__dirname);

// custom imports

if (!fs.existsSync("../config.json")) {
  fs.copyFileSync("../default-config.json", "../config.json");
  console.log("Created config file at '../config.json'");
}

const webgfaConfig = (
  await import(`../config.json`, { with: { type: "json" } })
).default;
import games, { adminOnlyGames, gamesFor, gamesPayload } from "./catalog.js";
import { emailAvailable } from "./account-email.js";
webgfaConfig["client-config"].email.enabled = emailAvailable(webgfaConfig.features.login);

/////////////////////////////////////////////////////////////
//                 CONSTANTS & CONFIGURATION               //
/////////////////////////////////////////////////////////////

// Make logs directory
fs.mkdirSync(path.join(__dirname, "../logs"), { recursive: true });

const dev = process.argv.includes("--dev");
const localGames = dev || process.env.WEBGFA_LOCAL_GAMES === "1";
const fastify = Fastify({
  logger: {
    transport: {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "HH:MM:ss Z",
        ignore: "pid,hostname",
      },
    },
    level: "warn",
  },
});
const HTTP_PORT: number = Number(
  process.env.PORT
    ? process.env.PORT
    : dev
      ? webgfaConfig.ports.development
      : webgfaConfig.ports.main,
);

// Written as an object literal, so quotes in the site name can't end a string. "<" is escaped so no name can end the script.
const configTag = `<script> const config = ${JSON.stringify(webgfaConfig["client-config"]).replace(/</g, "\\u003c")}</script>`;
const extraTags = [
  // autoload scripts for cloaking and saving
  "<script src='/assets/js/about-blank.js' type='module'></script>",
  "<script src='/assets/js/save-sync.js' type='module'></script>",

  // client config
  configTag,

  // Background chess self-play: one CPU worker, elected to a single instance per origin by a Web Lock.
  "<script src='/selfplay/bg.js' type='module'></script>",
];

const GOOGLE_FONTS_URL = "https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..800&family=Martian+Mono:wght@400;500;600&display=swap";
const GOOGLE_FONTS_TAGS =
  `<link rel="preconnect" href="https://fonts.googleapis.com">` +
  `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>` +
  `<link rel="preload" as="style" href="${GOOGLE_FONTS_URL}" onload="this.onload=null;this.rel='stylesheet'">` +
  `<noscript><link rel="stylesheet" href="${GOOGLE_FONTS_URL}"></noscript>`;

const mediaAssetExt = /\.(?:woff2?|ttf|otf|eot|png|jpe?g|webp|gif|svg|ico|avif|mp3|ogg|wav|mp4|webm)$/i;
const jsonAssetExt = /\.json$/i;
const staticNoSessionExt = /\.(?:m?js|css|json|png|jpe?g|webp|gif|svg|ico|avif|woff2?|ttf|otf|eot|wasm|mp3|ogg|wav|mp4|webm|map|txt|data|unityweb|pck|bin|dat)$/i;
const publicNoSessionPaths = new Set(["/api/version", "/api/artwork", "/api/announcements", "/api/reload-signal", "/api/game-report-reasons", QUASAR_TOOLBAR, ...publicLeaderboardPaths]);

const excludedTags = {};

const gameByLaunchUrl = new Map<string, [name: string, url: string]>();
let indexedGames: Record<string, string> | undefined;
function lookupGame(url: string) {
  const links = games.games;
  if (links !== indexedGames) {
    gameByLaunchUrl.clear();
    for (const [name, link] of Object.entries(links)) {
      const key = normalizeLaunchUrl(link);
      if (!gameByLaunchUrl.has(key)) gameByLaunchUrl.set(key, [name, link]);
    }
    indexedGames = links;
  }
  return gameByLaunchUrl.get(normalizeLaunchUrl(url));
}

/////////////////////////////////////////////////////////////
//                  Fastify Server Setup                   //
/////////////////////////////////////////////////////////////

// Node hands an upgraded socket over with no error handler, and an unhandled reset would end the process. So this
// listener comes before the ones that answer (p2p.ts, spotify-web.ts, webssh.ts, roblox.ts), and it refuses the
// paths none of them takes. A new websocket route must be added here.
const upgradedSockets = new Set<Duplex>();
fastify.server.on("upgrade", (request, socket: Duplex) => {
  socket.on("error", () => {});
  upgradedSockets.add(socket);
  socket.once("close", () => upgradedSockets.delete(socket));
  const url = request.url ?? "";
  const pathname = url.split("?")[0];
  if (pathname === SIGNAL_PATH || pathname === WISP_PATH || SSH_PREFIX.test(url) || isRobloxProxyUrl(url)) return;
  socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
});
// Closing the server waits for every socket, so drop these first or each restart would hang until it is forced.
fastify.addHook("preClose", async () => {
  for (const socket of upgradedSockets) socket.destroy();
});

// First, so CORS and the redirect rewrite cover every response, including the bundle mirror redirects.
registerLauncher(fastify);

// @fastify/static only compares ETags it made itself, from the file's time. Answers 304 for the ones set below.
const staticFiles = new WeakSet<object>();
fastify.addHook("onSend", async (request, reply, payload) => {
  if (!staticFiles.has(reply.raw) || (reply.statusCode !== 200 && reply.statusCode !== 206)) return payload;
  const etag = String(reply.getHeader("etag"));
  const known = request.headers["if-none-match"]?.split(",").map(value => value.trim());
  if (!known?.some(value => value === "*" || value === etag || "W/" + value === etag)) return payload;
  (payload as Readable).destroy();
  for (const name of ["content-length", "content-range", "content-type"]) reply.removeHeader(name);
  reply.code(304);
  return null;
});

// Origin compression for text/JSON/HTML/JS/CSS/WASM responses (skips SSE and already-compressed media).
// Awaited so its onSend hook attaches to all routes registered synchronously below (e.g. /api/*).
await fastify.register(fastifyCompress, {
  global: true,
  threshold: 1024,
  encodings: ["br", "gzip", "deflate"],
});

// Static file serving for non html files
const staticRoot = path.join(__dirname, "../static");
await fastify.register(fastifyStatic, {
  root: staticRoot,
  prefix: "/",
  decorateReply: true,
  index: false,
  cacheControl: false,
  etag: false,
  lastModified: true,
  setHeaders(res, filePath, stat) {
    const response = res as typeof res & { req?: { url?: string }; hasHeader(name: string): boolean };
    const reqUrl = response.req?.url || "";
    staticFiles.add(res);
    // Game files keep the time they were cached or edited, and some are too big to hash here.
    const siteFile = filePath.startsWith(staticRoot + path.sep) && !filePath.startsWith(path.join(staticRoot, "games/"))
      ? filePath.slice(staticRoot.length).replaceAll(path.sep, "/") : undefined;
    const version = (siteFile && new URLSearchParams(reqUrl.split("?")[1]).get("v")) || "";
    const current = siteFile && version && version === siteStamp(staticRoot, siteFile);
    // A page from another release asks for its own version and gets this one. No cache may keep the file under that
    // address, because undoing a release brings the old stamp back. Short versions like ?v=2 are written by hand.
    const otherRelease = !current && /^[a-z\d]{7,}$/i.test(version);
    if (!otherRelease && isOfflineAsset(reqUrl) && !response.hasHeader("Set-Cookie")) res.setHeader("X-WebGFA-Offline", "asset");
    res.setHeader("ETag", siteFile ? `W/"${siteFileHash(staticRoot, siteFile)}"` : `W/"${stat.size.toString(16)}-${stat.mtime.getTime().toString(16)}"`);
    if (filePath === path.join(staticRoot, "sw.js") || filePath === path.join(staticRoot, "scramjet/sw.js")
      || filePath.startsWith(path.join(staticRoot, "assets/sw/"))) {
      res.setHeader("Cache-Control", "no-cache");
    } else if (otherRelease) {
      res.setHeader("Cache-Control", "no-store");
    } else if (current && reqUrl.split("?")[1] === "v=" + version) {
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    } else if (mediaAssetExt.test(filePath)) {
      res.setHeader("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
    } else if (jsonAssetExt.test(filePath)) {
      res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    } else {
      res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=3600");
    }
  },
});

// The bundled Run 3 build blocks startup if these optional images are missing.
// Reuse its local art when the original splash or background textures are absent.
const run3Images = "games/run-3/img";
const run3Textures = "singledpi/texture";
const run3ImageFallbacks = [
  ["SplashScreen.png", "menu/Run3.png"],
  ...Array.from({ length: 9 }, (_, index) => [
    `${run3Textures}/Blackboard${index}.png`,
    `${run3Textures}/Skybox${index % 6}.png`,
  ]),
];
for (const [image, fallback] of run3ImageFallbacks) {
  const original = `${run3Images}/${image}`;
  if (!gameAsset(`/${original}`) && !fs.existsSync(path.join(staticRoot, original))) {
    fastify.get(`/${original}`, (_, reply) => reply.redirect(`/${run3Images}/${fallback}`, 302));
  }
}

// Heavy bundle files (data, wasm, media) redirect away from the home connection.
// First choice is our own R2 bucket behind cdn.ziona.dev, which holds a copy of every
// bundle file except pages and scripts. Bundles that are copies of public GitHub repos
// fall back to public mirrors of the pinned commit. No single mirror is reliable:
// cdn.jsdelivr.net refuses uncached files from repos over 50 MB, for example. So each
// file is probed across the candidates in order and the first one that answers is
// remembered. Raw GitHub is left out on purpose; it isn't meant to be used as a CDN.
// Pages and scripts always stay local because jsDelivr serves HTML as plain text,
// browsers won't start workers from another origin, and the S3 launcher's service
// worker only proxies this site's own paths.
const GAME_CDN = (process.env.WEBGFA_GAME_CDN || "https://cdn.ziona.dev").replace(/\/+$/, "");
// The checks for admin pages compare the path as it was sent. The file handlers also accept encoded letters, doubled
// slashes and dot segments, so a hidden page written that way is refused here. The site never links like that. The
// Roblox proxy does its own check, and its paths belong to Roblox.
fastify.addHook("onRequest", async (request, reply) => {
  const pathname = request.url.split("?")[0];
  let clean: string;
  try {
    clean = path.posix.normalize(decodeURIComponent(pathname));
  } catch {
    return;
  }
  if (clean === pathname || isRobloxProxyUrl(pathname)) return;
  if (["/admin/", ...adminOnlyGames.values()].some(prefix => clean.startsWith(prefix))) {
    return reply.code(404).header("Cache-Control", "no-store").sendFile("404.html");
  }
});
// Game files aren't in Git (see game-assets.json). WEBGFA_LOCAL_GAMES=1 or --dev serves
// edits in static/games before they're pushed to the CDN.
registerGameAssets(fastify, GAME_CDN, {
  localGames: localGames ? path.join(staticRoot, "games") : undefined,
  servesPage: pathname => isHtmlRequest(normalizePath(pathname)),
});
interface BundleCdnEntry { base: string; keep: string[] }
interface BundleSource { owner: string; repo: string; rev: string; keep: Set<string> }
const bundleCdnFile = path.join(staticRoot, "assets/json/bundle-cdn.json");
const bundleSources = new Map<string, BundleSource>();
if (fs.existsSync(bundleCdnFile)) {
  const entries = JSON.parse(fs.readFileSync(bundleCdnFile, "utf8")) as Record<string, BundleCdnEntry>;
  for (const [id, entry] of Object.entries(entries)) {
    const source = /^https:\/\/cdn\.jsdelivr\.net\/gh\/([\w.-]+)\/([\w.-]+)@([0-9a-f]{40})\/$/.exec(entry.base);
    if (source) bundleSources.set(id, { owner: source[1], repo: source[2], rev: source[3], keep: new Set(entry.keep) });
  }
}

function bundleMirrors({ owner, repo, rev }: BundleSource, file: string): string[] {
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  return [
    `https://fastly.jsdelivr.net/gh/${owner}/${repo}@${rev}/${encoded}`,
    `https://rawcdn.githack.com/${owner}/${repo}/${rev}/${encoded}`,
    `https://gcore.jsdelivr.net/gh/${owner}/${repo}@${rev}/${encoded}`,
    `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${rev}/${encoded}`,
  ];
}

async function probeMirror(candidate: string): Promise<string | null> {
  try {
    let url = new URL(candidate);
    const signal = AbortSignal.timeout(6000);
    for (let redirects = 0; redirects <= 20; redirects++) {
      if (url.hostname === "raw.githubusercontent.com") return null;
      const response = await fetch(url, { headers: { Range: "bytes=0-0" }, redirect: "manual", signal });
      await response.body?.cancel();
      if (response.status === 200 || response.status === 206) return url.href;
      const location = response.headers.get("location");
      if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return null;
      url = new URL(location, url);
    }
  } catch {
    return null;
  }
  return null;
}

const mirrorChoices = new Map<string, { url: string | null; expires: number }>();
const mirrorProbes = new Map<string, Promise<string | null>>();
async function pickMirror(key: string, urls: string[]): Promise<string | null> {
  const cached = mirrorChoices.get(key);
  if (cached && cached.expires > Date.now()) return cached.url;
  let probe = mirrorProbes.get(key);
  if (!probe) {
    probe = (async () => {
      let url: string | null = null;
      for (const candidate of urls) {
        url = await probeMirror(candidate);
        if (url) break;
      }
      if (mirrorChoices.size >= 5_000) mirrorChoices.delete(mirrorChoices.keys().next().value!);
      mirrorChoices.set(key, { url, expires: Date.now() + (url ? 6 * 3600_000 : 5 * 60_000) });
      return url;
    })().finally(() => mirrorProbes.delete(key));
    mirrorProbes.set(key, probe);
  }
  return probe;
}

const localBundleFile = /\.(?:html?|m?js|css)$/i;
fastify.addHook("onRequest", async (request, reply) => {
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const match = /^\/games\/bundle-files\/((?:libraries\/)?[0-9a-f]{20})\/([^?#]+)/.exec(request.url);
  if (!match) return;
  let file: string;
  try {
    file = decodeURIComponent(match[2]);
  } catch {
    return;
  }
  if (localBundleFile.test(file) || file.split("/").includes("..")) return;
  // Mirrors answer a folder with a page of their own. The longest real name is under 200 characters.
  if (file.endsWith("/") || file.length > 512) return;
  // State.io lists MP3 first, but the pinned bundle only ships the M4A soundtrack.
  if (match[1] === "05cfa1a7c25bbe3a2f44" && file === "state io/assets/sounds/track.mp3") {
    file = "state io/assets/sounds/track.m4a";
  }
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  const candidates = [`${GAME_CDN}/games/bundle-files/${match[1]}/${encoded}`];
  // Locally patched ("keep") files differ from the repo, so only our own copy will do.
  const source = bundleSources.get(match[1]);
  if (source && !source.keep.has(file)) candidates.push(...bundleMirrors(source, file));
  // Only unindexed bundle files need mirror discovery.
  const target = await pickMirror(match[1] + "/" + file, candidates);
  if (!target) return;
  return reply.header("Cache-Control", "public, max-age=3600").redirect(target, 302);
});

// Parsers
fastify.register(fastifyCookie);
fastify.register(fastifyFormbody);
fastify.register(fastifyMultipart, {
  limits: {
    fileSize: webgfaConfig.features.openai?.fileUpload?.maxFileSize ?? 5242880,
    files: webgfaConfig.features.openai?.fileUpload?.maxFiles ?? 10,
  },
});

// Handlers
fastify.addHook("onRequest", handleGuestSession);
// Accounts an admin asked to choose a new username can't use the site until they do (src/account-rename.ts).
fastify.addHook("onRequest", renameGate(pathname => isHtmlRequest(normalizePath(pathname))));
registerChat(fastify, path.resolve(__dirname, ".."), req => panicTag() + toolTag(req, "Messaging"));
registerQuasar(fastify, req => toolTag(req, "Quasar"));
registerSaves(fastify);
registerAppLogins(fastify);
registerP2P(fastify, () => stampedAsset("/assets/js/p2p.js"));
registerDebugReports(fastify);
registerLeaderboards(fastify);
registerMessageBoard(fastify);
registerKrillion(fastify);
registerUnkrillion(fastify);
// Lets Happy Wheels reach its level API on totaljerkface.com (only that API).
registerHappyWheelsProxy(fastify);
// Proxies the Rookery self-play backend (engine files + session/upload API) for the background self-play.
registerSelfplay(fastify);
registerRobloxWebPlay(fastify);
registerYouTube(fastify, path.resolve(__dirname, ".."));
registerSpotify(fastify, path.resolve(__dirname, ".."));
registerSpotifyWeb(fastify);
registerWebSsh(fastify, Number(webgfaConfig.ports.webssh) || 2222, req => {
  if (!isPrefetch(req)) recordTool(requestPlayer(req), "Web SSH");
});
registerOffline(fastify, staticRoot, (name, request, reply, game) => serveHtmlFile(name, request, reply, "", undefined, false, { game }));

// Post Requests
const release = releaseInfo();
registerWebhook(fastify, webgfaConfig.features.githubAutoPull.pull, handleGitHubWebhook);
fastify.get("/api/version", async (_request, reply) => reply.header("Cache-Control", "no-store").send(release));
// The login page's script sends the form and reads the answer. Sent without the script, the form has the hidden "page"
// field and the browser would show the bare answer, so go on to the site or back to the form.
fastify.post("/login", {
  onSend: async (request, reply, payload) => {
    if ((request.body as { page?: unknown } | undefined)?.page !== "1" || reply.statusCode >= 500) return payload;
    reply.header("Location", reply.statusCode === 200 ? "/" : "/login/#failed").code(303);
    return "";
  },
}, handleLogin);

// API
fastify.post("/api/game-activity", handleGameActivity);
fastify.post("/api/tool-activity", async (req, reply) => {
  const { view, signal, seq } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof view !== "string" || !/^[a-f0-9-]{36}$/i.test(view) ||
      typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0 ||
      (signal !== "start" && signal !== "tick" && signal !== "stop")) {
    return reply.code(400).send({ error: "Invalid tool activity" });
  }
  recordToolActivity(requestPlayer(req), view, signal, seq);
  return reply.code(204).send();
});
fastify.get("/api/recommendations", handleRecommendations);
fastify.post("/api/recommendation-event", handleRecommendations);
fastify.post("/api/save-data", { bodyLimit: 10 * 1024 * 1024 + 1024 }, handleApiRequest);
fastify.all("/api/*", handleApiRequest);

// HTML
fastify.addHook("onRequest", handleMainRequest);

/////////////////////////////////////////////////////////////
//                   SERVER INITIALIZATION                 //
/////////////////////////////////////////////////////////////
const interstellarURL = URL.parse(webgfaConfig.features.interstellarURL);
if (webgfaConfig.features.interstellar && webgfaConfig.installed.interstellar && interstellarURL &&
    ["http:", "https:"].includes(interstellarURL.protocol) &&
    !/(^|\.)example\.(com|net|org)\.?$/i.test(interstellarURL.hostname)) {
  (games.tools as Record<string, string>).Interstellar = interstellarURL.href;
}
const stopLoadFailures = startLoadFailures();
try {
  await startServer();
} catch (error) {
  console.error("Initialization failed:", error);
  process.exit(1);
}

/////////////////////////////////////////////////////////////
//                     FUNCTIONS                           //
/////////////////////////////////////////////////////////////
async function handleMainRequest(request: FastifyRequest, reply: FastifyReply) {
  const reqPath = normalizePath(request.url.split("?")[0]);
  const prefixesToIgnore = ["/api/", "/webhook/"];

  if (
    prefixesToIgnore.some((prefix) => reqPath.startsWith(prefix)) ||
    request.url.split("?")[0] === "/offline-page.html" ||
    (request.method !== "GET" && request.method !== "HEAD")
  ) {
    return;
  }

  if (reqPath.toLowerCase().startsWith("/tools/webgpt/")) return reply.code(410).send("WebGPT is offline.");

  if (reqPath === "/tools/cloakselect/index.html") {
    return reply.code(301).redirect("/settings/#about-blank");
  }

  if (reqPath.endsWith(".part") || reqPath.endsWith(".localizing")) {
    return reply.code(404).send();
  }
  if (/^\/games\/vendor-gn\/\d+\/index\.html$/.test(reqPath) && !lookupGame(request.url)) {
    return reply.code(404).header("Cache-Control", "no-store").sendFile("404.html");
  }

  // OvO links to its folder "1.4.4", which looks like a file. Its page has an address that works.
  if (/^\/games\/.*\.\d+$/.test(reqPath) && gameAsset(reqPath + "/index.html")) {
    return reply.code(301).redirect(reqPath + "/index.html");
  }

  if (isHtmlRequest(reqPath)) {
    // Check if this is a directory-like path without trailing slash
    const originalPath = request.url.split("?")[0];
    const lastSegment = originalPath.split("/").pop() || "";
    const hasExtension = /\.[a-zA-Z0-9]+$/.test(lastSegment);

    if (!hasExtension && !originalPath.endsWith("/") && originalPath !== "/") {
      if (originalPath.startsWith("/games/bundle-files/")) {
        const assetRoot = path.resolve(staticRoot, "games", "bundle-files");
        try {
          const assetPath = path.resolve(staticRoot, "." + decodeURIComponent(originalPath));
          if (assetPath.startsWith(assetRoot + path.sep) &&
              (gameAsset(assetPath.slice(staticRoot.length)) || fs.statSync(assetPath, { throwIfNoEntry: false })?.isFile())) {
            return;
          }
        } catch {
          // Badly encoded, or a null byte that statSync refuses.
          return reply.code(400).send();
        }
      }
      // Redirect to version with trailing slash to fix relative URL resolution
      const queryString = request.url.split("?")[1];
      const redirectUrl =
        originalPath + "/" + (queryString ? "?" + queryString : "");
      return reply.code(301).redirect(redirectUrl);
    }

    const sessionId = request.cookies.uid!;
    const account = users.getBySessionId(sessionId);
    const user = account?.username;
    const player = playerKey(user, sessionId);
    const admin = Boolean(account?.permissions?.split(",").some(role => role.trim() === "admin"));
    if (!admin && [...adminOnlyGames.values()].some(prefix => reqPath.startsWith(prefix))) {
      return reply.code(404).header("Cache-Control", "private, no-store").sendFile("404.html");
    }
    if (reqPath === "/games/catalog/open/index.html" || reqPath === "/games/catalog/index.html") {
      const title = new URL(request.url, "http://localhost").searchParams.get("title") ?? "";
      const visible = gamesFor(admin);
      if (!Object.hasOwn(visible, title) || !visible[title].startsWith("/games/")) {
        return reply.code(404).header("Cache-Control", "private, no-store").sendFile("404.html");
      }
      return reply.header("Cache-Control", "private, no-store").redirect(visible[title]);
    }
    await serveHtmlFile(reqPath, request, reply, player, user, admin);
    // The admin panel's request log is analytics too, so test accounts stay out of it.
    // A HEAD request only asks if the page is there, so it is not a visit.
    if (!isTestAccount(account) && request.method !== "HEAD") await handleStatistics(request, user ?? "guest", sessionId);
    return reply;
  }
}

// The request log names accounts too, so a rename rewrites its rows (under the log's write lock).
onAccountRenamed(async (oldName, newName) => {
  const file = path.resolve(__dirname, "../logs/webgfa.csv");
  const job = csvWriteLock.then(async () => {
    let text: string;
    try { text = await fs.promises.readFile(file, "utf8"); } catch { return; }
    const result = renameInRequestLog(text, oldName, newName);
    if (!result.changed) return;
    await fs.promises.writeFile(file + ".renaming", result.text, { mode: 0o600 });
    await fs.promises.rename(file + ".renaming", file);
  });
  csvWriteLock = job.catch(error => console.error("Couldn't rename accounts in the request log:", error));
  await csvWriteLock;
});

async function handleGuestSession(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const pathname = request.url.split("?")[0];
  // Checking a session must never issue a guest cookie. A delayed check could otherwise
  // replace a successful login. The login handler sets its own cookie on success.
  if (pathname === "/api/get-user" || (pathname === "/login" && request.method === "POST")) return;
  if ((request.method === "GET" || request.method === "HEAD") &&
      (isOfflineAsset(request.url) || ["/offline-page.html", "/api/content-hashes", "/api/content-hashes/game"].includes(pathname))) return;
  if (publicNoSessionPaths.has(pathname) || (!pathname.startsWith("/api/") && staticNoSessionExt.test(pathname))) {
    return;
  }
  const sessionID = String(request.cookies?.uid || "NO-SESSION-ID");
  const isGuest = sessionID.startsWith("GUEST-ACCOUNT-");
  const isUser = !isGuest && users.sessionExists(sessionID);

  if (isGuest || isUser) return; // already fine, continue chain
  // Create a new guest ID
  const newUID = "GUEST-ACCOUNT-" + generateUID();

  request.cookies.uid = newUID;
  reply.setCookie("uid", newUID, SESSION_COOKIE);
}

function requestPlayer(request: FastifyRequest) {
  const session = request.cookies.uid!;
  return playerKey(session.startsWith("GUEST-ACCOUNT-") ? undefined : users.getBySessionId(session)?.username, session);
}

/** The page was asked for, but nobody is looking at it. */
function isPrefetch(request: FastifyRequest) {
  return request.method === "HEAD" || [request.headers.purpose, request.headers["sec-purpose"]].some(value => String(value).includes("prefetch"));
}

function toolTag(request: FastifyRequest, name: string) {
  if (isPrefetch(request) || request.headers.rsc) return "";
  try {
    const view = recordToolView(requestPlayer(request), name);
    return view ? `<script defer src="${stampedAsset("/assets/js/tool-activity.js")}" data-tool-view="${view}"></script>` : "";
  } catch {
    request.log.warn("Unable to record tool activity");
    return "";
  }
}

async function handleGameActivity(request: FastifyRequest, reply: FastifyReply) {
  const { game, view, signal, visit, tasteView, seq } = (request.body ?? {}) as Record<string, unknown>;
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  if (typeof game !== "string" || !Object.hasOwn(games.games, game) ||
      typeof view !== "string" || !uuid.test(view) ||
      (signal !== "start" && signal !== "tick" && signal !== "stop" && signal !== "input" && signal !== "open") ||
      (visit !== undefined && (typeof visit !== "string" || !uuid.test(visit))) ||
      (tasteView !== undefined && (typeof tasteView !== "string" || !uuid.test(tasteView))) ||
      (seq !== undefined && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1)) ||
      ((signal === "input" || signal === "open") && !visit)) {
    return reply.code(400).send({ error: "Invalid game activity" });
  }
  const now = Date.now();
  const player = recordGameActivity(requestPlayer(request), game, view, signal, now, seq);
  if (player && typeof visit === "string") recordTasteSignal(player, game, tasteView ?? view, visit, signal, now, seq);
  return reply.code(204).send();
}
function handleGitHubWebhook() {
  const cwd = process.env.WEBGFA_CHECKOUT || path.resolve(__dirname, "..");
  exec(
    "git pull --ff-only", { cwd },
    (error, stdout, stderr) => {
      if (error) {
        console.error("Git pull failed:", error.message);
        console.error("stderr:", stderr);
        return;
      }
      console.log("Git pull successful:", stdout);

      // Only run restart command if git pull succeeded
      if (webgfaConfig.features.githubAutoPull.restartCommand?.trim()) {
        exec(
          webgfaConfig.features.githubAutoPull.restartCommand, { cwd },
          (error, stdout, stderr) => {
            if (error) {
              console.error("Restart command failed:", error.message);
              console.error("stderr:", stderr);
              return;
            }
            console.log("Restart command successful:", stdout);
          },
        );
      }
    },
  );
}

function isLoginPage(url: string) {
  try {
    return /^\/+login(?:\/|$)/i.test(decodeURIComponent(url.split("?")[0]));
  } catch {
    return false;
  }
}

async function handleStatistics(
  request: FastifyRequest,
  user: string,
  sessionID: string,
) {
  // An old copy of the login page, sent before its script loads, puts the password in the address.
  const fullURL = isLoginPage(request.url) ? "/login/index.html" : normalizeLaunchUrl(request.url);
  // Add to CSV file
  const humanReadableDate = new Date().toLocaleString();
  let body = {
    Path: fullURL,
    Username: user,
    UID: sessionID,
    Date: humanReadableDate,
  };
  await appendCsvRow(body, path.resolve(__dirname, "../logs/webgfa.csv"));
}

async function startServer() {
  try {
    await fastify.listen({ port: HTTP_PORT, host: process.env.HOST || "0.0.0.0" });
    console.log(`WebGFA running at port ${HTTP_PORT}`);
    console.log(`http://localhost:${HTTP_PORT}`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
}

// Mutex lock for CSV writes to prevent race conditions
let csvWriteLock: Promise<void> = Promise.resolve();

function isHtmlRequest(path: string) {
  return (
    path === "/" ||
    // Folder names may have dots (/games/ovo/1.4.4/index.html), but "." and ".." never pass.
    Boolean(path.match(/^\/((?!\.{1,2}\/)[^\/?#]+\/)*([^\/?.#]+\.html|[^\/?.#]+\/?)$/))
  );
}

function normalizePath(reqPath: string): string {
  // Remove query strings, hashes, etc.
  const cleanPath = reqPath.split(/[?#]/)[0];
  // Trim trailing slashes (except if it's just "/"). The lookbehind keeps a long run of slashes from being tried from each one.
  const trimmedPath = cleanPath.replace(/(?<!\/)\/+$/, "") || "/";

  // Split into parts
  const pathSegments = trimmedPath.split("/").filter(Boolean);
  const lastSegment = pathSegments[pathSegments.length - 1] || "";

  // Detect if last segment looks like a file
  const hasExtension = /\.[a-zA-Z0-9]+$/.test(lastSegment);

  if (trimmedPath === "/") {
    // Root path → /index.html
    return "/index.html";
  } else if (!hasExtension) {
    // Directory-like → append /index.html
    return `${trimmedPath}/index.html`;
  } else {
    // Already looks like a file → return as-is
    return trimmedPath;
  }
}

function normalizeLaunchUrl(url: string): string {
  const queryIndex = url.indexOf("?");
  if (queryIndex === -1) return normalizePath(url);
  return normalizePath(url.slice(0, queryIndex)) + url.slice(queryIndex);
}

// Request body interfaces for API validation
interface SendMessageRequest {
  content: string;
}

interface EditMessageRequest {
  id: number;
  content: string;
}

interface DeleteMessageRequest {
  id: number;
}

interface SaveDataRequest {
  data: string | Record<string, any>;
}

interface CreateAccountRequest {
  username: string;
  password: string;
  creationID: string;
  updatedUsername?: string;
}

interface ResetPasswordRequest {
  username: string;
  resetID: string;
  password: string;
}

// Cloudflare tells browsers to cache JS and CSS for hours. Adding the start of the
// file's checksum to each local script and stylesheet URL makes a changed file
// load under a new URL, so no cache can serve an old copy, and an unchanged one keeps its URL.
const assetRef = /(<(?:script|link)\b[^>]*?\s(?:src|href)=["'])([^"'?#]+\.(?:js|css))(["'])/gi;
// For tags added to imported game pages, which skip versionAssets.
function stampedAsset(urlPath: string) {
  try {
    return `${urlPath}?v=${siteStamp(staticRoot, urlPath)}`;
  } catch {
    return urlPath;
  }
}

function panicTag(defer = false) {
  return `<script${defer ? " defer" : ""} src="${stampedAsset("/assets/js/panic-key.js")}" data-debug="${stampedAsset("/assets/js/frame-debug.js")}"></script>`;
}

// Save sync and shared ES modules import each other by plain URL. Browsers apply an
// import map to those imports, so each one loads under its own stamp.
const saveModules = ["save-sync.js", "save-engine.js", "save-units.js", "game-idb.js", "taste-visit.js", "frame-debug.js", "app-logins.js"].map(name => "/assets/js/" + name);
// Modules a page's own scripts import. Without a stamp here, an update could run next to an old cached copy.
const pageModules: Record<string, string[]> = {
  "/index.html": ["/home-feed.js"],
  "/admin/index.html": ["/admin/chart-tip.js", "/admin/tables.js", "/admin/covers.js"],
};
function saveImportMap(extraModules: string[] = []) {
  const imports = Object.fromEntries([...saveModules, ...extraModules].map(url => [url, stampedAsset(url)]));
  return `<script type="importmap" data-webgfa-saves>${JSON.stringify({ imports })}</script>`;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The first tag that matches `pattern` as a real tag. One inside a comment or a script is only text. */
function findTag(html: string, pattern: RegExp) {
  const next = new RegExp(`<!--|<script\\b[^>]*>|${pattern.source}`, "gi");
  for (let match = next.exec(html); match; match = next.exec(html)) {
    const skip = match[0] === "<!--" ? /-->/g : /^<script\b/i.test(match[0]) ? /<\/script\s*>/gi : null;
    if (!skip) return { index: match.index, end: next.lastIndex };
    skip.lastIndex = next.lastIndex;
    // Left open, it takes the rest of the page.
    if (!skip.exec(html)) return;
    next.lastIndex = skip.lastIndex;
  }
}

function versionAssets(html: string, pagePath: string, staticDir: string): string {
  return html.replace(assetRef, (match, before: string, ref: string, after: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) return match;
    const urlPath = ref.startsWith("/") ? ref : path.posix.join(path.posix.dirname(pagePath), ref);
    const file = path.resolve(staticDir, urlPath.slice(1));
    if (!file.startsWith(staticDir + path.sep)) return match;
    // A game file on disk is a local edit, which is only served in development.
    if (!urlPath.startsWith("/games/") || localGames) {
      try {
        return `${before}${ref}?v=${siteStamp(staticDir, urlPath)}${after}`;
      } catch { /* Not on disk. */ }
    }
    try {
      const asset = gameAsset(decodeURIComponent(urlPath));
      return asset ? `${before}${ref}?v=${stampOf(asset.sha256)}${after}` : match;
    } catch {
      return match;
    }
  });
}

async function serveHtmlFile(
  reqPath: string,
  request: FastifyRequest,
  reply: FastifyReply,
  player: string,
  user: string | undefined,
  admin: boolean,
  offline?: { game?: string },
) {
  const staticDir = path.resolve(__dirname, "../static");
  try {
    // Decode once, before any check, so folders with spaces ("level%20devil") resolve and an
    // encoded path like "/%61dmin/" can't read a page while skipping the admin check below.
    let normalizedPath: string;
    try {
      normalizedPath = decodeURIComponent(normalizePath(reqPath));
    } catch {
      return reply.code(400).send();
    }
    let fullPath = path.resolve(staticDir, normalizedPath.slice(1));
    // Every /leaderboards/<board>/ page is one template that reads the board from its URL.
    if (isBoardPage(normalizedPath) && !fs.existsSync(fullPath)) fullPath = path.join(staticDir, "leaderboards", "board.html");

    // Security check
    if (!fullPath.startsWith(staticDir + path.sep)) {
      console.log(fullPath);
      console.log(normalizedPath);
      throw new Error("Invalid path");
    }

    // Admin page protection
    if (normalizedPath.startsWith("/admin/")) {
      if (!user || user === "guest" || !admin) {
        return reply.code(403).header("Cache-Control", "private, no-store").sendFile("403.html");
      }
    }

    // Game pages come from the CDN through a local cache unless a dev copy is on disk.
    const cdnPage = normalizedPath.startsWith("/games/") && !(localGames && fs.existsSync(fullPath)) ? gameAsset(normalizedPath) : undefined;
    const imported = /^\/games\/(?:downloaded|bundle-files|standalone|recovered-gn|recovered-lfg|vendor-gn|vendor-weblfg|emu[^/]*)\//.test(normalizedPath);
    let large: LargePage | null = null;
    let html: string;
    if (cdnPage) {
      fullPath = (await gameFile(normalizedPath))!;
      const bytes = await fs.promises.readFile(fullPath);
      large = splitLargePage(bytes, fullPath, !imported);
      html = large?.html ?? bytes.toString("utf8");
    } else {
      html = await fs.promises.readFile(fullPath, "utf8");
    }
    // Game pages: ad SDKs are stubbed and ad scripts from known ad hosts never load (src/ad-shield.ts).
    // WEBGFA_AD_SHIELD=off turns it off without a code change.
    if (normalizedPath.startsWith("/games/") && process.env.WEBGFA_AD_SHIELD !== "off") html = shieldGamePage(html);

    const signedIn = Boolean(user) && user !== "guest";
    const headExtras: string[] = [];
    if (/^\/games\/(?:downloaded|vendor-gn)\/117\/index\.html$/.test(normalizedPath)) {
      headExtras.push(`<script src="${stampedAsset("/assets/js/space-waves.js")}"></script>`);
    }
    // State.io creates its WebGL textures from relative URLs. They redirect to the CDN,
    // so the browser must request the images with CORS before the game sets their src.
    if (normalizedPath === "/games/downloaded/161/index.html" || normalizedPath === "/games/vendor-gn/161/index.html") {
      headExtras.push(`<script>window.Image = class extends Image {
        constructor(...args) { super(...args); this.crossOrigin = "anonymous"; }
      };</script>`);
    }
    // The page's folder has the ROM but no emulator. It uses the one from the 99v games.
    if (normalizedPath === "/games/smart-ball/index.html") {
      headExtras.push(`<script>EJS_pathtodata = "/games/99v-games/emu/data/";</script>`);
    }
    if (html.includes("/assets/css/webgfa.css") && !html.includes("fonts.googleapis.com")) {
      headExtras.push(GOOGLE_FONTS_TAGS);
    }
    if (normalizedPath === "/index.html") {
      if (offline) {
        headExtras.push('<meta name="webgfa-catalog" data-public="/assets/json/public-catalog.json">');
      } else {
        const key = crypto.createHash("sha256").update(player).digest("base64url");
        const artVersion = getArtworkBundle(staticDir).version;
        const gamesVersion = gamesPayload(admin).version;
        const toolsVersion = toolsPayload(admin).version;
        headExtras.push(
          `<link rel="preconnect" href="https://cdn.ziona.dev">`,
          `<meta name="webgfa-player" content="${key}">`,
          `<meta name="webgfa-catalog" data-games="/api/getGames?v=${gamesVersion}" data-tools="/api/getTools?v=${toolsVersion}" data-artwork="/api/artwork?v=${artVersion}">`,
        );
      }
    } else if (normalizedPath === "/toolbar.html" && !offline) {
      // Named like on the home page, so the browser downloads each list once for both.
      headExtras.push(`<meta name="webgfa-catalog" data-games="/api/getGames?v=${gamesPayload(admin).version}" data-tools="/api/getTools?v=${toolsPayload(admin).version}">`);
    } else if (normalizedPath === "/changeLog/index.html") {
      headExtras.push(`<meta name="webgfa-releases" content="${stampedAsset("/changeLog/releases.json")}">`);
    }
    if (!offline && !isPrefetch(request) && (normalizedPath.startsWith("/tools/") || normalizedPath === "/admin/index.html")) {
      const tool = Object.entries(games.tools).find(([name, route]) =>
        name !== "Messaging" && route.startsWith("/") && !route.includes("#") && normalizePath(route) === normalizedPath);
      if (tool) headExtras.push(toolTag(request, tool[0]));
    }

    const noSelfplay = offline || selfplayOptedOut(user);
    const isToolbar = normalizedPath === "/toolbar.html";
    if (isToolbar && (process.env.QUASAR_BRIDGE_SECRET?.length ?? 0) >= 32) {
      headExtras.push(`<meta name="webgfa-quasar" data-controller="${stampedAsset("/assets/js/quasar-toolbar.js")}" ` +
        `data-island="${stampedAsset("/assets/js/quasar-island.js")}" data-css="${stampedAsset("/assets/css/quasar-island.css")}">`);
    }
    // A game's own "var config" can't share a page with this one, and its script would not run at all. Only the 99v
    // games and pages with our own scripts read it.
    const usesConfig = !normalizedPath.startsWith("/games/") || normalizedPath.startsWith("/games/99v-games/") ||
      html.includes("wg-nav") || html.includes("/assets/js/site.js");
    const filteredTags = imported ? [] : extraTags.filter((tag) => {
      if (tag === configTag && !usesConfig) return false;
      if (noSelfplay && tag.includes("/selfplay/bg.js")) return false;
      return !Object.entries(excludedTags).some(([pathKey, excludedTag]) => {
        const isMatchingPath =
          reqPath === pathKey || normalizedPath === pathKey;
        return isMatchingPath && tag === excludedTag;
      });
    });

    if (!imported) {
      const hasNav = html.includes("wg-nav");
      const hasMasthead = html.includes("wg-masthead");
      if (hasNav && !signedIn && !offline) {
        filteredTags.push("<script src='/assets/js/account-nudge.js' defer></script>");
      }
      if ((signedIn && hasNav) || isToolbar) {
        filteredTags.push("<link rel='stylesheet' href='/assets/css/messages.css'>");
      }
      if (hasMasthead || isToolbar) {
        filteredTags.push("<script src='/assets/js/announcements.js' defer></script>");
      }
      const artVersion = getArtworkBundle(staticDir).version;
      headExtras.push(`<meta name="webgfa-artwork" content="/api/artwork?v=${artVersion}">`);
    }
    // The id tells an account from a later one with the same name (static/assets/js/save-engine.js).
    const id = signedIn && user ? ` data-id="${accountId(user)}"` : "";
    if (!offline) headExtras.push(`<meta name="webgfa-user" content="${escapeAttr(user ?? "guest")}"${id}>`);

    // Start capturing diagnostics before the page's own scripts. Some games ship without a head tag.
    const head = findTag(html, /<head\b[^>]*>/);
    const body = head ? undefined : findTag(html, /<body\b[^>]*>/);
    if (head) {
      html = html.slice(0, head.end) + headExtras.join("") + panicTag(isToolbar) + html.slice(head.end);
    } else if (body) {
      html = html.slice(0, body.end) + panicTag() + html.slice(body.end);
    } else {
      filteredTags.unshift(panicTag());
    }

    // A toolbar can outlive a login or logout in its page frame.
    if (signedIn || isToolbar) {
      filteredTags.push(`<script src="${stampedAsset("/assets/js/message-toasts.js")}" defer data-autostart></script>`);
    }
    // The about:blank cloak builds its popup in script, so hand it stamped URLs for the toolbar files.
    if (!imported) {
      filteredTags.unshift(`<meta name="webgfa-cloak-assets" data-nav="${stampedAsset("/assets/js/about-blank-navigation.js")}" data-css="${stampedAsset("/assets/css/about-blank.css")}">`);
    }

    const game = !offline && normalizedPath.startsWith("/games/") && lookupGame(request.url);
    // The save modules import each other; this map gives those imports stamped URLs too.
    // It goes first so it is in place before any module script starts loading.
    if (!imported || game || offline?.game) filteredTags.unshift(saveImportMap(pageModules[normalizedPath]));
    if (offline?.game) {
      filteredTags.push(`<script type="module" src="${stampedAsset("/assets/js/save-sync.js")}" data-save-game="${encodeURIComponent(offline.game)}"></script>`);
    }
    if (game) {
      try {
        const view = request.method === "HEAD" ? "" : recordGameView(player, ...game);
        // Tells save-sync.js which game owns the saves this page writes.
        filteredTags.push(`<script type="module" src="${stampedAsset("/assets/js/save-sync.js")}" data-save-game="${encodeURIComponent(game[0])}"></script>`);
        filteredTags.push(`<script type="module" src="${stampedAsset("/assets/js/game-activity.js")}" data-game="${encodeURIComponent(game[0])}" data-view="${view}"></script>`);
        // Guests on a game with a leaderboard: a one-time "get your score on the board" prompt after a game.
        const leaderboardTag = leaderboardGameTag(game[0], signedIn, stampedAsset("/assets/js/leaderboard-nudge.js"));
        if (leaderboardTag) filteredTags.push(leaderboardTag);
      } catch (error) {
        request.log.warn({ err: error }, "Unable to record game activity");
      }
    }

    // A page whose <base> points at another site would make our root-relative tags load from there.
    // URLs are resolved when an element is parsed, so put the scripts and stylesheets before <base>
    // (other markup there would end <head> early and get <base> ignored, so it's left out).
    const externalBase = /<base\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\//i.exec(html);
    if (externalBase) {
      const headTags = filteredTags.filter(tag => /^<(?:script|link)\b/i.test(tag));
      html = html.slice(0, externalBase.index) + headTags.join("") + html.slice(externalBase.index);
    } else if (isToolbar && html.includes("<!-- toolbar-assets -->")) {
      // Let the toolbar create its page before any external styles or scripts can block parsing.
      html = html.replace("<!-- toolbar-assets -->", () => filteredTags.join(""));
    } else {
      const at = findTag(html, /<body>/)?.end ?? html.length;
      html = html.slice(0, at) + filteredTags.join("") + html.slice(at);
    }
    if (!imported) html = versionAssets(html, normalizedPath, staticDir);
    // Lets the debug menu's CPU profiler use the JS Self-Profiling API on this page (it only samples while
    // someone has it running). Browsers without the API ignore the header.
    reply.header("Document-Policy", "js-profiling");

    const page = large ? large.join(html) : html;
    if (offline) {
      return reply.header("Cache-Control", "no-store").header("X-WebGFA-Offline", "page")
        .type("text/html; charset=utf-8").send(page);
    }
    const noStore = normalizedPath === "/index.html" || Boolean(game) || normalizedPath.startsWith("/admin/");
    if (noStore) {
      reply.header("Cache-Control", "private, no-store");
    } else {
      const etag = `W/"html-${crypto.createHash("sha256").update(large ? html.replace(large.placeholder, cdnPage!.sha256) : html).digest("base64url").slice(0, 16)}"`;
      reply.header("Cache-Control", "private, no-cache").header("ETag", etag);
      const inm = request.headers["if-none-match"];
      if (typeof inm === "string" && (inm === etag || inm === etag.slice(2))) {
        return reply.code(304).send();
      }
    }

    reply.header("Content-Type", "text/html; charset=utf-8").send(page);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;

    // Don't send response if headers already sent
    if (reply.raw.headersSent) {
      return;
    }

    // Classify error types
    if (err.code === "ENOENT") {
      // File not found - serve 404
      if (fs.existsSync(path.join(staticDir, "404.html"))) {
        // Not stored, or a page added a minute from now would still look missing.
        return reply.code(404).header("Cache-Control", "no-store").sendFile("404.html");
      } else {
        return reply
          .code(404)
          .type("txt")
          .send("HTTP ERROR 404: Page not found");
      }
    } else if (err.code === "EACCES") {
      // Permission denied
      console.error("Permission denied accessing file:", reqPath, err);
      return reply.code(403).send("Forbidden");
    } else {
      // Other errors (read errors, etc.)
      console.error("File serve error:", reqPath, err);
      return reply.code(500).send("Internal Server Error");
    }
  }
}

interface CSVRow {
  [key: string]: string | number | Date;
}

const CSV_COLUMNS = ["Path", "Username", "UID", "Date"];
// The file only ever grows: each row is appended. Rewriting it from an in-memory copy meant every
// restart (and every other process) wiped the rows it hadn't seen.
let csvChecked = false;

async function appendCsvRow(row: CSVRow, filePath: string) {
  const line = CSV_COLUMNS.map(column => `"${String(row[column] ?? "").replace(/"/g, '""')}"`).join(",") + "\n";
  const currentWrite = csvWriteLock.then(async () => {
    if (!csvChecked) {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      try {
        // A new file starts with the header row.
        await fs.promises.writeFile(filePath, CSV_COLUMNS.join(",") + "\n", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // The old writer left no newline after the last row; add one so the next row starts fresh.
        const handle = await fs.promises.open(filePath, "r");
        try {
          const { size } = await handle.stat();
          const last = Buffer.alloc(1);
          if (size > 0) await handle.read(last, 0, 1, size - 1);
          if (size > 0 && last[0] !== 0x0a) await fs.promises.appendFile(filePath, "\n");
        } finally {
          await handle.close();
        }
      }
      csvChecked = true;
    }
    await fs.promises.appendFile(filePath, line, "utf8");
  });
  csvWriteLock = currentWrite.catch(error => console.error("Error writing CSV file:", error));
  await csvWriteLock;
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopLoadFailures?.();
  console.log("🛑 Trying to shut down gracefully...");

  const forceTimeout = setTimeout(() => {
    console.error("❌ Forcing shutdown (took too long)");
    process.exit(1);
  }, 5000);

  // Requests that never end on their own (a chat stream, a big download) would hold the close up.
  setTimeout(() => fastify.server.closeAllConnections(), 2000).unref();
  try {
    await fastify.close();
    await csvWriteLock;
    clearTimeout(forceTimeout);
    console.log("✅ Server closed cleanly");
    process.exit(0);
  } catch (err) {
    console.error("⚠️ Error during shutdown:", err);
    process.exit(1);
  }
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
